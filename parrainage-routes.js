// Eaji — parrainage : chaque compte a son lien personnel, qui ouvre Eaji dans le Play Store.
//  • /i/CODE : Android → Play Store (Google garde le code et le donne à l'application à l'installation) ;
//    iPhone ou ordinateur → le site, avec le code ; WhatsApp, Facebook… → l'aperçu du lien.
//  • Un nouveau compte ouvert avec ce code est compté pour la personne qui a envoyé le lien (une seule fois).
//  • Récompenses (en pause tant que l'administrateur principal ne les active pas) : jamais pour une installation ou un compte créé,
//    seulement quand l'invité a vraiment utilisé Eaji plusieurs jours différents. Les deux reçoivent leur part dans « Mes gains »,
//    après un délai de vérification, dans la limite d'un plafond par parrain, d'un budget par mois et d'une date de fin.
//  • Anti-fraude : même téléphone = jamais récompensé ; réseau identique ou arrivées en rafale = vérification par l'administrateur.
//    Le retrait demande toujours l'identité vérifiée (règle des retraits, inchangée).
const crypto = require('crypto');

const LETTERS = '23456789ABCDEFGHJKMNPQRSTUVWXYZ'; // sans 0, O, 1, I, L : facile à lire et à dicter
const CODE_RE = /^[2-9A-HJKMNP-Z]{6}$/;
const STORE = 'https://play.google.com/store/apps/details?id=org.eaji.app';
const NEW_DAYS = 7; // un compte ouvert depuis plus longtemps n'est plus « nouveau »
const DAY_MS = 86400000, DAY_MINUTES = 3; // une journée compte à partir de 3 minutes dans Eaji
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Robots qui préparent l'aperçu d'un lien (« CUBOT » est une marque de téléphones).
const PREVIEW_RE = /(?<!cu)bot\b|crawler|spider|facebookexternalhit|facebookcatalog|^WhatsApp\/|SkypeUriPreview|vkShare/i;
const esc = (v) => String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const r2 = (n) => Math.round(Number(n) * 100) / 100;
const usd = (n) => r2(n).toFixed(2).replace('.', ',') + ' $';

// Réglages de départ (modifiables dans le tableau de bord). Montants en dollars.
const DEFAULTS = { actif: false, parrain: 0.20, filleul: 0.10, jours: 7, fenetre: 10, delai: 3, plafond: 25, budget: 50, fin: null };
const LIMITS = { parrain: [0, 5], filleul: [0, 5], jours: [2, 30], fenetre: [2, 60], delai: [0, 30], plafond: [1, 500], budget: [1, 10000] };

const MIGRATIONS = [
  `CREATE TABLE IF NOT EXISTS parrain_codes (
     creator_id UUID PRIMARY KEY REFERENCES creators(id) ON DELETE CASCADE,
     code TEXT NOT NULL UNIQUE,
     opens INTEGER NOT NULL DEFAULT 0,
     net_key TEXT,
     created_at TIMESTAMPTZ NOT NULL DEFAULT now())`,
  // state : sans (pas de récompense), en_cours, attente (condition remplie, délai), verifier (administrateur), verse, expire, refuse
  `CREATE TABLE IF NOT EXISTS parrainages (
     invitee_id UUID PRIMARY KEY REFERENCES creators(id) ON DELETE CASCADE,
     referrer_id UUID NOT NULL REFERENCES creators(id) ON DELETE CASCADE,
     source TEXT NOT NULL,
     same_phone BOOLEAN NOT NULL DEFAULT FALSE,
     created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
     state TEXT NOT NULL DEFAULT 'sans',
     gain_parrain NUMERIC(6,2) NOT NULL DEFAULT 0,
     gain_filleul NUMERIC(6,2) NOT NULL DEFAULT 0,
     need_days INTEGER,
     until TIMESTAMPTZ,
     delay_days INTEGER,
     release_at TIMESTAMPTZ,
     flags TEXT,
     net_key TEXT,
     paid_parrain NUMERIC(6,2),
     paid_filleul NUMERIC(6,2),
     paid_at TIMESTAMPTZ,
     handled_by UUID)`,
  'CREATE INDEX IF NOT EXISTS parrainages_referrer ON parrainages (referrer_id, created_at DESC)',
  'CREATE INDEX IF NOT EXISTS parrainages_state ON parrainages (state, release_at)',
  `CREATE TABLE IF NOT EXISTS parrain_jours (
     creator_id UUID NOT NULL REFERENCES creators(id) ON DELETE CASCADE,
     day DATE NOT NULL,
     PRIMARY KEY (creator_id, day))`,
];

const newCode = () => Array.from({ length: 6 }, () => LETTERS[crypto.randomInt(LETTERS.length)]).join('');
const storeLink = (code) => STORE + (code ? '&referrer=' + encodeURIComponent(`utm_source=parrainage&utm_campaign=${code}`) : '');
const today = (t = Date.now()) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Kinshasa', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(t));
const endOf = (days) => new Date(`${today(Date.now() + days * DAY_MS)}T23:59:59+01:00`); // fin de la journée à Kinshasa, dans N jours
const MONTH = "date_trunc('month', now() AT TIME ZONE 'Africa/Kinshasa') AT TIME ZONE 'Africa/Kinshasa'";

function register({ app, db, requireAuth, requireAdmin, requireAdminPrincipal, rateLimit, notify, notifyAdmins = async () => {}, isLeader = () => true, everyMs = Number(process.env.EAJI_PARRAIN_MS) || 5 * 60 * 1000 }) {
  const site = () => (process.env.PUBLIC_SITE_URL || 'https://eaji.org').replace(/\/$/, '');

  // ---------- Réglages ----------
  async function settings() {
    const r = await db.query("SELECT value FROM app_settings WHERE key = 'parrainage'");
    let v = {}; try { v = r ? JSON.parse(r.value) : {}; } catch (e) { v = {}; }
    return { ...DEFAULTS, ...v };
  }
  const open = (s) => Boolean(s.actif) && (!s.fin || Date.now() < new Date(s.fin).getTime()) && (s.parrain > 0 || s.filleul > 0);

  async function codeOf(creatorId) {
    for (let i = 0; i < 6; i++) {
      const r = await db.query('SELECT code FROM parrain_codes WHERE creator_id = $1', [creatorId]);
      if (r) return r.code;
      await db.query('INSERT INTO parrain_codes (creator_id, code) VALUES ($1, $2) ON CONFLICT DO NOTHING', [creatorId, newCode()]);
    }
    throw new Error('code de parrainage');
  }
  const owner = (code) => (CODE_RE.test(code)
    ? db.query("SELECT c.id, c.name, c.created_at, p.net_key FROM parrain_codes p JOIN creators c ON c.id = p.creator_id WHERE p.code = $1 AND c.account_status = 'actif'", [code]) : null);
  const safe = (fn) => (req, res) => fn(req, res).catch((e) => { console.error('[Eaji] Parrainage :', e.message); if (!res.headersSent) res.status(500).json({ error: 'Eaji est occupé. Réessaie dans un instant.' }); });

  // ---------- Le lien ----------
  app.get('/i/:code', rateLimit('parrain-lien', 600, 15 * 60 * 1000, 'Trop de demandes. Réessaie dans quelques minutes.'), safe(async (req, res) => {
    const code = String(req.params.code || '').toUpperCase(), ua = String(req.headers['user-agent'] || '');
    const who = await Promise.resolve(owner(code)).catch(() => null), ok = who ? code : '';
    res.set({ 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex' });
    const store = storeLink(ok), web = `${site()}/${ok ? `?parrain=${ok}` : ''}`;
    if (PREVIEW_RE.test(ua)) {
      const title = who ? `${who.name} t'invite sur Eaji` : 'Rejoins Eaji', text = 'Publie, fais des lives, appelle et discute avec tes amis. Installe Eaji gratuitement.';
      return res.type('html').send(`<!DOCTYPE html><html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${esc(title)}</title>
<meta name="robots" content="noindex"><meta name="description" content="${esc(text)}"><meta property="og:type" content="website"><meta property="og:site_name" content="Eaji"><meta property="og:title" content="${esc(title)}">
<meta property="og:description" content="${esc(text)}"><meta property="og:image" content="${esc(site())}/icon-512.png"><meta property="og:image:width" content="512"><meta property="og:image:height" content="512"><meta name="twitter:card" content="summary"></head>
<body style="font:17px sans-serif;text-align:center;padding:40px 20px;background:#B9E8F5;color:#0E2A3A"><h1>${esc(title)}</h1><p>${esc(text)}</p><p><a href="${esc(store)}" style="display:inline-block;background:#0B4A8F;color:#fff;border-radius:99px;padding:14px 28px;text-decoration:none">Installer Eaji</a></p></body></html>`);
    }
    if (ok) db.query('UPDATE parrain_codes SET opens = opens + 1 WHERE code = $1', [ok]).catch(() => {});
    res.redirect(302, /Android/i.test(ua) ? store : web);
  }));

  // ---------- Mon lien, mes invités, ma récompense ----------
  const canJoin = (me) => Date.now() - new Date(me.first_login_at || me.created_at).getTime() < NEW_DAYS * DAY_MS;
  const daysOf = async (id) => (await db.query(
    `SELECT COUNT(*)::int AS n FROM parrain_jours j JOIN parrainages p ON p.invitee_id = j.creator_id
     WHERE j.creator_id = $1 AND j.day <= (p.until AT TIME ZONE 'Africa/Kinshasa')::date`, [id])).n;
  const PUBLIC = (s) => ({ parrain: r2(s.parrain), filleul: r2(s.filleul), jours: s.jours, fenetre: s.fenetre, delai: s.delai, plafond: s.plafond, fin: s.fin });
  app.get('/api/parrainage/me', requireAuth, safe(async (req, res) => {
    const code = await codeOf(req.creatorId), s = await settings();
    if (req.netKey) await db.query('UPDATE parrain_codes SET net_key = $2 WHERE creator_id = $1 AND net_key IS DISTINCT FROM $2', [req.creatorId, req.netKey]);
    const me = await db.query('SELECT created_at, first_login_at FROM creators WHERE id = $1', [req.creatorId]);
    const n = await db.query(
      `SELECT COUNT(*)::int AS total, COUNT(*) FILTER (WHERE p.created_at >= ${MONTH})::int AS month
       FROM parrainages p JOIN creators i ON i.id = p.invitee_id WHERE p.referrer_id = $1 AND NOT p.same_phone AND i.account_status = 'actif'`, [req.creatorId]);
    const won = await db.query('SELECT COALESCE(SUM(paid_parrain), 0)::float AS t FROM parrainages WHERE referrer_id = $1', [req.creatorId]);
    const invited = await db.all(
      `SELECT i.id, i.name, p.created_at AS date, p.state, p.paid_parrain::float AS paid FROM parrainages p JOIN creators i ON i.id = p.invitee_id
       WHERE p.referrer_id = $1 AND NOT p.same_phone AND i.account_status = 'actif' ORDER BY p.created_at DESC LIMIT 30`, [req.creatorId]);
    const by = await db.query('SELECT c.name, p.state, p.gain_filleul::float AS gain, p.need_days, p.until, p.paid_filleul::float AS paid FROM parrainages p JOIN creators c ON c.id = p.referrer_id WHERE p.invitee_id = $1', [req.creatorId]);
    const bonus = by && by.gain > 0 && ['en_cours', 'attente', 'verifier', 'verse'].includes(by.state)
      ? { state: by.state === 'verifier' ? 'attente' : by.state, gain: by.gain, days: Math.min(by.need_days, await daysOf(req.creatorId)), need: by.need_days, until: by.until } : null;
    res.json({ code, total: n.total, month: n.month, won: r2(won.t), invitedBy: by ? by.name : null, canEnterCode: !by && canJoin(me), program: open(s) ? PUBLIC(s) : null, bonus,
      invited: invited.map((i) => ({ id: i.id, name: i.name, date: i.date, state: i.state === 'verifier' ? 'attente' : i.state, paid: i.paid || 0 })) });
  }));

  // ---------- Contrôles contre la fraude ----------
  const otherOnPhone = (id) => db.query(
    `SELECT 1 AS x FROM device_links a JOIN device_links b ON b.device_key = a.device_key AND b.creator_id <> a.creator_id WHERE a.creator_id = $1 LIMIT 1`, [id]).catch(() => null);
  async function networkFlags(who, netKey) {
    const flags = [];
    if (netKey && who.net_key === netKey) flags.push('reseau_parrain');
    const n = await db.query(
      `SELECT COUNT(*) FILTER (WHERE net_key = $2 AND created_at > now() - interval '7 days')::int AS net, COUNT(*) FILTER (WHERE created_at > now() - interval '1 hour')::int AS hour
       FROM parrainages WHERE referrer_id = $1`, [who.id, netKey || '-']);
    if (n.net >= 2) flags.push('reseau_groupe');
    if (n.hour >= 10) flags.push('rafale');
    return flags;
  }

  // ---------- « Je viens de la part de… » (automatique après l'inscription, ou code écrit à la main) ----------
  app.post('/api/parrainage/rejoindre', requireAuth, rateLimit('parrain-code', 20, 15 * 60 * 1000, 'Trop d\'essais. Réessaie dans quelques minutes.', (req) => req.creatorId), safe(async (req, res) => {
    const code = String((req.body && req.body.code) || '').trim().toUpperCase();
    const source = ['play', 'lien', 'code'].includes(req.body && req.body.source) ? req.body.source : 'code';
    const who = await owner(code);
    if (!who) return res.status(404).json({ code: 'inconnu', error: 'Ce code n\'existe pas. Vérifie les 6 lettres et chiffres.' });
    if (who.id === req.creatorId) return res.status(409).json({ code: 'soi', error: 'C\'est ton propre code : envoie-le à tes amis.' });
    const me = await db.query('SELECT name, created_at, first_login_at FROM creators WHERE id = $1', [req.creatorId]);
    if (!canJoin(me)) return res.status(409).json({ code: 'ancien', error: 'Le code se donne dans les 7 jours qui suivent l\'inscription.' });
    if (new Date(who.created_at) > new Date(me.created_at)) return res.status(409).json({ code: 'plus_recent', error: 'Ce compte a été créé après le tien : il ne peut pas t\'avoir invité.' });
    const same = Boolean((req.deviceKey && await db.query('SELECT 1 AS x FROM device_links WHERE device_key = $1 AND creator_id <> $2 LIMIT 1', [req.deviceKey, req.creatorId]).catch(() => null)) || await otherOnPhone(req.creatorId));
    const s = await settings(), pays = open(s) && !same, flags = pays ? await networkFlags(who, req.netKey) : [];
    const until = endOf(s.fenetre - 1);
    const row = await db.query(
      `INSERT INTO parrainages (invitee_id, referrer_id, source, same_phone, net_key, state, gain_parrain, gain_filleul, need_days, until, delay_days, flags)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) ON CONFLICT (invitee_id) DO NOTHING RETURNING invitee_id`,
      [req.creatorId, who.id, source, same, req.netKey || null, pays ? 'en_cours' : 'sans', pays ? s.parrain : 0, pays ? s.filleul : 0, pays ? s.jours : null, pays ? until : null, pays ? s.delai : null, flags.join(',') || null]);
    if (!row) return res.status(409).json({ code: 'deja', error: 'Tu as déjà indiqué la personne qui t\'a invité.' });
    if (!same) notify(who.id, 'parrainage', `🤝 ${me.name} vient de s'inscrire sur Eaji avec ton lien.`, `creator:${req.creatorId}`, { title: '🤝 Parrainage' });
    if (pays && s.filleul > 0) notify(req.creatorId, 'parrainage', `🎁 Bienvenue sur Eaji ! Utilise Eaji ${s.jours} jours différents d'ici le ${until.toLocaleDateString('fr-FR', { timeZone: 'Africa/Kinshasa' })} et reçois ${usd(s.filleul)}.`, 'parrain', { title: '🎁 Ton bonus de bienvenue', from: null });
    res.status(201).json({ ok: true, name: who.name });
  }));

  // ---------- Jours d'utilisation : appelé à chaque passage d'un compte connecté (api-server.js, touchSeen) ----------
  const SPENT = new Map(); // compte → { day, ms, last, done }
  function touch(id) {
    const now = Date.now(), day = today(now); let u = SPENT.get(id);
    if (!u || u.day !== day) { if (SPENT.size > 50000) SPENT.clear(); u = { day, ms: 0, last: now, done: false }; SPENT.set(id, u); return; }
    u.ms += Math.min(now - u.last, 90000); u.last = now; // Eaji fermé entre-temps : au plus 1 min 30 comptée
    if (u.done || u.ms < DAY_MINUTES * 60000) return;
    u.done = true; markDay(id, day).catch(() => { u.done = false; });
  }
  async function markDay(id, day) {
    const r = await db.query("INSERT INTO parrain_jours (creator_id, day) SELECT $1, $2::date WHERE EXISTS (SELECT 1 FROM parrainages WHERE invitee_id = $1 AND state = 'en_cours') ON CONFLICT DO NOTHING RETURNING day", [id, day]);
    if (r) await reached(id);
  }
  // L'invité a utilisé Eaji assez de jours : délai de vérification, ou contrôle par l'administrateur si quelque chose est bizarre.
  async function reached(id) {
    const p = await db.query("SELECT p.*, i.name, i.account_status FROM parrainages p JOIN creators i ON i.id = p.invitee_id WHERE p.invitee_id = $1 AND p.state = 'en_cours'", [id]);
    if (!p || (await daysOf(id)) < p.need_days) return;
    const flags = new Set(String(p.flags || '').split(',').filter(Boolean)); if (await otherOnPhone(id)) flags.add('telephone');
    const state = flags.size ? 'verifier' : 'attente';
    const up = await db.query("UPDATE parrainages SET state = $2, flags = $3, release_at = now() + make_interval(days => $4) WHERE invitee_id = $1 AND state = 'en_cours' RETURNING referrer_id", [id, state, [...flags].join(',') || null, Number(p.delay_days) || 0]);
    if (!up) return;
    if (Number(p.gain_parrain) > 0) notify(p.referrer_id, 'parrainage', `🎉 ${p.name} utilise vraiment Eaji : ta récompense de ${usd(p.gain_parrain)} est en vérification.`, 'parrain', { title: '🤝 Parrainage', from: id });
    if (Number(p.gain_filleul) > 0) notify(id, 'parrainage', `🎉 Bravo ! Ton bonus de ${usd(p.gain_filleul)} est en vérification.`, 'parrain', { title: '🎁 Ton bonus de bienvenue', from: null });
    if (state === 'verifier') Promise.resolve(notifyAdmins({ title: '🏆 Parrainage à vérifier', body: `${p.name} : récompense mise en attente`, link: 'admin:v-parrainage', kind: 'parrainage' })).catch(() => {});
  }

  // ---------- Versements (toutes les 5 minutes, sur un seul serveur) ----------
  const spentThisMonth = async () => (await db.query(`SELECT COALESCE(SUM(COALESCE(paid_parrain, 0) + COALESCE(paid_filleul, 0)), 0)::float AS t FROM parrainages WHERE paid_at >= ${MONTH}`)).t;
  let running = false;
  async function payDue() {
    if (running) return; running = true;
    try {
      // Assez de jours (serveur redémarré au mauvais moment) ou temps écoulé : vérifié une dernière fois, puis terminé.
      for (const p of await db.all("SELECT invitee_id FROM parrainages p WHERE state = 'en_cours' AND (until < now() OR (SELECT COUNT(*) FROM parrain_jours j WHERE j.creator_id = p.invitee_id) >= need_days) LIMIT 200")) {
        await reached(p.invitee_id); await db.query("UPDATE parrainages SET state = 'expire' WHERE invitee_id = $1 AND state = 'en_cours' AND until < now()", [p.invitee_id]);
      }
      const due = await db.all(
        `SELECT p.*, i.name AS invitee, i.account_status AS ist, r.name AS referrer, r.account_status AS rst FROM parrainages p JOIN creators i ON i.id = p.invitee_id JOIN creators r ON r.id = p.referrer_id
         WHERE p.state = 'attente' AND p.release_at <= now() ORDER BY p.release_at LIMIT 200`);
      if (!due.length) return;
      const s = await settings();
      for (const p of due) {
        if (p.ist !== 'actif') { await db.query("UPDATE parrainages SET state = 'refuse' WHERE invitee_id = $1 AND state = 'attente'", [p.invitee_id]); continue; }
        // Un autre compte est apparu sur ce téléphone pendant le délai (sauf si l'administrateur a déjà accepté).
        if (!p.handled_by && await otherOnPhone(p.invitee_id)) { await db.query("UPDATE parrainages SET state = 'verifier', flags = 'telephone' WHERE invitee_id = $1 AND state = 'attente'", [p.invitee_id]); continue; }
        const done = await db.query(`SELECT COUNT(*)::int AS n FROM parrainages WHERE referrer_id = $1 AND paid_parrain > 0 AND paid_at >= ${MONTH}`, [p.referrer_id]);
        const a = p.rst === 'actif' && done.n < s.plafond ? Number(p.gain_parrain) : 0, b = Number(p.gain_filleul); // plafond du parrain atteint : l'invité garde son bonus
        if (r2(await spentThisMonth()) + a + b > Number(s.budget) + 0.001) break; // budget du mois atteint : les suivants attendent le mois prochain
        // En une seule demande : soit tout est fait (état + les deux versements), soit rien. Jamais payé deux fois.
        const paid = await db.query(
          `WITH up AS (UPDATE parrainages SET state = 'verse', paid_at = now(), paid_parrain = $2, paid_filleul = $3 WHERE invitee_id = $1 AND state = 'attente' RETURNING invitee_id, referrer_id),
                ins AS (INSERT INTO revenue_ledger (beneficiary, creator_id, source, amount_usd, note)
                        SELECT 'createur', v.id, 'parrainage', v.amount, v.note FROM up, LATERAL (VALUES (up.referrer_id, $2::numeric, 'parrain'), (up.invitee_id, $3::numeric, 'filleul')) AS v(id, amount, note) WHERE v.amount > 0 RETURNING 1)
           SELECT (SELECT COUNT(*) FROM up)::int AS n, (SELECT COUNT(*) FROM ins)::int AS lines`, [p.invitee_id, a, b]);
        if (!paid.n) continue;
        if (a > 0) notify(p.referrer_id, 'paiement', `🎁 +${usd(a)} dans tes gains : ${p.invitee} utilise Eaji grâce à toi.`, 's-paiements', { from: null });
        if (b > 0) notify(p.invitee_id, 'paiement', `🎁 +${usd(b)} dans tes gains : ton bonus de bienvenue est versé.`, 's-paiements', { from: null });
      }
    } finally { running = false; }
  }
  const timer = setInterval(() => { if (isLeader()) payDue().catch((e) => console.error('[Eaji] Récompenses de parrainage :', e.message)); }, everyMs); timer.unref();

  // ---------- Classement (toute l'équipe du tableau de bord) ----------
  const SINCE = { semaine: "now() - interval '7 days'", mois: MONTH, tout: "'-infinity'::timestamptz" };
  app.get('/api/admin/parrainage', requireAdmin, safe(async (req, res) => {
    const period = Object.prototype.hasOwnProperty.call(SINCE, String(req.query.periode)) ? String(req.query.periode) : 'mois';
    const ranking = await db.all(
      `SELECT r.id, r.name, r.country_code AS country, k.opens, x.signups, x.came_back, x.same_phone, x.last
       FROM (SELECT p.referrer_id, COUNT(*) FILTER (WHERE NOT p.same_phone)::int AS signups,
                    COUNT(*) FILTER (WHERE NOT p.same_phone AND i.last_seen_at > p.created_at + interval '1 day')::int AS came_back,
                    COUNT(*) FILTER (WHERE p.same_phone)::int AS same_phone, MAX(p.created_at) AS last
             FROM parrainages p JOIN creators i ON i.id = p.invitee_id AND i.account_status = 'actif'
             WHERE p.created_at >= ${SINCE[period]} GROUP BY p.referrer_id) x
       JOIN creators r ON r.id = x.referrer_id LEFT JOIN parrain_codes k ON k.creator_id = r.id
       ORDER BY x.signups DESC, x.came_back DESC, x.last ASC LIMIT 200`);
    res.json({ period, ranking });
  }));

  // ---------- Récompenses : réglages, budget, vérifications (administrateur principal seulement) ----------
  const state = async () => {
    const s = await settings();
    const t = await db.query(
      `SELECT COALESCE(SUM(COALESCE(paid_parrain, 0) + COALESCE(paid_filleul, 0)), 0)::float AS total, COUNT(*) FILTER (WHERE state = 'en_cours')::int AS running, COUNT(*) FILTER (WHERE state = 'attente')::int AS waiting,
              COALESCE(SUM(gain_parrain + gain_filleul) FILTER (WHERE state IN ('attente', 'verifier')), 0)::float AS promised FROM parrainages`);
    const review = await db.all(
      `SELECT i.id, i.name, r.name AS referrer, p.flags, p.created_at AS date, (p.gain_parrain + p.gain_filleul)::float AS amount FROM parrainages p JOIN creators i ON i.id = p.invitee_id JOIN creators r ON r.id = p.referrer_id
       WHERE p.state = 'verifier' ORDER BY p.created_at LIMIT 100`);
    return { settings: s, open: open(s), month: r2(await spentThisMonth()), total: r2(t.total), running: t.running, waiting: t.waiting, promised: r2(t.promised), review };
  };
  app.get('/api/admin/parrainage/recompenses', requireAdminPrincipal, safe(async (req, res) => res.json(await state())));
  app.put('/api/admin/parrainage/recompenses', requireAdminPrincipal, safe(async (req, res) => {
    const now = await settings(), next = { ...now }, b = req.body || {};
    for (const k of Object.keys(LIMITS)) {
      if (b[k] === undefined) continue;
      const v = Number(String(b[k]).replace(',', '.')), [lo, hi] = LIMITS[k];
      if (!Number.isFinite(v) || v < lo || v > hi) return res.status(400).json({ error: `Valeur à corriger (${k}) : entre ${lo} et ${hi}.` });
      next[k] = k === 'parrain' || k === 'filleul' || k === 'budget' ? r2(v) : Math.round(v);
    }
    if (next.fenetre < next.jours) return res.status(400).json({ error: 'Le nombre de jours pour y arriver doit être au moins égal au nombre de jours d\'utilisation.' });
    if (b.fin !== undefined) {
      const d = b.fin ? new Date(`${String(b.fin).slice(0, 10)}T23:59:59+01:00`) : null;
      if (d && Number.isNaN(d.getTime())) return res.status(400).json({ error: 'Date de fin à corriger.' });
      next.fin = d ? d.toISOString() : null;
    }
    if (typeof b.actif === 'boolean') {
      if (b.actif && !(next.parrain > 0 || next.filleul > 0)) return res.status(400).json({ error: 'Mets un montant pour le parrain ou pour l\'invité.' });
      if (b.actif && (!next.fin || new Date(next.fin).getTime() < Date.now())) next.fin = endOf(90).toISOString(); // toujours une fin : 3 mois, modifiable
      next.actif = b.actif;
    }
    await db.query("INSERT INTO app_settings (key, value, updated_at) VALUES ('parrainage', $1, now()) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()", [JSON.stringify(next)]);
    res.json(await state());
  }));
  app.post('/api/admin/parrainage/:id/decision', requireAdminPrincipal, safe(async (req, res) => {
    if (!UUID_RE.test(req.params.id) || typeof (req.body && req.body.ok) !== 'boolean') return res.status(400).json({ error: 'Demande incomplète.' });
    const p = await db.query("UPDATE parrainages SET state = $2, handled_by = $3, release_at = now() WHERE invitee_id = $1 AND state = 'verifier' RETURNING referrer_id, gain_parrain", [req.params.id, req.body.ok ? 'attente' : 'refuse', req.adminId]);
    if (!p) return res.status(404).json({ error: 'Déjà traité.' });
    if (!req.body.ok) {
      const i = await db.query('SELECT name FROM creators WHERE id = $1', [req.params.id]);
      if (Number(p.gain_parrain) > 0) notify(p.referrer_id, 'parrainage', `La récompense pour ${i.name} n'a pas été validée après vérification. Une question ? Écris à l'équipe Eaji.`, 'parrain', { title: '🤝 Parrainage', from: null });
    } else await payDue();
    res.json(await state());
  }));
  app.get('/api/admin/parrainage/:id', requireAdmin, safe(async (req, res) => {
    if (!UUID_RE.test(req.params.id)) return res.status(400).json({ error: 'Compte inconnu.' });
    const invited = await db.all(
      `SELECT i.id, i.name, i.country_code AS country, i.city, p.source, p.same_phone, p.created_at AS date, (i.last_seen_at > p.created_at + interval '1 day') AS came_back
       FROM parrainages p JOIN creators i ON i.id = p.invitee_id WHERE p.referrer_id = $1 AND i.account_status = 'actif' ORDER BY p.created_at DESC LIMIT 500`, [req.params.id]);
    res.json({ invited });
  }));

  return { touch, markDay, payDue };
}

module.exports = { register, MIGRATIONS, storeLink, CODE_RE };
