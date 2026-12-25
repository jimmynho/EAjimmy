// Eaji — la connexion est gardée : une mise à jour ne déconnecte plus personne, on ne retape plus son mot de passe.
//  1. La clé secrète des connexions est lue AVANT de répondre à qui que ce soit. (Avant : quand la base démarrait après le
//     serveur, une clé provisoire servait jusqu'au redémarrage suivant, et tout le monde était déconnecté à la mise à jour.)
//  2. Jeton signé avec une ancienne clé (redémarrage, serveur de secours) ou trop vieux : la connexion reste ouverte si elle
//     existe dans la base, n'a pas été coupée, si le mot de passe n'a pas changé, et si c'est le même téléphone.
//  3. /api/auth/renew : un jeton neuf, demandé par l'application une fois par jour d'utilisation.
// Ce qui déconnecte toujours : « Se déconnecter », « Mes connexions », un mot de passe changé, un compte suspendu ou supprimé.
const crypto = require('crypto');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DEVICE_RE = /^[A-Za-z0-9-]{16,64}$/;
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
// Même calcul que cycles-routes.js (identifiant de l'appareil, chiffré).
const deviceKeyOf = (req) => { const raw = String(req.headers['x-eaji-device'] || ''); return DEVICE_RE.test(raw) ? 'd:' + sha(`eaji-appareil:${raw}`).slice(0, 32) : null; };

// Clé des connexions : celle de Railway (SESSION_SECRET) si elle existe ; sinon une clé créée une seule fois et gardée dans la base.
// La base ne répond pas encore ? On réessaie jusqu'à ce qu'elle réponde : jamais de clé provisoire.
function loadKey({ pool, first, set }) {
  if (process.env.SESSION_SECRET) return { ok: () => true, wait: async () => true };
  let done = false;
  const job = (async () => {
    for (let i = 0; !done; i++) {
      try {
        await pool.query('CREATE TABLE IF NOT EXISTS app_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TIMESTAMPTZ NOT NULL DEFAULT now())');
        await pool.query("INSERT INTO app_settings (key, value) VALUES ('session_secret', $1) ON CONFLICT (key) DO NOTHING", [first]);
        const r = await pool.query("SELECT value FROM app_settings WHERE key = 'session_secret'");
        if (r.rows[0] && r.rows[0].value) { set(r.rows[0].value); done = true; if (i) console.log('[Eaji] Clé des connexions lue.'); return; }
      } catch (e) { if (i % 10 === 0) console.error('[Eaji] Clé des connexions pas encore lue, nouvel essai :', e.message); }
      await sleep(Math.min(3000, 250 * (i + 1)));
    }
  })();
  return { ok: () => done, wait: async (ms) => done || Promise.race([job.then(() => true), sleep(ms).then(() => done)]) };
}

function create({ db, key, decode, sign }) {
  const KEPT = new Map(); // jeton (chiffré) → { token, until } : token vide = refusé
  let count = 0, said = 0;
  const read = (raw) => { try { return JSON.parse(Buffer.from(String(raw).split('.')[0], 'base64url').toString()); } catch (e) { return null; } };

  async function keep(req) {
    const auth = String(req.headers.authorization || '');
    if (!auth.startsWith('Bearer ')) return;
    const raw = auth.slice(7).trim();
    try { decode(raw); return; } catch (e) { /* ancienne clé, ou jeton trop vieux */ }
    const h = sha(raw), now = Date.now(), hit = KEPT.get(h);
    if (hit && hit.until > now) { if (hit.token) req.headers.authorization = `Bearer ${hit.token}`; return; }
    const d = read(raw), device = deviceKeyOf(req);
    if (!d || (d.typ && d.typ !== 'creator') || !UUID_RE.test(String(d.sub)) || !UUID_RE.test(String(d.sid)) || !device) return;
    // L'identifiant de la connexion (au hasard, connu de ce téléphone seulement) ET l'identifiant du téléphone doivent être les bons.
    const row = await db.query(
      `SELECT COALESCE(c.session_version, 0) AS v FROM user_sessions s JOIN creators c ON c.id = s.creator_id
       WHERE s.id = $1 AND s.creator_id = $2 AND s.device_key = $3 AND s.revoked_at IS NULL AND c.account_status = 'actif'
         AND s.session_version = COALESCE(c.session_version, 0) AND s.last_used_at > now() - interval '365 days'`, [d.sid, d.sub, device]);
    if (KEPT.size > 20000) KEPT.clear();
    if (!row || Number(row.v) !== Number(d.v || 0)) { KEPT.set(h, { token: '', until: now + 60000 }); return; }
    const token = sign(d.sub, { v: Number(row.v), sid: d.sid });
    KEPT.set(h, { token, until: now + 24 * 3600 * 1000 });
    req.headers.authorization = `Bearer ${token}`;
    count++;
    if (now - said > 60000) { said = now; console.log(`[Eaji] Connexions gardées sans nouveau mot de passe : ${count}`); }
  }

  // Placé avant toutes les règles du serveur.
  async function middleware(req, res, next) {
    const busy = () => res.status(503).set('Retry-After', '2').json({ code: 'demarrage', error: 'Eaji se met à jour. Réessaie dans un instant.' });
    if (!key.ok()) {
      if (req.path === '/api/health') return busy();
      if (!(await key.wait(8000))) return busy();
    }
    try { await keep(req); } catch (e) { return busy(); } // la base ne répond pas : jamais une déconnexion
    next();
  }
  return { middleware };
}

function register({ app, db, requireAuth, sign, sessions }) {
  app.post('/api/auth/renew', requireAuth, async (req, res) => {
    const c = await db.query('SELECT COALESCE(session_version, 0) AS v FROM creators WHERE id = $1', [req.creatorId]);
    // Ancienne connexion sans appareil connu : elle entre dans « Mes connexions ».
    let sid = req.sessionId;
    if (!sid) sid = await sessions.createSession(req.creatorId, req).catch(() => null);
    else if (req.deviceKey) await db.query('UPDATE user_sessions SET device_key = $2 WHERE id = $1 AND device_key IS NULL', [sid, req.deviceKey]).catch(() => {});
    res.set('Cache-Control', 'no-store').json({ token: sign(req.creatorId, { v: Number(c.v), sid }) });
  });
}

module.exports = { loadKey, create, register };
