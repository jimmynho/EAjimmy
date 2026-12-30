// Eaji — recherche dans mes messages, envoyés et reçus (conversations privées, ou groupes et contacts du téléphone).
// Ce qui est rangé dans « 👥 Groupes » ne sort jamais dans la recherche des Messages, et demande le code secret si les groupes sont protégés.
function register({ app, db, requireAuth, rateLimit, groupsOpen }) {
  app.get('/api/messages-search', requireAuth, rateLimit('msgsearch', 120, 60 * 1000, null, (req) => req.creatorId), async (req, res) => {
    const q = String(req.query.q || '').trim().slice(0, 80), groups = req.query.space === 'groups', space = ['zando', 'projets'].includes(req.query.space) ? req.query.space : null;
    if (q.length < 2) return res.json({ results: [] });
    if (groups && !(await groupsOpen(req))) return res.status(423).json({ code: 'pin_requis', what: 'groupes', error: 'Tes groupes sont protégés : entre ton code secret.' });
    const like = '%' + q.replace(/[\\%_]/g, '\\$&') + '%';
    const dm = await db.all(
      `SELECT m.id, m.text, m.file_name, m.created_at, m.sender_id = $1 AS mine, o.id AS other_id, o.name AS other_name
       FROM direct_messages m JOIN creators o ON o.id = CASE WHEN m.sender_id = $1 THEN m.recipient_id ELSE m.sender_id END
       WHERE (m.sender_id = $1 OR m.recipient_id = $1) AND m.deleted_at IS NULL AND (m.text ILIKE $2 OR m.file_name ILIKE $2)
         AND m.space IS NOT DISTINCT FROM $4
         AND ($4::text IS NOT NULL OR EXISTS (SELECT 1 FROM phone_contacts pc WHERE pc.owner_id = $1 AND pc.contact_id = o.id) = $3)
       ORDER BY m.created_at DESC LIMIT 60`, [req.creatorId, like, groups, space]);
    const gr = groups ? await db.all(
      `SELECT m.id, m.text, m.file_name, m.created_at, m.sender_id = $1 AS mine, g.id AS group_id, g.name AS other_name
       FROM group_messages m JOIN chat_groups g ON g.id = m.group_id JOIN chat_group_members me ON me.group_id = g.id AND me.creator_id = $1 AND g.space IS NULL
       WHERE m.deleted_at IS NULL AND (m.text ILIKE $2 OR m.file_name ILIKE $2) ORDER BY m.created_at DESC LIMIT 60`, [req.creatorId, like]) : [];
    // Un message long est coupé autour du mot cherché.
    const cut = (t) => { t = String(t || '').replace(/\s+/g, ' '); const i = t.toLowerCase().indexOf(q.toLowerCase()); return t.length < 120 ? t : (i > 40 ? '…' : '') + t.slice(Math.max(0, i - 40), i + 90) + '…'; };
    const results = [...dm, ...gr].sort((a, b) => new Date(b.created_at) - new Date(a.created_at)).slice(0, 60)
      .map((m) => ({ otherId: m.other_id || null, groupId: m.group_id || null, name: m.other_name, text: cut(m.text || '📎 ' + m.file_name), at: m.created_at, mine: m.mine }));
    res.json({ results });
  });
}
module.exports = { register };
