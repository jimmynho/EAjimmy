// Eaji — empreinte digitale du téléphone : se connecter, et ouvrir le portefeuille ou les groupes à la place du code secret.
//
// L'empreinte ne quitte JAMAIS le téléphone. Le téléphone fabrique une clé gardée dans son coffre (application Android :
// « Keystore » ; navigateur : WebAuthn) que seul le doigt du propriétaire peut utiliser. Eaji ne garde que la partie
// publique de cette clé : le serveur envoie un défi au hasard, le téléphone le signe après l'empreinte, et le serveur
// vérifie la signature. Chaque défi sert une seule fois et vit 2 minutes.
//
// Une empreinte cesse de marcher toute seule quand le mot de passe est changé, quand le compte est déconnecté de partout,
// ou quand cet appareil est retiré de « Mes connexions ».
const crypto = require('crypto');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_KEYS = 10; // téléphones par compte (le plus ancien est retiré)

const MIGRATIONS = [
  `CREATE TABLE IF NOT EXISTS device_keys (
     id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
     creator_id UUID NOT NULL REFERENCES creators(id) ON DELETE CASCADE,
     kind TEXT NOT NULL CHECK (kind IN ('android', 'web')),
     public_key TEXT NOT NULL,
     credential_id TEXT,
     label TEXT,
     device_key TEXT,
     session_id UUID,
     session_version INTEGER NOT NULL DEFAULT 0,
     for_pin BOOLEAN NOT NULL DEFAULT FALSE,
     created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
     last_used_at TIMESTAMPTZ,
     revoked_at TIMESTAMPTZ)`,
  'CREATE INDEX IF NOT EXISTS device_keys_creator ON device_keys (creator_id) WHERE revoked_at IS NULL',
  `CREATE TABLE IF NOT EXISTS device_key_challenges (
     id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
     creator_id UUID REFERENCES creators(id) ON DELETE CASCADE,
     key_id UUID REFERENCES device_keys(id) ON DELETE CASCADE,
     purpose TEXT NOT NULL,
     challenge TEXT NOT NULL,
     expires_at TIMESTAMPTZ NOT NULL)`,
];

const b64url = (buf) => Buffer.from(buf).toString('base64url');
const fromB64 = (s) => Buffer.from(String(s || ''), 'base64'); // accepte aussi base64url
const sha256 = (b) => crypto.createHash('sha256').update(b).digest();

// Clé publique au format SPKI : courbe P-256 (Android et la plupart des navigateurs) ou RSA (certains ordinateurs).
function readPublicKey(raw) {
  try {
    const der = fromB64(raw);
    if (der.length < 60 || der.length > 1200) return null;
    const key = crypto.createPublicKey({ key: der, format: 'der', type: 'spki' });
    const ok = (key.asymmetricKeyType === 'ec' && key.asymmetricKeyDetails.namedCurve === 'prime256v1')
      || (key.asymmetricKeyType === 'rsa' && key.asymmetricKeyDetails.modulusLength >= 2048);
    return ok ? key : null;
  } catch (e) { return null; }
}

function create({ db }) {
  // Clé encore bonne : pas retirée, et mot de passe pas changé depuis.
  const LIVE = 'k.revoked_at IS NULL AND k.session_version = COALESCE(c.session_version, 0)';
  const liveKey = (id) => (UUID_RE.test(String(id || '')) ? db.query(
    `SELECT k.*, c.account_status, c.must_change_password FROM device_keys k JOIN creators c ON c.id = k.creator_id WHERE k.id = $1 AND ${LIVE}`, [id]) : null);
  // Appareil retiré de « Mes connexions » : son empreinte ne marche plus.
  async function revokeDevice(creatorId, sessionId, deviceKey) {
    await db.query(`UPDATE device_keys SET revoked_at = now() WHERE creator_id = $1 AND revoked_at IS NULL
      AND (session_id = $2 OR ($3::text IS NOT NULL AND device_key = $3))`, [creatorId, sessionId || null, deviceKey || null]).catch(() => {});
  }
  // Mot de passe changé (ou autres appareils déconnectés) DEPUIS ce téléphone : lui garde son empreinte, les autres non.
  async function keepOnly(creatorId, sessionId, deviceKey, version) {
    await db.query(`UPDATE device_keys SET session_version = $4 WHERE creator_id = $1 AND revoked_at IS NULL
      AND (session_id = $2 OR ($3::text IS NOT NULL AND device_key = $3))`, [creatorId, sessionId || null, deviceKey || null, version]).catch(() => {});
  }
  return { liveKey, revokeDevice, keepOnly };
}

function register({ app, db, bcrypt, requireAuth, rateLimit, keys, sessions, signSessionToken, security, notify, trySendEmail = async () => false,
  pin, allowedOrigins, phoneModel }) {
  const slog = (...a) => Promise.resolve(security.log(...a)).catch(() => {});
  const limit = rateLimit('empreinte', 60, 15 * 60 * 1000, 'Trop d\'essais. Réessaie dans quelques minutes.');

  async function newChallenge(purpose, { creatorId = null, keyId = null } = {}) {
    db.query("DELETE FROM device_key_challenges WHERE expires_at < now() - interval '10 minutes'").catch(() => {});
    const challenge = b64url(crypto.randomBytes(32));
    const r = await db.query(
      "INSERT INTO device_key_challenges (creator_id, key_id, purpose, challenge, expires_at) VALUES ($1, $2, $3, $4, now() + interval '2 minutes') RETURNING id",
      [creatorId, keyId, purpose, challenge]);
    return { challengeId: r.id, challenge };
  }
  // Un défi ne sert qu'une fois : il est effacé dès qu'on le lit.
  async function takeChallenge(id, purpose) {
    if (!UUID_RE.test(String(id || ''))) return null;
    return db.query('DELETE FROM device_key_challenges WHERE id = $1 AND purpose = $2 AND expires_at > now() RETURNING *', [id, purpose]);
  }
  // La signature vient-elle bien de cette clé, pour ce défi et pour cet usage ?
  function signedBy(publicKey, kind, purpose, challenge, body) {
    const key = readPublicKey(publicKey);
    if (!key) return false;
    try {
      if (kind === 'android') {
        return crypto.verify('sha256', Buffer.from(`eaji|${purpose}|${challenge}`), key, fromB64(body.signature));
      }
      // Navigateur (WebAuthn) : bon défi, bon site, et empreinte vraiment vérifiée par l'appareil.
      const clientRaw = fromB64(body.clientData), authData = fromB64(body.authData);
      const client = JSON.parse(clientRaw.toString('utf8'));
      // À l'activation, le navigateur crée la clé après l'empreinte (il ne signe pas encore) ; ensuite, il signe chaque défi.
      const creating = purpose === 'activer';
      if (client.type !== (creating ? 'webauthn.create' : 'webauthn.get') || client.challenge !== challenge || !allowedOrigins.has(client.origin)) return false;
      const host = new URL(client.origin).hostname, rp = /(^|\.)eaji\.org$/.test(host) ? 'eaji.org' : host;
      if (authData.length < 37 || !crypto.timingSafeEqual(authData.subarray(0, 32), sha256(rp))) return false;
      if ((authData[32] & 0x05) !== 0x05) return false; // présence (0x01) et empreinte ou code de l'appareil (0x04)
      return creating || crypto.verify('sha256', Buffer.concat([authData, sha256(clientRaw)]), key, fromB64(body.signature));
    } catch (e) { return false; }
  }

  // ---------- Activer l'empreinte de ce téléphone ----------
  // Preuve que c'est bien le propriétaire : il vient de se connecter, ou son code secret est ouvert. Sinon, son mot de passe est demandé.
  async function proven(req, me) {
    const pinOk = Boolean(me.pin_hash) && await pin.unlocked(req);
    const fresh = pinOk || !req.sessionId ? null : await db.query("SELECT 1 FROM user_sessions WHERE id = $1 AND created_at > now() - interval '15 minutes'", [req.sessionId]);
    return { pinOk, ok: pinOk || Boolean(fresh) };
  }
  app.post('/api/device-key/start', requireAuth, limit, async (req, res) => {
    const me = await db.query('SELECT name, pin_hash FROM creators WHERE id = $1', [req.creatorId]);
    res.json({ ...(await newChallenge('activer', { creatorId: req.creatorId })), name: me.name, confirm: !(await proven(req, me)).ok });
  });
  app.post('/api/device-key/register', requireAuth, limit, async (req, res) => {
    const b = req.body || {}, kind = b.kind === 'web' ? 'web' : 'android';
    const ch = await takeChallenge(b.challengeId, 'activer');
    if (!ch || ch.creator_id !== req.creatorId) return res.status(400).json({ error: 'Demande expirée : recommence.' });
    if (!signedBy(b.publicKey, kind, 'activer', ch.challenge, b)) return res.status(400).json({ error: 'L\'empreinte n\'a pas pu être vérifiée. Réessaie.' });
    const me = await db.query('SELECT name, email, password_hash, pin_hash, COALESCE(session_version, 0) AS v FROM creators WHERE id = $1', [req.creatorId]);
    const { pinOk, ok } = await proven(req, me);
    if (!ok) {
      if (!b.password) return res.status(403).json({ code: 'confirme', error: 'Écris ton mot de passe pour activer l\'empreinte.' });
      if (!(await bcrypt.compare(String(b.password), me.password_hash))) return res.status(403).json({ code: 'mot_de_passe', error: 'Mot de passe incorrect.' });
    }
    const label = String(phoneModel(req.headers['user-agent']) || 'Téléphone').slice(0, 120);
    // Un seul enregistrement par téléphone et par compte.
    if (req.deviceKey) await db.query('UPDATE device_keys SET revoked_at = now() WHERE creator_id = $1 AND device_key = $2 AND revoked_at IS NULL', [req.creatorId, req.deviceKey]);
    // Le code secret (portefeuille, groupes) n'est remplacé par l'empreinte que si la personne vient de le donner, ou n'en a pas encore.
    const k = await db.query(
      `INSERT INTO device_keys (creator_id, kind, public_key, credential_id, label, device_key, session_id, session_version, for_pin)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id, for_pin`,
      [req.creatorId, kind, String(b.publicKey), kind === 'web' ? String(b.credentialId || '').slice(0, 1400) : null, label, req.deviceKey || null,
       req.sessionId || null, me.v, pinOk]);
    await db.query(`UPDATE device_keys SET revoked_at = now() WHERE id IN (
      SELECT id FROM device_keys WHERE creator_id = $1 AND revoked_at IS NULL ORDER BY COALESCE(last_used_at, created_at) DESC OFFSET ${MAX_KEYS})`, [req.creatorId]);
    slog('empreinte_activee', 'info', { creatorId: req.creatorId, ip: req.ip, req, detail: `Empreinte activée sur ${label}` });
    const text = `L'empreinte de cet appareil (${label}) peut maintenant ouvrir ton compte Eaji. Si ce n'est pas toi, change ton mot de passe tout de suite.`;
    notify(req.creatorId, 'securite', `👆 ${text}`, 's-profil', { title: 'Empreinte activée', body: label }).catch(() => {});
    if (me.email) Promise.resolve(trySendEmail(me.email, 'Eaji — empreinte activée sur un appareil', text)).catch(() => {});
    res.status(201).json({ keyId: k.id, forPin: k.for_pin, name: me.name });
  });
  // Le code secret vient d'être donné : l'empreinte de ce téléphone pourra aussi le remplacer.
  app.post('/api/device-key/allow-pin', requireAuth, limit, async (req, res) => {
    const me = await db.query('SELECT pin_hash FROM creators WHERE id = $1', [req.creatorId]);
    if (!me || !me.pin_hash || !(await pin.unlocked(req))) return res.status(403).json({ code: 'pin_requis', error: 'Entre d\'abord ton code secret.' });
    const k = await keys.liveKey(req.body && req.body.keyId);
    if (!k || k.creator_id !== req.creatorId) return res.status(404).json({ code: 'cle_inconnue', error: 'Empreinte à réactiver.' });
    await db.query('UPDATE device_keys SET for_pin = TRUE WHERE id = $1', [k.id]);
    res.json({ forPin: true });
  });
  // Désactiver l'empreinte de ce téléphone.
  app.post('/api/device-key/remove', requireAuth, async (req, res) => {
    const id = String((req.body && req.body.keyId) || '');
    if (UUID_RE.test(id)) await db.query('UPDATE device_keys SET revoked_at = now() WHERE id = $1 AND creator_id = $2', [id, req.creatorId]);
    res.json({ removed: true });
  });

  // ---------- Utiliser l'empreinte ----------
  app.post('/api/device-key/challenge', limit, async (req, res) => {
    const purpose = req.body && req.body.purpose === 'code' ? 'code' : 'connexion';
    const k = await keys.liveKey(req.body && req.body.keyId);
    if (!k) return res.status(404).json({ code: 'cle_inconnue', error: 'Par sécurité, connecte-toi avec ton mot de passe, puis réactive l\'empreinte.' });
    if (purpose === 'code' && !k.for_pin) return res.status(403).json({ code: 'pin_requis', error: 'Entre une fois ton code secret : ensuite ton empreinte suffira.' });
    res.json(await newChallenge(purpose, { creatorId: k.creator_id, keyId: k.id }));
  });
  async function useKey(req, purpose) {
    const b = req.body || {};
    const ch = await takeChallenge(b.challengeId, purpose);
    if (!ch) return { status: 400, error: 'Demande expirée : recommence.' };
    const k = await keys.liveKey(ch.key_id);
    if (!k) return { status: 404, code: 'cle_inconnue', error: 'Par sécurité, connecte-toi avec ton mot de passe, puis réactive l\'empreinte.' };
    if (!signedBy(k.public_key, k.kind, purpose, ch.challenge, b)) {
      slog('empreinte_refusee', 'alerte', { creatorId: k.creator_id, ip: req.ip, req, detail: 'Signature d\'empreinte refusée' });
      return { status: 403, code: 'refusee', error: 'Empreinte refusée. Réessaie.' };
    }
    return { key: k };
  }
  // Se connecter : pas de mot de passe ni de code (le téléphone ET le doigt du propriétaire sont déjà deux preuves).
  app.post('/api/auth/login/device-key', limit, async (req, res) => {
    if (await security.isBlocked(req.ip, req.deviceKey)) return res.status(403).json({ error: 'Accès bloqué pour raisons de sécurité. Contacte l\'équipe Eaji si c\'est une erreur.' });
    const r = await useKey(req, 'connexion');
    if (!r.key) return res.status(r.status).json({ code: r.code, error: r.error });
    if (r.key.account_status && r.key.account_status !== 'actif') return res.status(403).json({ error: 'Ce compte est suspendu. Contacte l\'administrateur.' });
    const sid = await sessions.createSession(r.key.creator_id, req).catch(() => null);
    await db.query('UPDATE device_keys SET last_used_at = now(), session_id = $2, device_key = COALESCE($3, device_key) WHERE id = $1', [r.key.id, sid, req.deviceKey || null]);
    slog('connexion_empreinte', 'info', { creatorId: r.key.creator_id, ip: req.ip, req, detail: `Connexion avec l'empreinte (${r.key.label || 'appareil'})` });
    res.json({ token: signSessionToken(r.key.creator_id, { v: r.key.session_version, sid }), creatorId: r.key.creator_id, mustChangePassword: Boolean(r.key.must_change_password) });
  });
  // Ouvrir le portefeuille ou les groupes : l'empreinte à la place du code secret.
  app.post('/api/pin/device-key', requireAuth, limit, async (req, res) => {
    const r = await useKey(req, 'code');
    if (!r.key) return res.status(r.status).json({ code: r.code, error: r.error });
    if (r.key.creator_id !== req.creatorId || !r.key.for_pin) return res.status(403).json({ code: 'pin_requis', error: 'Entre ton code secret.' });
    await db.query('UPDATE device_keys SET last_used_at = now() WHERE id = $1', [r.key.id]);
    res.json({ ok: true, ...pin.grant(req) });
  });
}

module.exports = { MIGRATIONS, create, register, readPublicKey };
