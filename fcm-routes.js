// Eaji — notifications et appels vers l'APPLICATION ANDROID NATIVE (Firebase Cloud Messaging, API HTTP v1).
// Le Web Push (push-routes.js) continue de servir le site et l'ancienne application : ce fichier s'y AJOUTE.
//
// Comment ça marche :
//  1. l'application Android donne son « jeton Firebase » à la page eaji.org, qui l'envoie ici (/api/push/fcm-register) ;
//  2. chaque notification envoyée par push.sendTo() part aussi, par Firebase, vers ces téléphones ;
//  3. pour un appel, le message est « priorité haute » : le téléphone sonne même verrouillé, application fermée.
//
// Variable (Railway ET Render, la même) — c'est un SECRET, jamais envoyé à Claude ni pris en photo :
//   FIREBASE_SERVICE_ACCOUNT : le fichier JSON du compte de service Firebase (collé tel quel, ou en base64).
// Sans cette variable, rien ne change : seul le Web Push fonctionne, comme avant.
const crypto = require('crypto');

const MIGRATIONS = [
  `CREATE TABLE IF NOT EXISTS fcm_tokens (
     id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
     creator_id UUID NOT NULL REFERENCES creators(id) ON DELETE CASCADE,
     token TEXT UNIQUE NOT NULL,
     session_id UUID,
     session_version INTEGER NOT NULL DEFAULT 0,
     created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
     last_ok_at TIMESTAMPTZ)`,
  'CREATE INDEX IF NOT EXISTS fcm_tokens_creator_idx ON fcm_tokens (creator_id)',
];

const MAX_DEVICES = 10;
// Téléphones encore connectés à ce compte ($1).
const LIVE_DEVICES = `fcm_tokens f JOIN creators c ON c.id = f.creator_id
       WHERE f.creator_id = $1 AND c.account_status = 'actif' AND (
         (f.session_id IS NOT NULL AND EXISTS (SELECT 1 FROM user_sessions us WHERE us.id = f.session_id
            AND us.revoked_at IS NULL AND us.session_version = COALESCE(c.session_version, 0)))
         OR (f.session_id IS NULL AND f.session_version = COALESCE(c.session_version, 0)))`;
const OAUTH_URL = () => process.env.FCM_OAUTH_URL || 'https://oauth2.googleapis.com/token'; // tests automatiques seulement
const FCM_BASE = () => process.env.FCM_BASE_URL || 'https://fcm.googleapis.com';           // tests automatiques seulement

function serviceAccount() {
  const raw = String(process.env.FIREBASE_SERVICE_ACCOUNT || '').trim();
  if (!raw) return null;
  try {
    const json = JSON.parse(raw.startsWith('{') ? raw : Buffer.from(raw, 'base64').toString('utf8'));
    if (!json.client_email || !json.private_key || !json.project_id) return null;
    return { email: json.client_email, key: String(json.private_key).replace(/\\n/g, '\n'), projectId: json.project_id };
  } catch (e) { return null; }
}

function create({ db, getSecret, signSessionToken, tooMany = () => false, pinPass = () => '' }) {
  const sa = serviceAccount();
  if (process.env.FIREBASE_SERVICE_ACCOUNT && !sa) console.error('[Eaji] FIREBASE_SERVICE_ACCOUNT illisible : notifications Android natives désactivées.');
  else if (sa) console.log(`[Eaji] Notifications Android natives (Firebase) actives — projet ${sa.projectId}`);

  // Jeton d'accès Google (valable 1 h, renouvelé 5 min avant la fin).
  let access = { token: null, until: 0 };
  async function accessToken() {
    if (access.token && access.until > Date.now()) return access.token;
    const b64u = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
    const now = Math.floor(Date.now() / 1000);
    const unsigned = `${b64u({ alg: 'RS256', typ: 'JWT' })}.${b64u({
      iss: sa.email, scope: 'https://www.googleapis.com/auth/firebase.messaging', aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600 })}`;
    const sig = crypto.createSign('RSA-SHA256').update(unsigned).sign(sa.key).toString('base64url');
    const r = await fetch(OAUTH_URL(), {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${unsigned}.${sig}` }),
      signal: AbortSignal.timeout(10000),
    });
    const d = await r.json().catch(() => ({}));
    if (!r.ok || !d.access_token) throw new Error('Google a refusé le compte de service (' + r.status + ')');
    access = { token: d.access_token, until: Date.now() + (Number(d.expires_in || 3600) - 300) * 1000 };
    return access.token;
  }

  // « Ticket » d'un appel : permet de refuser depuis l'écran verrouillé sans ouvrir Eaji (valable pour CET appel seulement).
  const callTicket = (callId, calleeId) =>
    crypto.createHmac('sha256', getSecret()).update(`call-reject:${callId}:${calleeId}`).digest('base64url');

  // « Ticket » de réponse : permet de répondre à UNE personne depuis la notification, sans ouvrir Eaji. Valable 7 jours, pour ce
  // téléphone seulement ; il ne marche plus si le téléphone est déconnecté de « Mes connexions » ou si le mot de passe change.
  const sign = (text) => crypto.createHmac('sha256', getSecret()).update(text).digest('base64url');
  function replyTicket(me, other, deviceId) {
    const body = Buffer.from(JSON.stringify({ m: me, o: other, d: deviceId, e: Date.now() + 7 * 24 * 3600 * 1000 })).toString('base64url');
    return `${body}.${sign(`reponse:${body}`)}`;
  }
  async function readReplyTicket(ticket) {
    const [body, sig] = String(ticket || '').split('.');
    const given = Buffer.from(String(sig || '')), good = Buffer.from(sign(`reponse:${body}`));
    if (!body || given.length !== good.length || !crypto.timingSafeEqual(given, good)) return null;
    let t; try { t = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')); } catch (e) { return null; }
    if (!(t.e > Date.now())) return null;
    const row = await db.query(`SELECT f.session_id, COALESCE(c.session_version, 0) AS v FROM ${LIVE_DEVICES} AND f.id = $2`, [t.m, t.d]);
    return row ? { me: t.m, other: t.o, sid: row.session_id, v: Number(row.v) } : null;
  }
  // Contact du téléphone : ce qui se passe dans « Groupes » y reste, sauf si la personne a choisi de le montrer dans ses notifications.
  const groupsHidden = (me, other) => db.query(
    `SELECT 1 FROM phone_contacts pc JOIN creators c ON c.id = pc.owner_id
     WHERE pc.owner_id = $1 AND pc.contact_id = $2 AND NOT c.groups_notif`, [me, other]);
  // Placé avant toutes les règles du serveur : la réponse passe ensuite par la route normale des messages, avec les mêmes contrôles
  // (compte bloqué, liens interdits, groupes protégés, longueur…).
  async function nativeReply(req, res, next) {
    const m = req.method === 'POST' && /^\/api\/native\/(reply|read)$/.exec(req.path);
    if (!m) return next();
    const t = await readReplyTicket(req.body && req.body.ticket);
    if (!t) return res.status(403).json({ error: 'Ouvre Eaji pour répondre.' });
    if (tooMany(`reponse-native:${t.me}`, 90, 10 * 60 * 1000)) return res.status(429).json({ error: 'Trop de messages d\'un coup. Attends quelques minutes.' });
    // Caché entre-temps (réglage changé) : il faut ouvrir Eaji.
    if (await groupsHidden(t.me, t.other)) return res.status(423).json({ code: 'pin_requis', what: 'groupes', error: 'Ouvre Eaji pour répondre.' });
    req.headers.authorization = `Bearer ${signSessionToken(t.me, { v: t.v, sid: t.sid })}`;
    req.headers['x-eaji-pin'] = pinPass(t.me, t.sid); // la personne a elle-même permis de répondre depuis ses notifications, même groupes protégés
    if (m[1] === 'reply') {
      req.url = `/api/messages/${t.other}`;
      req.body = { text: String(req.body.text || '') };
      db.query('UPDATE direct_messages SET read_at = now() WHERE recipient_id = $1 AND sender_id = $2 AND read_at IS NULL AND space IS NULL', [t.me, t.other]).catch(() => {});
    } else {
      req.method = 'GET'; req.url = `/api/messages/${t.other}/recent`; // lire marque les messages comme lus
    }
    return next();
  }

  // Envoie un message « data » à un téléphone. Renvoie true si Firebase l'a accepté ; oublie les jetons morts.
  async function sendOne(row, data, urgent, ttl) {
    let status = 0, err = '';
    try {
      const r = await fetch(`${FCM_BASE()}/v1/projects/${sa.projectId}/messages:send`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${await accessToken()}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ message: { token: row.token, data,
          android: { priority: urgent ? 'HIGH' : 'NORMAL', ttl: `${ttl}s` } } }),
        signal: AbortSignal.timeout(10000),
      });
      status = r.status;
      if (!r.ok) err = JSON.stringify(await r.json().catch(() => ({})));
    } catch (e) { err = e.message; }
    if (status >= 200 && status < 300) {
      db.query('UPDATE fcm_tokens SET last_ok_at = now() WHERE id = $1', [row.id]).catch(() => {});
      return true;
    }
    // Application désinstallée, jeton périmé ou d'un autre projet : on l'oublie.
    if (status === 404 || /UNREGISTERED|SENDER_ID_MISMATCH|registration token is not a valid/i.test(err)) {
      await db.query('DELETE FROM fcm_tokens WHERE id = $1', [row.id]).catch(() => {});
    } else {
      console.warn(`[Eaji] Notification Android refusée par Firebase (code ${status || 'pas de réponse'}) ${err.slice(0, 200)}`);
    }
    return false;
  }

  // Téléphones (application native) d'un compte actif, encore connectés (pas déconnectés à distance).
  async function devicesOf(creatorId) {
    return db.all(`SELECT f.id, f.token FROM ${LIVE_DEVICES}`, [creatorId]);
  }

  // Appelé par push.sendTo() pour chaque notification (mêmes informations que le Web Push).
  async function sendTo(creatorId, { title, body, link, kind, tag, urgent, ttl } = {}) {
    if (!sa || !creatorId) return 0;
    try {
      const rows = await devicesOf(creatorId);
      if (!rows.length) return 0;
      const data = { kind: String(kind || 'info'), title: String(title || 'Eaji').slice(0, 80), body: String(body || '').slice(0, 240),
        link: String(link || ''), tag: String(tag || link || kind || 'eaji'), at: String(Date.now()) };
      // Appel : on ajoute ce qu'il faut à l'écran d'appel natif (nom, audio/vidéo, ticket pour « Refuser »).
      const m = /^call:([0-9a-f-]{36})$/i.exec(data.tag);
      if (m && (kind === 'appel' || kind === 'appel_fin')) {
        data.callId = m[1];
        const call = await db.query(
          'SELECT c.kind, c.callee_id, cr.name FROM calls c JOIN creators cr ON cr.id = c.caller_id WHERE c.id = $1', [m[1]]).catch(() => null);
        if (call) {
          data.callKind = String(call.kind || 'audio');
          data.callerName = String(call.name || '').slice(0, 80);
          if (kind === 'appel' && call.callee_id === creatorId) {
            data.ticket = callTicket(m[1], creatorId);
            data.api = String(process.env.PUBLIC_API_URL || 'https://api.eaji.org').replace(/\/$/, '');
          }
        }
      }
      // Message ou appel manqué : « Répondre » directement depuis la notification.
      const who = ['message', 'appel', 'appel_fin'].includes(kind) && /^dm:([0-9a-f-]{36})$/i.exec(data.link);
      const reply = who && !(await groupsHidden(creatorId, who[1]));
      if (reply) data.api = String(process.env.PUBLIC_API_URL || 'https://api.eaji.org').replace(/\/$/, '');
      const life = ttl != null ? Number(ttl) : (urgent ? 60 : 24 * 3600);
      let sent = 0;
      for (const row of rows) if (await sendOne(row, reply ? { ...data, replyTicket: replyTicket(creatorId, who[1], row.id) } : data, Boolean(urgent), life)) sent++;
      return sent;
    } catch (e) { console.error('[Eaji] Notification Android non envoyée :', e.message); return 0; }
  }

  // L'appel a été décroché ou refusé (sur un autre appareil) : les téléphones de l'appelé arrêtent de sonner.
  async function callStop(calleeId, callId) {
    if (!sa || !calleeId || !callId) return 0;
    try {
      const rows = await devicesOf(calleeId);
      let sent = 0;
      for (const row of rows) if (await sendOne(row, { kind: 'appel_stop', tag: `call:${callId}`, callId: String(callId), at: String(Date.now()) }, true, 60)) sent++;
      return sent;
    } catch (e) { return 0; }
  }

  function registerRoutes({ app, requireAuth, rateLimit }) {
    // L'application native (via la page eaji.org) enregistre le jeton Firebase de ce téléphone.
    app.post('/api/push/fcm-register', requireAuth, async (req, res) => {
      const token = String(req.body.token || '').trim();
      if (token.length < 20 || token.length > 4096 || !/^[\w:.\-]+$/.test(token)) return res.status(400).json({ error: 'Jeton de notification invalide.' });
      const c = await db.query('SELECT COALESCE(session_version, 0) AS v FROM creators WHERE id = $1', [req.creatorId]);
      await db.query(
        `INSERT INTO fcm_tokens (creator_id, token, session_id, session_version) VALUES ($1, $2, $3, $4)
         ON CONFLICT (token) DO UPDATE SET creator_id = $1, session_id = $3, session_version = $4, created_at = now()`,
        [req.creatorId, token, req.sessionId || null, c.v]);
      // pas plus de 10 téléphones par compte : on oublie les plus anciens
      await db.query(
        `DELETE FROM fcm_tokens WHERE creator_id = $1 AND id NOT IN
           (SELECT id FROM fcm_tokens WHERE creator_id = $1 ORDER BY created_at DESC LIMIT ${MAX_DEVICES})`, [req.creatorId]);
      res.status(201).json({ registered: true, enabled: Boolean(sa) });
    });

    // Déconnexion dans l'application native : ce téléphone ne reçoit plus rien pour ce compte.
    app.post('/api/push/fcm-unregister', requireAuth, async (req, res) => {
      await db.query('DELETE FROM fcm_tokens WHERE token = $1 AND creator_id = $2', [String(req.body.token || ''), req.creatorId]);
      res.json({ unregistered: true });
    });

    // « Refuser » sur l'écran d'appel natif (téléphone verrouillé, Eaji fermé) : pas de session, seulement le ticket de l'appel.
    app.post('/api/calls/:id/reject-native', rateLimit('rejnative', 30, 10 * 60 * 1000), async (req, res) => {
      const id = String(req.params.id || '');
      if (!/^[0-9a-f-]{36}$/i.test(id)) return res.status(400).json({ error: 'Appel invalide.' });
      const call = await db.query('SELECT id, callee_id FROM calls WHERE id = $1', [id]);
      const given = Buffer.from(String(req.body.ticket || ''));
      const good = call ? Buffer.from(callTicket(call.id, call.callee_id)) : Buffer.alloc(0);
      if (!call || given.length !== good.length || !crypto.timingSafeEqual(given, good)) return res.status(403).json({ error: 'Ticket invalide.' });
      await db.query(
        "UPDATE calls SET status = 'rejected', ended_at = now(), updated_at = now() WHERE id = $1 AND status = 'ringing'", [call.id]);
      callStop(call.callee_id, call.id).catch(() => {}); // ses autres téléphones arrêtent aussi de sonner
      res.json({ rejected: true });
    });
  }

  return { sendTo, callStop, registerRoutes, nativeReply, enabled: () => Boolean(sa) };
}

module.exports = { create, MIGRATIONS };
