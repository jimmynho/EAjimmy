// Eaji — paiement Google Play (achats numériques dans l'application Android, version 3.2.0 et suivantes).
//  1. la page crée la demande de paiement habituelle (/api/payments) ;
//  2. l'application ouvre la fenêtre de Google, avec le numéro de la demande caché dedans ;
//  3. le serveur demande à GOOGLE si l'achat est vraiment payé (jamais sur la parole du téléphone), active l'achat, puis
//     le « consomme » pour pouvoir racheter le même prix plus tard.
// Variables (seulement sur Railway / Render) :
//   GOOGLE_PLAY_SERVICE_ACCOUNT = le contenu du fichier JSON du compte de service Google
//   GOOGLE_PLAY_FEE             = part gardée par Google (0.15 par défaut ; 0.30 si l'inscription aux 15 % n'est pas faite)
// Sans la première variable : rien n'apparaît dans l'application, tout reste comme avant.
const crypto = require('crypto');

const PACKAGE = 'org.eaji.app';
// Un produit Google par prix, le même pour tous les achats (Premium, Entreprise, publicité, cadeaux, contenus).
const PRICES = [0.5, 1, 2, 3, 5, 10, 15, 20, 30, 50, 75, 100, 200];
const productId = (usd) => 'eaji_' + String(usd).replace('.', '_');
const BY_ID = new Map(PRICES.map((p) => [productId(p), p]));
// Achats possibles avec Google : le numérique seulement. Dépôts et dons n'y passent pas.
const EXCLUDED = ['depot', 'don'];
const FEE = (() => { const f = Number(process.env.GOOGLE_PLAY_FEE); return f > 0 && f < 1 ? f : 0.15; })();

const MIGRATIONS = [
  `CREATE TABLE IF NOT EXISTS google_purchases (
     token_hash TEXT PRIMARY KEY,
     token TEXT NOT NULL,
     payment_id UUID,
     order_id TEXT,
     product_id TEXT NOT NULL,
     status TEXT NOT NULL DEFAULT 'recu',
     test BOOLEAN NOT NULL DEFAULT FALSE,
     created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
     updated_at TIMESTAMPTZ NOT NULL DEFAULT now())`,
  'CREATE INDEX IF NOT EXISTS google_purchases_order ON google_purchases (order_id)',
  "UPDATE google_purchases SET status = 'recu' WHERE status = 'en_cours' AND updated_at < now() - interval '10 minutes'",
];

const BASE = process.env.GOOGLE_PLAY_API_URL || 'https://androidpublisher.googleapis.com';
const OAUTH = process.env.GOOGLE_PLAY_OAUTH_URL || 'https://oauth2.googleapis.com/token';
let account = null;
try {
  const a = process.env.GOOGLE_PLAY_SERVICE_ACCOUNT ? JSON.parse(process.env.GOOGLE_PLAY_SERVICE_ACCOUNT) : null;
  if (a && a.client_email && a.private_key) account = { email: a.client_email, key: String(a.private_key).replace(/\\n/g, '\n') };
  else if (a) console.warn('[Eaji] GOOGLE_PLAY_SERVICE_ACCOUNT incomplet : paiement Google désactivé.');
} catch (e) { console.warn('[Eaji] GOOGLE_PLAY_SERVICE_ACCOUNT illisible : paiement Google désactivé.'); }
const configured = () => Boolean(account);
if (account) console.log('[Eaji] Paiement Google Play activé.');

let access = { token: null, until: 0 };
async function accessToken() {
  if (access.token && access.until > Date.now() + 60000) return access.token;
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url'), now = Math.floor(Date.now() / 1000);
  const head = `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64({ iss: account.email, scope: 'https://www.googleapis.com/auth/androidpublisher', aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600 })}`;
  const sig = crypto.createSign('RSA-SHA256').update(head).sign(account.key).toString('base64url');
  const r = await fetch(OAUTH, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, signal: AbortSignal.timeout(15000),
    body: `grant_type=${encodeURIComponent('urn:ietf:params:oauth:grant-type:jwt-bearer')}&assertion=${head}.${sig}` });
  const d = await r.json().catch(() => ({}));
  if (!r.ok || !d.access_token) throw new Error('Google refuse le compte de service (' + r.status + ').');
  access = { token: d.access_token, until: Date.now() + (Number(d.expires_in) || 3600) * 1000 };
  return access.token;
}
async function google(path, method = 'GET') {
  const r = await fetch(`${BASE}/androidpublisher/v3/applications/${PACKAGE}${path}`, { method, signal: AbortSignal.timeout(15000), headers: { Authorization: 'Bearer ' + await accessToken() } });
  const text = await r.text(); let d = {}; try { d = JSON.parse(text || '{}'); } catch (e) { /* vide */ }
  if (!r.ok) throw Object.assign(new Error('Google Play : ' + ((d.error && d.error.message) || r.status)), { status: r.status });
  return d;
}

// Prix Google pour un montant : le même, sinon le plus proche au-dessus (toujours montré avant l'achat).
const priceFor = (usd) => PRICES.find((p) => p + 0.001 >= Number(usd)) || null;

// finalize(paymentId, preuve, { net, brut, test }) : active l'achat une seule fois. reverse(paymentId) : achat remboursé par Google.
function register({ app, db, requireAuth, rateLimit, finalize, reverse, notifyAdmins, isLeader }) {
  const hash = (t) => crypto.createHash('sha256').update(t).digest('hex');
  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

  // Avant l'achat : quel produit Google ouvrir pour cette demande.
  app.post('/api/payments/:id/google', requireAuth, async (req, res) => {
    if (!configured()) return res.status(503).json({ error: "Le paiement Google n'est pas encore activé." });
    if (!UUID_RE.test(req.params.id)) return res.status(400).json({ error: 'Identifiant invalide.' });
    const p = await db.query("SELECT * FROM payment_requests WHERE id = $1 AND payer_id = $2 AND status = 'en_attente'", [req.params.id, req.creatorId]);
    if (!p) return res.status(404).json({ error: 'Paiement introuvable ou déjà traité.' });
    if (EXCLUDED.includes(p.purpose)) return res.status(400).json({ error: 'Cet achat ne passe pas par Google Play.' });
    const price = priceFor(p.amount_usd);
    if (!price) return res.status(400).json({ error: `Montant trop élevé pour Google Play (${PRICES[PRICES.length - 1]} $ au maximum).` });
    res.json({ productId: productId(price), priceUsd: price, paymentId: p.id });
  });

  async function settle(token) {
    const h = hash(token);
    const known = await db.query('SELECT status, payment_id FROM google_purchases WHERE token_hash = $1', [h]);
    if (known && ['active', 'consomme', 'rembourse'].includes(known.status)) return { paid: known.status !== 'rembourse', paymentId: known.payment_id, again: true };
    const g = await google(`/purchases/productsv2/tokens/${encodeURIComponent(token)}`);
    const state = g.purchaseStateContext && g.purchaseStateContext.purchaseState;
    if (state === 'PENDING') return { pending: true };
    if (state !== 'PURCHASED') return { error: "Google n'a pas confirmé ce paiement." };
    const line = (g.productLineItem || [])[0] || {}, price = BY_ID.get(line.productId), paymentId = String(g.obfuscatedExternalProfileId || '');
    if (!price || !UUID_RE.test(paymentId)) return { error: 'Achat Google inconnu.' };
    const p = await db.query('SELECT id, amount_usd, purpose, status FROM payment_requests WHERE id = $1', [paymentId]);
    if (!p || EXCLUDED.includes(p.purpose) || price + 0.001 < Number(p.amount_usd)) return { error: "Cet achat Google ne correspond à aucune demande." };
    const test = Boolean(g.testPurchaseContext);
    // Une seule activation par achat, même si le téléphone le renvoie deux fois en même temps.
    const mine = await db.query(
      `INSERT INTO google_purchases (token_hash, token, payment_id, order_id, product_id, status, test) VALUES ($1, $2, $3, $4, $5, 'en_cours', $6)
       ON CONFLICT (token_hash) DO UPDATE SET status = 'en_cours', updated_at = now() WHERE google_purchases.status = 'recu' RETURNING token_hash`,
      [h, token, p.id, g.orderId || null, line.productId, test]);
    if (!mine) return { pending: true };
    let done;
    try {
      done = await finalize(p.id, `Google Play ${g.orderId || ''}`.trim(), { brut: price, net: test ? 0 : Math.round(price * (1 - FEE) * 100) / 100, test });
    } catch (e) { await db.query("UPDATE google_purchases SET status = 'recu', updated_at = now() WHERE token_hash = $1", [h]); throw e; }
    // Serveur coupé juste après l'activation : l'achat est déjà actif, il reste seulement à le consommer.
    if (!done && g.orderId && await db.query("SELECT 1 FROM payment_requests WHERE id = $1 AND status = 'confirme' AND proof = $2", [p.id, `Google Play ${g.orderId}`])) done = true;
    if (!done) {
      // La demande était déjà payée autrement : l'achat Google n'est pas consommé, Google le rembourse tout seul au bout de 3 jours.
      await db.query("UPDATE google_purchases SET status = 'double', updated_at = now() WHERE token_hash = $1", [h]);
      notifyAdmins({ title: '⚠️ Achat Google en double', body: `${g.orderId || ''} : demande déjà payée. Google rembourse seul sous 3 jours.`, link: 'admin:v-finance', kind: 'paiement' });
      return { error: 'Cet achat était déjà payé : Google te rembourse automatiquement sous 3 jours.' };
    }
    await db.query("UPDATE google_purchases SET status = 'active', updated_at = now() WHERE token_hash = $1", [h]);
    await consume(h, line.productId, token);
    return { paid: true, paymentId: p.id, test };
  }
  async function consume(h, product, token) {
    try {
      await google(`/purchases/products/${product}/tokens/${encodeURIComponent(token)}:consume`, 'POST');
      await db.query("UPDATE google_purchases SET status = 'consomme', updated_at = now() WHERE token_hash = $1", [h]);
    } catch (e) { console.warn('[Eaji] Achat Google pas encore consommé (nouvel essai plus tard) :', e.message); }
  }

  app.post('/api/google-play/verify', requireAuth, rateLimit('gplay', 60, 10 * 60 * 1000, null, (req) => req.creatorId), async (req, res) => {
    if (!configured()) return res.status(503).json({ error: "Le paiement Google n'est pas encore activé." });
    const token = String((req.body && req.body.token) || '');
    if (token.length < 10 || token.length > 2000) return res.status(400).json({ error: 'Achat Google invalide.' });
    let r;
    try { r = await settle(token); }
    catch (e) { console.error('[Eaji] Vérification Google :', e.message); return res.status(502).json({ code: 'google_plus_tard', error: 'Ton achat est enregistré chez Google. Eaji l\'activera dans quelques minutes.' }); }
    if (r.error) return res.status(409).json({ code: 'google_refus', error: r.error });
    res.json(r);
  });

  // Tâches du serveur chef : finir les achats en suspens et reprendre ceux que Google a remboursés.
  let since = Date.now() - 29 * 864e5;
  async function sweep() {
    if (!configured() || !isLeader()) return;
    for (const g of await db.all("SELECT * FROM google_purchases WHERE status IN ('active', 'recu') AND created_at > now() - interval '3 days' LIMIT 50")) {
      if (g.status === 'active') await consume(g.token_hash, g.product_id, g.token); else await settle(g.token).catch(() => {});
    }
    let next = ''; const start = since, now = Date.now();
    do {
      const v = await google(`/purchases/voidedpurchases?startTime=${start}&maxResults=500${next ? '&token=' + encodeURIComponent(next) : ''}`);
      for (const x of v.voidedPurchases || []) {
        const g = await db.query("UPDATE google_purchases SET status = 'rembourse', updated_at = now() WHERE order_id = $1 AND status IN ('active', 'consomme') RETURNING payment_id", [x.orderId]);
        if (g && g.payment_id) {
          await reverse(g.payment_id);
          notifyAdmins({ title: '↩️ Achat Google remboursé', body: `${x.orderId} : l'achat est annulé dans Eaji.`, link: 'admin:v-finance', kind: 'paiement' });
        }
      }
      next = (v.tokenPagination && v.tokenPagination.nextPageToken) || '';
    } while (next);
    since = now - 864e5;
  }
  const every = Number(process.env.GOOGLE_PLAY_SWEEP_MS) || 30 * 60 * 1000;
  const t = setInterval(() => sweep().catch((e) => console.warn('[Eaji] Suivi des achats Google :', e.message)), every);
  if (t.unref) t.unref();
}

module.exports = { MIGRATIONS, register, configured, priceFor, PRICES, productId, EXCLUDED };
