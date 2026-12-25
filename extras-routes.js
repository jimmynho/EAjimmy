// Eaji — fonctions complémentaires :
//  1. Rémunération mensuelle (2 $ / 1 000 abonnés) : préparée automatiquement chaque mois,
//     créditée sur les gains des créateurs quand l'administrateur principal valide.
//  2. Mot de passe oublié (code par email ou SMS) + réinitialisation par l'administrateur.
//  3. Recherche de créateurs et de publications.
//  4. Notifications dans l'application (abonné, message, cadeau, paiement, live, rémunération).

const crypto = require('crypto');
const { calculateMonthlyPayout } = require('./rate-engine');
const { dialOf, WORLD } = require('./world-countries');
const DIALS = [...new Set(Object.values(WORLD).map((c) => String(c[1]).replace(/\D/g, '')))].filter(Boolean).sort((a, b) => b.length - a.length);

const MIGRATIONS = [
  `CREATE TABLE IF NOT EXISTS notifications (
     id BIGSERIAL PRIMARY KEY,
     creator_id UUID NOT NULL REFERENCES creators(id) ON DELETE CASCADE,
     kind TEXT NOT NULL,
     text TEXT NOT NULL,
     link TEXT,
     read_at TIMESTAMPTZ,
     created_at TIMESTAMPTZ NOT NULL DEFAULT now())`,
  'CREATE INDEX IF NOT EXISTS notifications_creator_idx ON notifications (creator_id, id DESC)',
  // Personne à l'origine de la notification : on touche son nom pour lui répondre directement.
  'ALTER TABLE notifications ADD COLUMN IF NOT EXISTS from_id UUID',
  `CREATE TABLE IF NOT EXISTS monthly_payouts (
     id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
     period TEXT NOT NULL,
     creator_id UUID NOT NULL REFERENCES creators(id) ON DELETE CASCADE,
     subscribers INTEGER NOT NULL,
     views INTEGER NOT NULL,
     amount_usd NUMERIC(12,2) NOT NULL,
     status TEXT NOT NULL DEFAULT 'propose' CHECK (status IN ('propose', 'credite', 'annule')),
     created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
     credited_at TIMESTAMPTZ,
     UNIQUE (period, creator_id))`,
  // Détail du calcul : vues du mois, abonnés payés (règle des 70 %), montant avant budget, part du budget.
  'ALTER TABLE monthly_payouts ADD COLUMN IF NOT EXISTS monthly_views INTEGER',
  'ALTER TABLE monthly_payouts ADD COLUMN IF NOT EXISTS paid_subscribers INTEGER',
  'ALTER TABLE monthly_payouts ADD COLUMN IF NOT EXISTS base_amount_usd NUMERIC(12,2)',
  'ALTER TABLE monthly_payouts ADD COLUMN IF NOT EXISTS budget_factor NUMERIC(6,4)',
  `CREATE TABLE IF NOT EXISTS password_resets (
     id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
     creator_id UUID NOT NULL REFERENCES creators(id) ON DELETE CASCADE,
     code_hash TEXT NOT NULL,
     attempts INTEGER NOT NULL DEFAULT 0,
     used BOOLEAN NOT NULL DEFAULT FALSE,
     expires_at TIMESTAMPTZ NOT NULL,
     created_at TIMESTAMPTZ NOT NULL DEFAULT now())`,
  'ALTER TABLE creators ADD COLUMN IF NOT EXISTS terms_accepted_at TIMESTAMPTZ',
  // Mot de passe oublié sans email ni SMS : la demande arrive chez l'administrateur.
  `CREATE TABLE IF NOT EXISTS password_help_requests (
     id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
     creator_id UUID NOT NULL REFERENCES creators(id) ON DELETE CASCADE,
     identifier TEXT,
     status TEXT NOT NULL DEFAULT 'en_attente' CHECK (status IN ('en_attente', 'traitee')),
     created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
     handled_at TIMESTAMPTZ)`,
  'CREATE INDEX IF NOT EXISTS password_help_pending_idx ON password_help_requests (creator_id) WHERE status = \'en_attente\'',
  // Mot de passe provisoire donné par l'administrateur : gardé chiffré (jamais en clair) jusqu'à ce que
  // l'utilisateur choisisse le sien, pour que l'administrateur puisse le lui renvoyer par WhatsApp, SMS ou email.
  'ALTER TABLE creators ADD COLUMN IF NOT EXISTS temp_password_enc TEXT',
  'ALTER TABLE creators ADD COLUMN IF NOT EXISTS temp_password_at TIMESTAMPTZ',
  'ALTER TABLE creators ADD COLUMN IF NOT EXISTS must_change_password BOOLEAN NOT NULL DEFAULT FALSE',
];

// Chiffrement du mot de passe provisoire (AES-256-GCM, clé tirée de la clé secrète du serveur).
function sealTemp(text, secret) {
  const key = crypto.createHash('sha256').update(String(secret) + ':mot-de-passe-provisoire').digest();
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  const enc = Buffer.concat([c.update(String(text), 'utf8'), c.final()]);
  return [iv, c.getAuthTag(), enc].map((b) => b.toString('base64url')).join('.');
}
function openTemp(sealed, secret) {
  try {
    const [iv, tag, enc] = String(sealed || '').split('.').map((x) => Buffer.from(x, 'base64url'));
    const key = crypto.createHash('sha256').update(String(secret) + ':mot-de-passe-provisoire').digest();
    const d = crypto.createDecipheriv('aes-256-gcm', key, iv);
    d.setAuthTag(tag);
    return Buffer.concat([d.update(enc), d.final()]).toString('utf8');
  } catch (e) { return null; }
}
const ADMIN_WHATSAPP = '+243850171480';

// Mois précédent au format AAAA-MM (la rémunération d'octobre est préparée début novembre).
function previousPeriod(date = new Date()) {
  const d = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() - 1, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

// Numéro au format international (+243812345678), quelle que soit la façon de l'écrire :
// 0812 345 678, 812345678, 243812345678, 00243…, +243 812-345-678, +243 0812… null si ce n'est pas un numéro.
// Nombre de chiffres qui doit rester après l'indicatif pour être sûr que c'est bien lui (en Inde ou en Italie, un numéro local peut
// commencer par les mêmes chiffres que l'indicatif).
const restMin = (code, twice) => (code.length === 1 || code === '55' ? 10 : ['91', '39', '49', '95'].includes(code) || (twice && code.length === 2) ? 9 : code.length === 4 ? 10 : 8);
function normalizePhone(raw, countryCode) {
  let num = String(raw || '').trim().replace(/[\s.()\-\/]/g, '');
  if (num.startsWith('00')) num = '+' + num.slice(2);
  if (!/^\+?\d{6,18}$/.test(num)) return null;
  const dial = dialOf(countryCode);
  const d = dial ? dial.slice(1) : null;
  if (!num.startsWith('+')) {
    if (d && num.startsWith(d) && num.length - d.length >= restMin(d)) num = '+' + num;   // 243812345678
    else if (d) num = '+' + d + num.replace(/^0+/, '');
    else return num.replace(/^0+/, '').slice(0, 15);
  }
  const digits = num.slice(1), code = d && digits.startsWith(d) ? d : DIALS.find((x) => digits.startsWith(x));
  if (!code) return digits.length <= 15 ? num : null;
  let rest = digits.slice(code.length);
  // Indicatif écrit deux fois (« +243 » déjà affiché, puis 243812… tapé dans la case) : un seul est gardé.
  if (rest.startsWith(code) && rest.length - code.length >= restMin(code, true)) rest = rest.slice(code.length);
  rest = rest.replace(/^0+/, ''); // +243 0812… : le 0 du numéro local écrit après l'indicatif est retiré
  // Caraïbes (+1809, +1876…) : numéro complet tapé après l'indicatif (829 555 1234).
  if (code.length === 4 && /^1?[2-9]\d{9}$/.test(rest)) return '+1' + rest.slice(-10);
  return (code + rest).length <= 15 ? '+' + code + rest : null;
}
// Numéro à composer (SMS, WhatsApp). Au Congo-Brazzaville, en Côte d'Ivoire et au Bénin, le 0 du début fait partie du numéro même
// avec l'indicatif (+242 06…, +225 07…, +229 01…) : Eaji ne le garde pas, on le remet ici, sinon rien n'arrive.
function dialable(num) {
  const n = String(num || '');
  if (/^\+242[456]\d{7}$/.test(n) || /^\+225[157]\d{8}$/.test(n) || /^\+2291\d{8}$/.test(n)) return n.slice(0, 4) + '0' + n.slice(4);
  if (/^\+229[2-9]\d{7}$/.test(n)) return '+22901' + n.slice(4); // ancien numéro du Bénin (8 chiffres)
  return n || null;
}
// Les 9 derniers chiffres (ou moins pour un numéro court) : identiques quelle que soit l'écriture du numéro.
function phoneTail(raw) {
  const digits = String(raw || '').replace(/\D/g, '').replace(/^0+/, '');
  return digits.length >= 6 ? digits.slice(-9) : null;
}
const DIGITS_SQL = "regexp_replace(phone, '[^0-9]', '', 'g')";

// Retrouve un compte avec son email OU son numéro de téléphone, écrit de n'importe quelle façon
// (0812 345 678, 812345678, +243812345678, 00243…), même si le numéro a été enregistré autrement.
// countryCode (pays de l'appareil) départage deux comptes de pays différents.
async function findAccount(db, identifier, countryCode, { excludeId = null } = {}) {
  const raw = String(identifier || '').trim();
  if (!raw) return { creator: null, via: 'email' };
  if (raw.includes('@')) {
    return { creator: await db.query('SELECT * FROM creators WHERE lower(email) = lower($1)', [raw]), via: 'email' };
  }
  const num = raw.replace(/[\s.()\-\/]/g, '').replace(/^00/, '+');
  if (!/^\+?\d{6,15}$/.test(num)) return { creator: null, via: 'telephone' };
  const canon = normalizePhone(num, countryCode);
  // Indicatif d'un autre pays écrit sans le « + » (242066123456) : essayé aussi.
  const full = /^[1-9]\d{10,14}$/.test(num) ? normalizePhone('+' + num, countryCode) : null;
  const tail = phoneTail(num);
  const rows = await db.all(
    `SELECT * FROM creators WHERE (phone = $1 OR phone = $2 OR phone = $5 OR right(${DIGITS_SQL}, length($3)) = $3)
       AND ($4::uuid IS NULL OR id <> $4) LIMIT 10`, [canon, num, tail, excludeId, full]);
  if (rows.length <= 1) return { creator: rows[0] || null, via: 'telephone' };
  // Plusieurs comptes finissent par les mêmes chiffres : le même numéro exact d'abord, puis le pays.
  const digitsOf = (p) => String(p || '').replace(/\D/g, '');
  const exact = rows.filter((r) => r.phone === canon || r.phone === num || (canon && digitsOf(r.phone) === digitsOf(canon)));
  if (exact.length === 1) return { creator: exact[0], via: 'telephone' };
  const cc = String(countryCode || '').toUpperCase();
  const same = (exact.length ? exact : rows).filter((r) => r.country_code === cc);
  if (same.length === 1) return { creator: same[0], via: 'telephone' };
  return { creator: null, via: 'telephone', ambiguous: true };
}

// opts : { title, body } pour le texte affiché sur le téléphone, inApp:false pour ne rien mettre dans la cloche.
function makeNotifier(db, sendPush) {
  return async function notify(creatorId, kind, text, link = null, opts = {}) {
    if (!creatorId) return;
    if (opts.inApp !== false) {
      try {
        // opts.from : la personne concernée (null = cachée, comme dans « Groupes ») ; sinon celle du lien (message, abonnement).
        const from = opts.from !== undefined ? opts.from : (/^(?:dm|creator):([0-9a-f-]{36})$/i.exec(String(link || '')) || [])[1] || null;
        await db.query('INSERT INTO notifications (creator_id, kind, text, link, from_id) VALUES ($1, $2, $3, $4, $5)', [creatorId, kind, String(text).slice(0, 300), link, from]);
      } catch (e) { console.error('[Eaji] Notification non enregistrée :', e.message); }
    }
    // Sur l'appareil (écran verrouillé compris), sans faire attendre la personne qui agit.
    // Appels et messages : priorité haute (le téléphone en veille se réveille et sonne tout de suite) ;
    // un message reste gardé 24 h si le téléphone est éteint.
    if (sendPush) sendPush(creatorId, { kind, link, title: opts.title, body: opts.body || text,
      urgent: kind === 'appel' || kind === 'message', ttl: kind === 'message' ? 24 * 3600 : undefined }).catch(() => {});
  };
}

function register({ app, db, bcrypt, requireAuth, requireAdminPrincipal, requireAdminPermission, optionalViewerId,
  createDownloadUrl, isMonetizedCreator, trySendEmail, sendSms, notify,
  notifyAdmins = async () => 0, rateLimit = () => (req, res, next) => next(), getSecret = () => 'eaji' }) {
  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

  // ==================== 1. RÉMUNÉRATION MENSUELLE ====================
  // Budget : la rémunération totale d'un mois ne dépasse jamais ce pourcentage de ce qu'Eaji a gagné
  // ce mois-là (réglable par l'administrateur principal). Si les montants calculés dépassent le budget,
  // chaque créateur reçoit la même proportion de son montant.
  const DEFAULT_BUDGET_PERCENT = 30;
  async function budgetPercent() {
    const r = await db.query("SELECT value FROM app_settings WHERE key = 'payout_budget_percent'");
    const v = r ? Number(r.value) : DEFAULT_BUDGET_PERCENT;
    return Number.isFinite(v) && v >= 0 && v <= 100 ? v : DEFAULT_BUDGET_PERCENT;
  }
  async function eajiRevenueOf(period) {
    const r = await db.query(
      `SELECT COALESCE(SUM(amount_usd), 0)::float AS total FROM revenue_ledger
       WHERE beneficiary = 'eaji' AND created_at >= ($1 || '-01')::date AND created_at < ($1 || '-01')::date + interval '1 month'`, [period]);
    return Math.round((r ? r.total : 0) * 100) / 100;
  }
  async function budgetOf(period) {
    const percent = await budgetPercent();
    const revenue = await eajiRevenueOf(period);
    const budget = Math.round(revenue * percent) / 100;
    const used = await db.query("SELECT COALESCE(SUM(amount_usd), 0)::float AS total FROM monthly_payouts WHERE period = $1 AND status <> 'annule'", [period]);
    return { percent, revenue, budget, used: Math.round((used ? used.total : 0) * 100) / 100 };
  }

  async function prepareMonthlyPayouts(period) {
    const rows = await db.all(
      `SELECT c.id, c.country_code, c.phone,
              GREATEST(COALESCE((SELECT subscriber_count FROM subscriber_counts WHERE creator_id = c.id ORDER BY verified_at DESC LIMIT 1), 0),
                       (SELECT COUNT(*)::int FROM follows WHERE followed_id = c.id)) AS subscribers,
              -- Les vues des contenus créés par IA ne comptent jamais pour la rémunération.
              (SELECT COALESCE(SUM(view_count), 0)::int FROM content_items WHERE creator_id = c.id AND NOT ai_generated) AS views,
              (SELECT COUNT(*)::int FROM content_view_log v WHERE v.creator_id = c.id
                 AND v.day >= ($1 || '-01')::date AND v.day < ($1 || '-01')::date + interval '1 month'
                 AND NOT EXISTS (SELECT 1 FROM content_items ci WHERE ci.id = v.content_id AND ci.ai_generated)) AS monthly_views,
              EXISTS (SELECT 1 FROM premium_subscriptions ps WHERE ps.creator_id = c.id AND ps.ends_at > now()) AS premium,
              EXISTS (SELECT 1 FROM monthly_payouts mp WHERE mp.creator_id = c.id AND mp.period = $1) AS already
       FROM creators c WHERE c.account_status = 'actif'`, [period]);
    const candidates = [];
    for (const r of rows) {
      if (r.already) continue;
      if (!isMonetizedCreator(r.country_code, r.phone)) continue;
      if (!r.premium) continue; // rémunération réservée aux comptes Premium
      // Paliers des grands comptes + règle des 70 % de vues du mois.
      const p = calculateMonthlyPayout({ subscribers: Number(r.subscribers), views: Number(r.views), monthlyViews: Number(r.monthly_views), currency: 'USD' });
      if (!p.eligible || !(p.amount > 0)) continue;
      candidates.push({ r, p });
    }
    if (!candidates.length) return 0;
    // Budget du mois : ce qui reste après les lignes déjà préparées.
    const b = await budgetOf(period);
    const remaining = Math.max(0, b.budget - b.used);
    const totalBase = candidates.reduce((s, c) => s + c.p.amount, 0);
    const factor = totalBase > remaining ? remaining / totalBase : 1;
    let created = 0;
    for (const { r, p } of candidates) {
      const amount = Math.floor(p.amount * factor * 100) / 100;
      const ins = await db.query(
        `INSERT INTO monthly_payouts (period, creator_id, subscribers, views, amount_usd, monthly_views, paid_subscribers, base_amount_usd, budget_factor)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         ON CONFLICT (period, creator_id) DO NOTHING RETURNING id`,
        [period, r.id, r.subscribers, r.views, amount, r.monthly_views, p.paidSubscribers, p.amount, Math.round(factor * 10000) / 10000]);
      if (ins) created++;
    }
    return created;
  }

  // Chaque mois, la liste du mois écoulé est préparée toute seule (vérifié au démarrage puis toutes les 6 h).
  async function autoPrepare() {
    try {
      const period = previousPeriod();
      const done = await db.query("SELECT value FROM app_settings WHERE key = 'payouts_prepared'");
      if (done && done.value === period) return;
      const n = await prepareMonthlyPayouts(period);
      await db.query(
        `INSERT INTO app_settings (key, value) VALUES ('payouts_prepared', $1)
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`, [period]);
      console.log(`[Eaji] Rémunération ${period} préparée : ${n} créateur(s) éligible(s).`);
    } catch (e) { console.error('[Eaji] Préparation de la rémunération mensuelle impossible :', e.message); }
  }
  // Remplacé par la rémunération par période d'abonnement (cycles-routes.js) : plus de calcul par mois civil,
  // pour ne jamais payer deux fois. Les anciennes lignes de mois restent consultables et créditables.
  void autoPrepare;

  app.get('/api/admin/payouts', requireAdminPrincipal, async (req, res) => {
    const period = /^\d{4}-\d{2}$/.test(String(req.query.period || '')) ? req.query.period : previousPeriod();
    const items = await db.all(
      `SELECT m.id, m.period, m.subscribers, m.views, m.amount_usd, m.status, m.credited_at, cr.name, cr.country_code,
              m.monthly_views, m.paid_subscribers, m.base_amount_usd, m.budget_factor
       FROM monthly_payouts m JOIN creators cr ON cr.id = m.creator_id
       WHERE m.period = $1 ORDER BY m.amount_usd DESC`, [period]);
    const periods = (await db.all('SELECT DISTINCT period FROM monthly_payouts ORDER BY period DESC LIMIT 24')).map((p) => p.period);
    const sum = (st) => items.filter((i) => i.status === st).reduce((s, i) => s + Number(i.amount_usd), 0);
    const all = await db.query("SELECT COALESCE(SUM(amount_usd), 0)::float AS total FROM monthly_payouts WHERE status = 'credite'");
    res.json({ period, periods, items, toCredit: Math.round(sum('propose') * 100) / 100, credited: Math.round(sum('credite') * 100) / 100, creditedAllTime: all.total,
      budget: await budgetOf(period) });
  });

  // Pourcentage des revenus d'Eaji consacré chaque mois à la rémunération des créateurs.
  app.put('/api/admin/payouts/budget', requireAdminPrincipal, async (req, res) => {
    const percent = Number(req.body.percent);
    if (!Number.isFinite(percent) || percent < 0 || percent > 100) return res.status(400).json({ error: 'Le pourcentage doit être entre 0 et 100.' });
    await db.query(
      `INSERT INTO app_settings (key, value) VALUES ('payout_budget_percent', $1)
       ON CONFLICT (key) DO UPDATE SET value = $1, updated_at = now()`, [String(Math.round(percent * 10) / 10)]);
    res.json({ percent: await budgetPercent() });
  });

  // Recalcule (ajoute les nouveaux éligibles) pour une période donnée.
  app.post('/api/admin/payouts/prepare', requireAdminPrincipal, async (req, res) => {
    if (true) return res.status(410).json({ error: 'La rémunération est maintenant calculée automatiquement à chaque période d\'abonnement des créateurs.' });
    const period = /^\d{4}-\d{2}$/.test(String(req.body.period || '')) ? req.body.period : previousPeriod();
    const created = await prepareMonthlyPayouts(period);
    res.json({ period, created });
  });

  // Corriger le montant proposé d'un créateur (erreur de calcul) avant de créditer le mois.
  app.patch('/api/admin/payouts/:id', requireAdminPrincipal, async (req, res) => {
    if (!UUID_RE.test(req.params.id)) return res.status(400).json({ error: 'Identifiant invalide.' });
    const amount = Math.round(Number(req.body.amountUsd) * 100) / 100;
    if (!(amount >= 0) || amount > 1000000) return res.status(400).json({ error: 'Montant invalide.' });
    const r = await db.query("UPDATE monthly_payouts SET amount_usd = $1 WHERE id = $2 AND status = 'propose' RETURNING id", [amount, req.params.id]);
    if (!r) return res.status(404).json({ error: 'Ligne introuvable ou déjà créditée (pour une ligne créditée, corrige les gains du créateur).' });
    res.json({ updated: true, amountUsd: amount });
  });

  app.post('/api/admin/payouts/:id/cancel', requireAdminPrincipal, async (req, res) => {
    if (!UUID_RE.test(req.params.id)) return res.status(400).json({ error: 'Identifiant invalide.' });
    const r = await db.query("UPDATE monthly_payouts SET status = 'annule' WHERE id = $1 AND status = 'propose' RETURNING id", [req.params.id]);
    if (!r) return res.status(404).json({ error: 'Ligne introuvable ou déjà créditée.' });
    res.json({ cancelled: true });
  });

  // Crédite d'un coup toute la rémunération proposée du mois sur les gains des créateurs.
  app.post('/api/admin/payouts/credit', requireAdminPrincipal, async (req, res) => {
    const period = /^\d{4}-\d{2}$/.test(String(req.body.period || '')) ? req.body.period : previousPeriod();
    const credited = await db.all(
      `UPDATE monthly_payouts SET status = 'credite', credited_at = now()
       WHERE period = $1 AND status = 'propose' RETURNING id, creator_id, amount_usd`, [period]);
    for (const c of credited) {
      if (!(Number(c.amount_usd) > 0)) continue; // budget du mois épuisé : rien à ajouter
      await db.query(
        "INSERT INTO revenue_ledger (beneficiary, creator_id, source, amount_usd) VALUES ('createur', $1, 'remuneration', $2)",
        [c.creator_id, c.amount_usd]);
      await notify(c.creator_id, 'remuneration', `💰 Ta rémunération de ${period} (${Number(c.amount_usd).toFixed(2)} $) a été ajoutée à tes gains.`, 's-paiements');
    }
    const total = credited.reduce((s, c) => s + Number(c.amount_usd), 0);
    res.json({ period, creators: credited.length, total: Math.round(total * 100) / 100 });
  });

  // ==================== 2. MOT DE PASSE OUBLIÉ ====================
  // Demande transmise à l'administrateur (quand aucun code ne peut partir par email ou SMS).
  async function askAdmin(creator, identifier) {
    const pending = await db.query(
      "SELECT id, created_at FROM password_help_requests WHERE creator_id = $1 AND status = 'en_attente' ORDER BY created_at DESC LIMIT 1", [creator.id]);
    // Une seule demande ouverte par compte ; l'administrateur est relancé au plus toutes les 30 minutes.
    if (pending && Date.now() - new Date(pending.created_at).getTime() < 30 * 60 * 1000) return;
    if (pending) await db.query('UPDATE password_help_requests SET created_at = now() WHERE id = $1', [pending.id]);
    else await db.query('INSERT INTO password_help_requests (creator_id, identifier) VALUES ($1, $2)', [creator.id, String(identifier || '').slice(0, 120)]);
    notifyAdmins({ title: `🔑 Mot de passe oublié : ${creator.name}`,
      body: `${creator.phone || creator.email || ''} demande un nouveau mot de passe. Vérifie son identité, puis envoie-lui un mot de passe provisoire (onglet Créateurs).`,
      link: 'admin:v-creators', kind: 'mot_de_passe', permission: 'gerer_comptes_utilisateurs', urgent: true });
  }

  app.post('/api/auth/forgot', rateLimit('forgot', 30, 60 * 60 * 1000, 'Trop de demandes. Réessaie dans une heure.'), async (req, res) => {
    const identifier = req.body.identifier || req.body.email;
    const found = await findAccount(db, identifier, req.body.countryCode);
    const byPhone = found.via === 'telephone';
    const toAdmin = { noCode: true, adminWhatsapp: ADMIN_WHATSAPP,
      message: "Ta demande est envoyée à l'administrateur Eaji. Après vérification, il t'enverra un mot de passe provisoire par WhatsApp, SMS ou email, sur le numéro ou l'email de ton compte (jamais dans un message Eaji)." };
    const codeSent = { message: "Si un compte existe, un code vient d'être envoyé (regarde aussi les spams). Sans réponse, contacte l'administrateur Eaji.", noCode: false, adminWhatsapp: ADMIN_WHATSAPP };
    const creator = found.creator && found.creator.account_status === 'actif' ? found.creator : null;
    // Ni SMS ni email possibles pour ce compte : la demande part chez l'administrateur.
    // Numéro écrit et pas de SMS sur ce serveur : le code part à l'email du compte (sans attendre l'administrateur).
    const canEmail = Boolean(creator && creator.email && (!byPhone || !sendSms));
    // Même réponse qu'un compte existe ou non (personne ne peut deviner les comptes).
    if (!creator) return res.json(byPhone && !sendSms ? toAdmin : codeSent);
    if (!sendSms && !canEmail) {
      if (!found.ambiguous) await askAdmin(creator, identifier);
      return res.json(toAdmin);
    }
    const recent = await db.query("SELECT 1 FROM password_resets WHERE creator_id = $1 AND created_at > now() - interval '1 minute'", [creator.id]);
    if (recent) return res.json(codeSent);
    const code = crypto.randomInt(100000, 999999).toString();
    await db.query(
      "INSERT INTO password_resets (creator_id, code_hash, expires_at) VALUES ($1, $2, now() + interval '15 minutes')",
      [creator.id, await bcrypt.hash(code, 10)]);
    const text = `Eaji — code pour choisir un nouveau mot de passe : ${code} (valable 15 minutes). Si tu n'as rien demandé, ignore ce message.`;
    // Par sécurité, ce code n'est JAMAIS affiché à l'écran : il part seulement par email ou SMS.
    let delivered = false;
    if (canEmail) delivered = await trySendEmail(creator.email, 'Eaji — nouveau mot de passe', text);
    if (sendSms && creator.phone) delivered = (await sendSms(creator.phone, text).then(() => true, () => false)) || delivered;
    // L'email ou le SMS n'est pas parti : l'administrateur prend le relais.
    if (!delivered) { await askAdmin(creator, identifier); return res.json(toAdmin); }
    if (byPhone && !sendSms) return res.json({ ...codeSent, message: `Un code vient d'être envoyé à l'email de ton compte (${String(creator.email).replace(/^(.).*(@.*)$/, '$1***$2')}). Regarde aussi dans les spams.` });
    res.json(codeSent);
  });

  app.post('/api/auth/reset', async (req, res) => {
    const code = String(req.body.code || '').trim();
    const newPassword = String(req.body.newPassword || '');
    if (newPassword.length < 8) return res.status(400).json({ error: 'Le nouveau mot de passe doit contenir au moins 8 caractères.' });
    const creator = (await findAccount(db, req.body.identifier || req.body.email, req.body.countryCode)).creator;
    const reset = creator && await db.query(
      `SELECT * FROM password_resets WHERE creator_id = $1 AND used = FALSE AND expires_at > now()
       ORDER BY created_at DESC LIMIT 1`, [creator.id]);
    if (!reset || reset.attempts >= 5) return res.status(400).json({ error: 'Code invalide ou expiré. Demande un nouveau code.' });
    if (!(await bcrypt.compare(code, reset.code_hash))) {
      await db.query('UPDATE password_resets SET attempts = attempts + 1 WHERE id = $1', [reset.id]);
      return res.status(400).json({ error: 'Code invalide ou expiré. Demande un nouveau code.' });
    }
    await db.query('UPDATE password_resets SET used = TRUE WHERE id = $1', [reset.id]);
    await db.query(`UPDATE creators SET password_hash = $1, session_version = session_version + 1,
       temp_password_enc = NULL, must_change_password = FALSE WHERE id = $2`, [await bcrypt.hash(newPassword, 12), creator.id]);
    await db.query("UPDATE password_help_requests SET status = 'traitee', handled_at = now() WHERE creator_id = $1 AND status = 'en_attente'", [creator.id]);
    res.json({ updated: true });
  });

  // L'administrateur peut donner un mot de passe provisoire (après avoir vérifié l'identité par téléphone).
  // Il l'envoie ensuite lui-même par WhatsApp, SMS ou email au numéro / à l'email du compte — jamais par la
  // messagerie Eaji (pour éviter les arnaques). L'utilisateur devra en choisir un nouveau à la connexion.
  app.post('/api/admin/creators/:id/reset-password', requireAdminPermission('gerer_comptes_utilisateurs'), async (req, res) => {
    if (!UUID_RE.test(req.params.id)) return res.status(400).json({ error: 'Identifiant invalide.' });
    const alphabet = 'abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    let temp = ''; for (const b of crypto.randomBytes(10)) temp += alphabet[b % alphabet.length];
    const r = await db.query(
      `UPDATE creators SET password_hash = $1, session_version = session_version + 1,
         temp_password_enc = $3, temp_password_at = now(), must_change_password = TRUE
       WHERE id = $2 RETURNING name, phone, email`, [await bcrypt.hash(temp, 12), req.params.id, sealTemp(temp, getSecret())]);
    if (!r) return res.status(404).json({ error: 'Compte introuvable.' });
    await db.query("UPDATE password_help_requests SET status = 'traitee', handled_at = now() WHERE creator_id = $1 AND status = 'en_attente'", [req.params.id]);
    res.json({ temporaryPassword: temp, name: r.name, phone: r.phone, email: r.email });
  });

  // Colonne « Mot de passe » du tableau des comptes : mots de passe provisoires pas encore changés
  // et demandes « mot de passe oublié » en attente. Les mots de passe choisis par les utilisateurs
  // ne sont jamais lisibles (ils sont enregistrés sous forme d'empreinte impossible à inverser).
  app.get('/api/admin/password-info', requireAdminPermission('gerer_comptes_utilisateurs'), async (req, res) => {
    const temps = await db.all(
      `SELECT id, temp_password_enc, temp_password_at FROM creators
       WHERE must_change_password AND temp_password_enc IS NOT NULL AND account_status <> 'supprime'`);
    const requests = await db.all(
      `SELECT r.creator_id, MAX(r.created_at) AS created_at, MAX(c.name) AS name, MAX(c.phone) AS phone, MAX(c.email) AS email
       FROM password_help_requests r JOIN creators c ON c.id = r.creator_id
       WHERE r.status = 'en_attente' AND c.account_status <> 'supprime' GROUP BY r.creator_id ORDER BY 2 DESC`);
    const info = {};
    for (const t of temps) info[t.id] = { temp: openTemp(t.temp_password_enc, getSecret()), tempAt: t.temp_password_at };
    for (const q of requests) info[q.creator_id] = Object.assign(info[q.creator_id] || {}, { requestAt: q.created_at });
    res.json({ info, requests: requests.map((q) => ({ creatorId: q.creator_id, name: q.name, phone: q.phone, email: q.email, at: q.created_at })) });
  });

  // L'administrateur a réglé la demande autrement (la personne a retrouvé son mot de passe…).
  app.post('/api/admin/creators/:id/password-request-done', requireAdminPermission('gerer_comptes_utilisateurs'), async (req, res) => {
    if (!UUID_RE.test(req.params.id)) return res.status(400).json({ error: 'Identifiant invalide.' });
    await db.query("UPDATE password_help_requests SET status = 'traitee', handled_at = now() WHERE creator_id = $1 AND status = 'en_attente'", [req.params.id]);
    res.json({ done: true });
  });

  // ==================== 3. RECHERCHE ====================
  app.get('/api/search', async (req, res) => {
    const q = String(req.query.q || '').trim().slice(0, 60);
    if (q.length < 2) return res.json({ creators: [], contents: [] });
    const viewerId = optionalViewerId(req);
    const like = `%${q.replace(/[\\%_]/g, (m) => '\\' + m)}%`;
    const notBlocked = (col) => `NOT EXISTS (SELECT 1 FROM blocks b WHERE (b.blocker_id = ${col} AND b.blocked_id = $2) OR (b.blocker_id = $2 AND b.blocked_id = ${col}))`;
    const creators = await db.all(
      `SELECT c.id, c.name, c.country_code, c.photo_url, c.phone,
              (SELECT COUNT(*)::int FROM follows WHERE followed_id = c.id) AS followers
       FROM creators c WHERE c.account_status = 'actif' AND c.name ILIKE $1 AND ${notBlocked('c.id')}
       ORDER BY followers DESC, c.name LIMIT 20`, [like, viewerId]);
    for (const c of creators) {
      c.photoUrl = await createDownloadUrl(c.photo_url).catch(() => null);
      c.monetized = isMonetizedCreator(c.country_code, c.phone);
      delete c.photo_url; delete c.phone;
    }
    const contents = await db.all(
      `SELECT ci.id, ci.title, ci.content_type, ci.created_at, cr.id AS creator_id, cr.name AS creator_name
       FROM content_items ci JOIN creators cr ON cr.id = ci.creator_id
       WHERE ci.status = 'actif' AND cr.account_status = 'actif' AND ci.visibility_scope = 'public'
         AND ci.title ILIKE $1 AND ${notBlocked('cr.id')}
       ORDER BY ci.view_count DESC, ci.created_at DESC LIMIT 20`, [like, viewerId]);
    res.json({ creators, contents });
  });

  // ==================== 4. NOTIFICATIONS ====================
  app.get('/api/notifications', requireAuth, async (req, res) => {
    const items = await db.all(
      'SELECT id, kind, text, link, read_at, created_at, from_id FROM notifications WHERE creator_id = $1 ORDER BY id DESC LIMIT 50', [req.creatorId]);
    // La personne de chaque notification (nom, photo) : on peut lui répondre sans ouvrir Messages.
    // Les notifications de « Groupes » (« 👥 Nouveau message… ») ne disent jamais qui a écrit.
    const linkId = (n, re) => (re.exec(String(n.link || '')) || [])[1] || null;
    const posts = [...new Set(items.filter((n) => !n.from_id && n.kind === 'nouvelle_publication').map((n) => linkId(n, /^post:([0-9a-f-]{36})$/i)).filter(Boolean))];
    const authors = posts.length ? new Map((await db.all('SELECT id, creator_id FROM content_items WHERE id = ANY($1::uuid[])', [posts])).map((c) => [c.id, c.creator_id])) : new Map();
    const who = (n) => (String(n.text).startsWith('👥 Nouveau message') ? null
      : n.from_id || linkId(n, /^(?:dm|creator):([0-9a-f-]{36})$/i) || authors.get(linkId(n, /^post:([0-9a-f-]{36})$/i)) || null);
    const ids = [...new Set(items.map(who).filter((id) => id && id !== req.creatorId))];
    const people = new Map();
    if (ids.length) {
      for (const p of await db.all(`SELECT id, name, photo_url FROM creators cr WHERE id = ANY($1::uuid[]) AND account_status = 'actif'
          AND NOT EXISTS (SELECT 1 FROM blocks b WHERE (b.blocker_id = cr.id AND b.blocked_id = $2) OR (b.blocker_id = $2 AND b.blocked_id = cr.id))`, [ids, req.creatorId])) {
        people.set(p.id, { id: p.id, name: p.name, photoUrl: await createDownloadUrl(p.photo_url).catch(() => null) });
      }
    }
    items.forEach((n) => { n.from = people.get(who(n)) || null; delete n.from_id; });
    const unread = await db.query('SELECT COUNT(*)::int AS n FROM notifications WHERE creator_id = $1 AND read_at IS NULL', [req.creatorId]);
    res.json({ items, unread: unread.n });
  });

  app.post('/api/notifications/read-all', requireAuth, async (req, res) => {
    await db.query('UPDATE notifications SET read_at = now() WHERE creator_id = $1 AND read_at IS NULL', [req.creatorId]);
    res.json({ ok: true });
  });

  return { prepareMonthlyPayouts, previousPeriod };
}

module.exports = { sealTemp, openTemp, register, MIGRATIONS, makeNotifier, previousPeriod, findAccount, normalizePhone, dialable, ADMIN_WHATSAPP, phoneTail };
