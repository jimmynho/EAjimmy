// Eaji — appels : garder la communication quand le réseau change ou faiblit, et ajouter d'autres personnes à un appel.
//
//  • Reconnexion : quand le chemin entre les deux téléphones se coupe, l'appelant propose un nouveau chemin et l'appelé
//    répond, sans raccrocher. Chaque nouvel essai a un numéro (restart_seq) : les anciens chemins sont oubliés.
//  • Appel à plusieurs : un appel à deux devient une « conférence » (group_calls sans groupe). Chaque personne ajoutée reçoit
//    un appel normal (sonnerie, notification, historique, appel manqué) qui la fait entrer dans la conférence.
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const MIGRATIONS = [
  'ALTER TABLE calls ADD COLUMN IF NOT EXISTS restart_seq INTEGER NOT NULL DEFAULT 0',
  'ALTER TABLE calls ADD COLUMN IF NOT EXISTS restart_offer TEXT',
  'ALTER TABLE calls ADD COLUMN IF NOT EXISTS restart_answer TEXT',
  'ALTER TABLE calls ADD COLUMN IF NOT EXISTS restart_wanted BOOLEAN NOT NULL DEFAULT FALSE',
  'ALTER TABLE calls ADD COLUMN IF NOT EXISTS conf_id UUID',
  'CREATE INDEX IF NOT EXISTS calls_conf_idx ON calls (conf_id) WHERE conf_id IS NOT NULL',
  'ALTER TABLE group_calls ALTER COLUMN group_id DROP NOT NULL',
];

const HERE = "m.left_at IS NULL AND m.last_seen > now() - interval '20 seconds'"; // vraiment dans l'appel en ce moment

// Suivi d'un appel : la page donne ce qu'elle a déjà (s = numéro de reconnexion, i = chemins reçus, a = réponse reçue)
// et ne reçoit que le nouveau. Une ancienne page encore ouverte (sans ces indications) reçoit tout, comme avant.
function progress(call, me, query) {
  if (query.i === undefined) {
    const { restart_seq, restart_offer, restart_answer, restart_wanted, conf_id, ...before } = call;
    return before;
  }
  const caller = call.caller_id === me, seq = Number(query.s) || 0, same = seq === call.restart_seq;
  const out = { id: call.id, status: call.status, kind: call.kind, delivered: call.delivered, seq: call.restart_seq,
    ice: same ? (call.ice || []).slice(Math.max(0, Number(query.i) || 0)) : [] };
  if (caller && call.answer_sdp && query.a !== '1') out.answer_sdp = call.answer_sdp;
  if (caller && same && call.restart_answer && query.r !== '1') out.restart_answer = call.restart_answer;
  if (!caller && call.restart_offer && call.restart_seq > seq) { out.restart_offer = call.restart_offer; out.ice = call.ice || []; }
  if (caller && call.restart_wanted) out.wanted = true;
  if (call.conf_id) out.conf_id = call.conf_id;
  return out;
}

function register({ app, db, requireAuth, rateLimit, isBlockedBetween, callsClosed = async () => false, push, fcm, maxPeople = 8 }) {
  const checkId = (req, res, next) => (UUID_RE.test(req.params.id) ? next() : res.status(400).json({ error: 'Appel invalide.' }));
  const sdpOk = (s) => typeof s === 'string' && s.startsWith('v=0') && s.length < 60000;

  // ---------- Reconnexion ----------
  app.post('/api/calls/:id/restart', requireAuth, checkId, async (req, res) => {
    const offer = req.body && req.body.offer;
    if (offer === undefined) {
      // L'appelé a perdu la connexion : l'appelant va proposer un nouveau chemin.
      const r = await db.query("UPDATE calls SET restart_wanted = TRUE WHERE id = $1 AND (caller_id = $2 OR callee_id = $2) AND status = 'accepted' RETURNING restart_seq", [req.params.id, req.creatorId]);
      return r ? res.json({ seq: r.restart_seq }) : res.status(409).json({ error: 'Appel terminé.' });
    }
    if (!sdpOk(offer)) return res.status(400).json({ error: 'Appel invalide.' });
    const r = await db.query(
      `UPDATE calls SET restart_seq = restart_seq + 1, restart_offer = $3, restart_answer = NULL, restart_wanted = FALSE,
              caller_ice = '[]'::jsonb, callee_ice = '[]'::jsonb, updated_at = now()
       WHERE id = $1 AND caller_id = $2 AND status = 'accepted' RETURNING restart_seq`, [req.params.id, req.creatorId, offer]);
    return r ? res.json({ seq: r.restart_seq }) : res.status(409).json({ error: 'Appel terminé.' });
  });
  app.post('/api/calls/:id/restart-answer', requireAuth, checkId, async (req, res) => {
    const { seq, answer } = req.body || {};
    if (!sdpOk(answer)) return res.status(400).json({ error: 'Appel invalide.' });
    const r = await db.query(
      "UPDATE calls SET restart_answer = $4, updated_at = now() WHERE id = $1 AND callee_id = $2 AND restart_seq = $3 AND status = 'accepted' RETURNING id",
      [req.params.id, req.creatorId, Number(seq) || 0, answer]);
    return r ? res.json({ ok: true }) : res.status(409).json({ error: 'Cet essai de reconnexion est dépassé.' });
  });

  // ---------- Appel à plusieurs ----------
  const inCall = (confId, me) => db.query(
    `SELECT 1 FROM group_call_members m JOIN group_calls g ON g.id = m.call_id WHERE m.call_id = $1 AND m.creator_id = $2 AND m.left_at IS NULL AND g.group_id IS NULL AND g.status = 'en_cours'`, [confId, me]);
  const present = (confId, except) => db.all(
    `SELECT m.creator_id AS id, cr.name FROM group_call_members m JOIN creators cr ON cr.id = m.creator_id WHERE m.call_id = $1 AND m.creator_id <> $2 AND ${HERE}`, [confId, except]);
  async function blockedWithAnyone(who, people) {
    for (const p of people) if (p.id !== who && await isBlockedBetween(who, p.id)) return true;
    return false;
  }

  // L'appel à deux devient une conférence (les deux gardent leur communication, sans coupure).
  app.post('/api/calls/:id/conf', requireAuth, checkId, async (req, res) => {
    const call = await db.query("SELECT id, conf_id FROM calls WHERE id = $1 AND (caller_id = $2 OR callee_id = $2) AND status = 'accepted'", [req.params.id, req.creatorId]);
    if (!call) return res.status(409).json({ error: 'Attends que la personne ait décroché pour ajouter quelqu\'un.' });
    if (call.conf_id) return res.json({ confId: call.conf_id });
    const g = await db.query('INSERT INTO group_calls (group_id, started_by) VALUES (NULL, $1) RETURNING id', [req.creatorId]);
    const up = await db.query('UPDATE calls SET conf_id = $2 WHERE id = $1 AND conf_id IS NULL RETURNING conf_id', [call.id, g.id]);
    if (up) return res.json({ confId: up.conf_id });
    // Les deux personnes ont appuyé en même temps : une seule conférence est gardée.
    await db.query('DELETE FROM group_calls WHERE id = $1', [g.id]);
    const again = await db.query('SELECT conf_id FROM calls WHERE id = $1', [call.id]);
    res.json({ confId: again.conf_id });
  });

  app.post('/api/group-calls/:id/join', requireAuth, checkId, async (req, res) => {
    const conf = req.params.id;
    const mine = await db.query(
      `SELECT 1 FROM calls c JOIN group_calls g ON g.id = c.conf_id WHERE c.conf_id = $1 AND (c.caller_id = $2 OR c.callee_id = $2) AND c.status = 'accepted' AND g.status = 'en_cours' LIMIT 1`, [conf, req.creatorId]);
    if (!mine) return res.status(404).json({ error: 'Cet appel est terminé.' });
    const others = await present(conf, req.creatorId);
    if (others.length >= maxPeople) return res.status(429).json({ error: `Appel complet (${maxPeople} personnes au maximum).` });
    if (await blockedWithAnyone(req.creatorId, others)) return res.status(403).json({ error: 'Tu ne peux pas entrer dans cet appel.' });
    await db.query(
      `INSERT INTO group_call_members (call_id, creator_id) VALUES ($1, $2)
       ON CONFLICT (call_id, creator_id) DO UPDATE SET joined_at = now(), last_seen = now(), left_at = NULL`, [conf, req.creatorId]);
    await db.query('DELETE FROM group_call_signals WHERE call_id = $1 AND (from_id = $2 OR to_id = $2)', [conf, req.creatorId]);
    res.json({ callId: conf, others });
  });

  // Ajouter une personne : elle reçoit un appel normal.
  app.post('/api/group-calls/:id/add', requireAuth, checkId, rateLimit('appel_ajout', 40, 10 * 60 * 1000, 'Trop d\'appels d\'un coup. Attends quelques minutes.'), async (req, res) => {
    const conf = req.params.id, who = String((req.body && req.body.creatorId) || '');
    if (!UUID_RE.test(who) || who === req.creatorId) return res.status(400).json({ error: 'Choisis une autre personne.' });
    if (!(await inCall(conf, req.creatorId))) return res.status(404).json({ error: 'Tu ne participes pas à cet appel.' });
    const target = await db.query("SELECT id, name FROM creators WHERE id = $1 AND account_status = 'actif'", [who]);
    if (!target) return res.status(404).json({ error: 'Compte introuvable.' });
    const others = await present(conf, req.creatorId);
    if (others.some((p) => p.id === who)) return res.status(409).json({ error: `${target.name} est déjà dans l'appel.` });
    if (await blockedWithAnyone(who, [{ id: req.creatorId }, ...others])) return res.status(403).json({ error: `${target.name} ne peut pas être ajouté(e) à cet appel.` });
    if (await callsClosed(req.creatorId, who)) return res.status(403).json({ error: "Ce compte ne reçoit pas d'appels." });
    await db.query("UPDATE calls SET status = 'missed', updated_at = now() WHERE status = 'ringing' AND created_at < now() - interval '60 seconds'");
    const ringing = await db.all("SELECT callee_id FROM calls WHERE conf_id = $1 AND status = 'ringing'", [conf]);
    if (ringing.some((c) => c.callee_id === who)) return res.json({ ringing: true });
    if (others.length + ringing.length + 1 >= maxPeople) return res.status(429).json({ error: `Appel complet (${maxPeople} personnes au maximum).` });
    const call = await db.query("INSERT INTO calls (caller_id, callee_id, kind, offer_sdp, conf_id) VALUES ($1, $2, 'audio', '', $3) RETURNING id", [req.creatorId, who, conf]);
    const me = await db.query('SELECT name FROM creators WHERE id = $1', [req.creatorId]);
    push.sendTo(who, { kind: 'appel', urgent: true, ttl: 60, tag: `call:${call.id}`, link: `dm:${req.creatorId}`,
      title: '📞 Appel entrant', body: `${me.name} t'appelle sur Eaji (appel à plusieurs). Touche pour répondre.` });
    res.status(201).json({ callId: call.id, name: target.name });
  });

  // Deuxième appel reçu pendant une communication : on fait entrer cette personne dans l'appel en cours.
  app.post('/api/group-calls/:id/attach', requireAuth, checkId, async (req, res) => {
    const conf = req.params.id, callId = String((req.body && req.body.callId) || '');
    if (!UUID_RE.test(callId)) return res.status(400).json({ error: 'Appel invalide.' });
    if (!(await inCall(conf, req.creatorId))) return res.status(404).json({ error: 'Tu ne participes pas à cet appel.' });
    const call = await db.query("SELECT id, caller_id FROM calls WHERE id = $1 AND callee_id = $2 AND status = 'ringing'", [callId, req.creatorId]);
    if (!call) return res.status(409).json({ error: 'L\'appelant a raccroché : cet appel n\'est plus disponible.' });
    const others = await present(conf, req.creatorId);
    if (others.length + 1 >= maxPeople) return res.status(429).json({ error: `Appel complet (${maxPeople} personnes au maximum).` });
    if (await blockedWithAnyone(call.caller_id, others)) return res.status(403).json({ error: 'Cette personne ne peut pas entrer dans cet appel.' });
    await db.query("UPDATE calls SET status = 'accepted', answer_sdp = '', answered_at = now(), updated_at = now(), conf_id = $2 WHERE id = $1 AND status = 'ringing'", [callId, conf]);
    fcm.callStop(req.creatorId, callId).catch(() => {}); // ses autres téléphones arrêtent de sonner
    res.json({ added: true });
  });

  // Personnes appelées qui n'ont pas encore répondu (affichées dans l'appel).
  const invited = (confId) => db.all(
    `SELECT DISTINCT ON (c.callee_id) c.callee_id AS id, cr.name,
            CASE WHEN c.status = 'ringing' AND c.created_at < now() - interval '60 seconds' THEN 'missed' ELSE c.status END AS status
     FROM calls c JOIN creators cr ON cr.id = c.callee_id
     WHERE c.conf_id = $1 AND c.status IN ('ringing', 'rejected', 'missed') AND c.created_at > now() - interval '75 seconds'
       AND NOT EXISTS (SELECT 1 FROM group_call_members m WHERE m.call_id = $1 AND m.creator_id = c.callee_id AND ${HERE})
     ORDER BY c.callee_id, c.created_at DESC`, [confId]);
  return { invited, present };
}

module.exports = { MIGRATIONS, register, progress };
