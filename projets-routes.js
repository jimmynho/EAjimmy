// Eaji — 🤝 Entrepreneurs : porteurs de projet et bailleurs.
//  • Chacun s'identifie : porteur de projet, bailleur, ou les deux. Photo de profil obligatoire.
//  • Le porteur crée son établissement virtuel (200 mots au plus) et ses projets : images, vidéos, 200 mots au plus, fichier PDF.
//  • Le bailleur voit les projets ; le porteur voit les profils des bailleurs. Un projet sponsorisé ou avec une cagnotte ouverte est vu de tous.
//  • Le PDF n'est ouvert qu'aux bailleurs et au porteur.
//  • Cagnotte : ouverte seulement après vérification de l'identité et accord de l'administration. L'argent va DIRECTEMENT au porteur :
//    sur son numéro mobile money (Eaji ne touche pas l'argent, le porteur confirme ce qu'il a reçu), ou de portefeuille à portefeuille
//    (même réglage que les transferts : TRANSFERS_ENABLED).
//  • Messages, appels et entretiens vidéo restent dans cet espace (voir la colonne « space » : ESPACES ci-dessous).
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SECTORS = ['agriculture', 'commerce', 'technologie', 'energie', 'sante', 'education', 'industrie', 'construction', 'transport', 'artisanat', 'finance', 'autre'];
const KINDS = ['personne', 'entreprise', 'cooperative', 'ong', 'banque', 'fonds', 'autre'];
const MAX_WORDS = 200, MAX_PHOTOS = 5, MAX_VIDEOS = 3, MAX_PROJECTS = 10;
const norm = (v) => String(v || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const round2 = (n) => Math.round(Number(n) * 100) / 100;
const words = (t) => (String(t || '').match(/\S+/g) || []).length;

// Espaces séparés : les conversations, appels et groupes de Zando et des Entrepreneurs ne se mélangent pas avec « Messages ».
const ESPACES = ['zando', 'projets'];
const espaceOf = (v) => (ESPACES.includes(v) ? v : null);

const MIGRATIONS = [
  'ALTER TABLE direct_messages ADD COLUMN IF NOT EXISTS space TEXT',
  'ALTER TABLE calls ADD COLUMN IF NOT EXISTS space TEXT',
  'ALTER TABLE chat_groups ADD COLUMN IF NOT EXISTS space TEXT',
  "ALTER TABLE group_calls ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'audio'",
  `CREATE TABLE IF NOT EXISTS projet_profils (
     creator_id UUID PRIMARY KEY REFERENCES creators(id) ON DELETE CASCADE,
     is_owner BOOLEAN NOT NULL DEFAULT FALSE, is_funder BOOLEAN NOT NULL DEFAULT FALSE,
     name TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'personne', sectors TEXT[] NOT NULL DEFAULT '{}',
     photo_key TEXT NOT NULL, about TEXT NOT NULL, phone TEXT NOT NULL,
     country_code TEXT NOT NULL, city TEXT NOT NULL,
     min_usd NUMERIC(14,2), max_usd NUMERIC(14,2),
     search_norm TEXT NOT NULL DEFAULT '',
     status TEXT NOT NULL DEFAULT 'actif' CHECK (status IN ('actif', 'suspendu')), admin_note TEXT,
     created_at TIMESTAMPTZ NOT NULL DEFAULT now())`,
  `CREATE TABLE IF NOT EXISTS projets (
     id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
     owner_id UUID NOT NULL REFERENCES creators(id) ON DELETE CASCADE,
     title TEXT NOT NULL, about TEXT NOT NULL, sector TEXT NOT NULL DEFAULT 'autre',
     photos TEXT[] NOT NULL DEFAULT '{}', videos JSONB NOT NULL DEFAULT '[]'::jsonb,
     pdf_key TEXT, pdf_name TEXT,
     amount NUMERIC(14,2), currency TEXT NOT NULL DEFAULT 'USD',
     country_code TEXT NOT NULL, city TEXT NOT NULL, search_norm TEXT NOT NULL,
     view_count INTEGER NOT NULL DEFAULT 0,
     status TEXT NOT NULL DEFAULT 'actif' CHECK (status IN ('actif', 'retire', 'supprime')),
     fund_status TEXT CHECK (fund_status IN ('en_attente', 'ouverte', 'refusee', 'fermee')),
     fund_goal NUMERIC(14,2), fund_currency TEXT, fund_operator TEXT, fund_number TEXT, fund_holder TEXT, fund_note TEXT, fund_at TIMESTAMPTZ,
     created_at TIMESTAMPTZ NOT NULL DEFAULT now())`,
  'CREATE INDEX IF NOT EXISTS projets_list ON projets (status, created_at DESC)',
  'CREATE INDEX IF NOT EXISTS projets_owner ON projets (owner_id)',
  `CREATE TABLE IF NOT EXISTS projet_dons (
     id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
     projet_id UUID NOT NULL REFERENCES projets(id) ON DELETE CASCADE,
     donor_id UUID REFERENCES creators(id) ON DELETE SET NULL,
     amount NUMERIC(14,2) NOT NULL, currency TEXT NOT NULL, amount_usd NUMERIC(12,2) NOT NULL,
     method TEXT NOT NULL CHECK (method IN ('direct', 'portefeuille')), reference TEXT, anonymous BOOLEAN NOT NULL DEFAULT FALSE,
     status TEXT NOT NULL DEFAULT 'declare' CHECK (status IN ('declare', 'recu', 'non_recu')),
     created_at TIMESTAMPTZ NOT NULL DEFAULT now(), answered_at TIMESTAMPTZ)`,
  'CREATE INDEX IF NOT EXISTS projet_dons_projet ON projet_dons (projet_id, status, created_at DESC)',
  `CREATE TABLE IF NOT EXISTS projet_signalements (
     projet_id UUID NOT NULL REFERENCES projets(id) ON DELETE CASCADE,
     creator_id UUID NOT NULL REFERENCES creators(id) ON DELETE CASCADE,
     reason TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now(), PRIMARY KEY (projet_id, creator_id))`,
];

// Photos et vidéos d'un article ou d'un projet : 5 photos et 3 vidéos au plus, toutes envoyées par la personne elle-même.
function readMedia(b, creatorId, bad) {
  const own = (k) => typeof k === 'string' && k.startsWith(`${creatorId}/`) && !k.includes('..') && k.length < 300;
  const photos = Array.isArray(b.photos) ? b.photos : [], videos = Array.isArray(b.videos) ? b.videos : [];
  if (photos.length > MAX_PHOTOS) throw bad(400, `${MAX_PHOTOS} photos au maximum.`);
  if (videos.length > MAX_VIDEOS) throw bad(400, `${MAX_VIDEOS} vidéos au maximum.`);
  if (!photos.length && !videos.length) throw bad(400, 'Ajoute au moins une photo ou une vidéo.');
  if (!photos.every(own) || !videos.every((v) => v && own(v.key) && (!v.poster || own(v.poster)))) throw bad(403, 'Fichier non autorisé.');
  return { photos, videos: videos.map((v) => ({ key: v.key, poster: v.poster || null })) };
}
async function mediaOut(r, url) {
  const photos = (await Promise.all((r.photos || []).map(url))).filter(Boolean);
  const videos = (await Promise.all((r.videos || []).map(async (v) => ({ url: await url(v.key), poster: await url(v.poster) })))).filter((v) => v.url);
  return { photos, videos, cover: photos[0] || (videos[0] && videos[0].poster) || null };
}
// Vues : une par personne et par jour (mémoire du serveur), jamais celles du propriétaire.
function viewCounter(db, table) {
  let day = '', seen = new Set();
  return (id, viewer, owner) => {
    if (viewer === owner) return;
    const d = new Date().toISOString().slice(0, 10); if (d !== day || seen.size > 200000) { day = d; seen = new Set(); }
    if (seen.has(id + viewer)) return; seen.add(id + viewer);
    db.query(`UPDATE ${table} SET view_count = view_count + 1 WHERE id = $1`, [id]).catch(() => {});
  };
}

function register({ app, db, pool, requireAuth, requireAdminPermission, createDownloadUrl, isKnownCountry, isBlockedBetween, notify, notifyAdmins, rateLimit, convertFromUSD, isSupportedCurrency, walletOpen, transfersEnabled, watch, promo }) {
  const clean = (v, n) => String(v || '').trim().replace(/\s+/g, ' ').slice(0, n), text = (v) => String(v || '').trim().replace(/\n{3,}/g, '\n\n').slice(0, 4000);
  const url = (k) => (k ? createDownloadUrl(k).catch(() => null) : null), own = (id, k) => typeof k === 'string' && k.startsWith(`${id}/`) && !k.includes('..') && k.length < 300;
  const toUsd = (a, c) => round2(Number(a) / (c === 'USD' ? 1 : convertFromUSD(1000000, c) / 1000000));
  const bad = (status, error, code) => Object.assign(new Error(error), { pj: { status, error, code } });
  const guard = (h) => async (req, res, next) => { try { await h(req, res, next); } catch (e) { if (e.pj) return res.status(e.pj.status).json(e.pj); throw e; } };
  const perHour = (name, n) => rateLimit(name, n, 60 * 60 * 1000, 'Tu vas trop vite : réessaie dans quelques minutes.', (req) => req.creatorId);
  const profil = (id) => db.query('SELECT * FROM projet_profils WHERE creator_id = $1', [id]);
  const seen = viewCounter(db, 'projets');
  const NOT_BLOCKED = (col) => `NOT EXISTS (SELECT 1 FROM blocks b WHERE (b.blocker_id = ${col} AND b.blocked_id = $1) OR (b.blocker_id = $1 AND b.blocked_id = ${col}))`;
  const identityOk = (id) => db.query("SELECT 1 FROM identity_verifications WHERE creator_id = $1 AND status = 'verifie' UNION SELECT 1 FROM zando_partners WHERE creator_id = $1 AND status = 'verifie' LIMIT 1", [id]);

  async function profilOut(p, mine) {
    return { id: p.creator_id, owner: p.is_owner, funder: p.is_funder, name: p.name, kind: p.kind, sectors: p.sectors, photoUrl: await url(p.photo_key), about: p.about,
      countryCode: p.country_code, city: p.city, minUsd: p.min_usd === null ? null : Number(p.min_usd), maxUsd: p.max_usd === null ? null : Number(p.max_usd), verified: Boolean(p.verified),
      ...(mine ? { phone: p.phone, photoKey: p.photo_key, status: p.status, adminNote: p.admin_note } : {}) };
  }
  const VERIFIED = (col) => `(EXISTS (SELECT 1 FROM identity_verifications v WHERE v.creator_id = ${col} AND v.status = 'verifie') OR EXISTS (SELECT 1 FROM zando_partners z WHERE z.creator_id = ${col} AND z.status = 'verifie')) AS verified`;

  app.get('/api/projets/me', requireAuth, async (req, res) => {
    const p = await db.query(`SELECT p.*, ${VERIFIED('p.creator_id')} FROM projet_profils p WHERE p.creator_id = $1`, [req.creatorId]);
    const u = await db.query('SELECT name, country_code, city, gift_currency, photo_url FROM creators WHERE id = $1', [req.creatorId]);
    const w = await db.query("SELECT COUNT(*)::int AS n FROM projet_dons d JOIN projets p ON p.id = d.projet_id WHERE p.owner_id = $1 AND d.status = 'declare'", [req.creatorId]);
    res.json({ profil: p ? await profilOut(p, true) : null, name: u.name, city: u.city, countryCode: u.country_code, currency: u.gift_currency || 'USD',
      accountPhoto: u.photo_url && own(req.creatorId, u.photo_url) ? { key: u.photo_url, url: await url(u.photo_url) } : null, waiting: w.n, walletPay: transfersEnabled, sectors: SECTORS, kinds: KINDS, maxWords: MAX_WORDS });
  });

  app.put('/api/projets/profil', requireAuth, perHour('pjprofil', 30), guard(async (req, res) => {
    const b = req.body || {}, cur = await profil(req.creatorId);
    if (cur && cur.status === 'suspendu') throw bad(403, "Ton établissement est suspendu. Écris à l'équipe Eaji.");
    const isOwner = b.owner === true, isFunder = b.funder === true;
    if (!isOwner && !isFunder) throw bad(400, 'Choisis : porteur de projet, bailleur, ou les deux.');
    const name = clean(b.name, 80), about = text(b.about), city = clean(b.city, 80), cc = String(b.countryCode || '').toUpperCase(), phone = clean(b.phone, 30);
    if (!own(req.creatorId, b.photoKey)) throw bad(400, 'La photo de profil est obligatoire.');
    if (name.length < 3) throw bad(400, "Écris le nom de ton établissement, ou ton nom complet.");
    if (words(about) < 5) throw bad(400, 'Présente-toi et présente ton établissement.');
    if (words(about) > MAX_WORDS) throw bad(400, `${MAX_WORDS} mots au maximum.`);
    if (!isKnownCountry(cc)) throw bad(400, 'Choisis ton pays.');
    if (city.length < 2) throw bad(400, 'Indique ta ville.');
    if (phone.replace(/\D/g, '').length < 8) throw bad(400, 'Numéro de téléphone invalide.');
    const sectors = (Array.isArray(b.sectors) ? b.sectors : []).filter((s) => SECTORS.includes(s)).slice(0, SECTORS.length), kind = KINDS.includes(b.kind) ? b.kind : 'personne';
    const lim = (v) => { const n = round2(v); return n > 0 && n < 1e11 ? n : null; }, min = isFunder ? lim(b.minUsd) : null, max = isFunder ? lim(b.maxUsd) : null;
    if (min && max && min > max) throw bad(400, 'Le montant minimum dépasse le maximum.');
    const v = [req.creatorId, isOwner, isFunder, name, kind, sectors, b.photoKey, about, phone, cc, city, min, max, norm([name, city, cc, sectors.join(' '), about].join(' '))];
    await db.query(`INSERT INTO projet_profils (creator_id, is_owner, is_funder, name, kind, sectors, photo_key, about, phone, country_code, city, min_usd, max_usd, search_norm)
      VALUES (${v.map((_, i) => '$' + (i + 1)).join(', ')}) ON CONFLICT (creator_id) DO UPDATE SET is_owner = $2, is_funder = $3, name = $4, kind = $5, sectors = $6, photo_key = $7, about = $8, phone = $9, country_code = $10, city = $11, min_usd = $12, max_usd = $13, search_norm = $14`, v);
    if (!cur) notifyAdmins({ title: '🤝 Entrepreneurs : nouvelle inscription', body: `${name} (${[isOwner && 'porteur de projet', isFunder && 'bailleur'].filter(Boolean).join(' et ')}, ${city}).`, link: 'admin:v-projets', kind: 'identite' });
    if (watch) watch.flag({ creatorId: req.creatorId, source: 'projet', refId: req.creatorId, origin: 'texte', text: `${name} ${about}` }).catch(() => {});
    res.json({ profil: await profilOut(await profil(req.creatorId), true) });
  }));

  // ---------- Projets ----------
  const SQL = `SELECT p.*, f.name AS owner_name, f.photo_key AS owner_photo, f.about AS owner_about, ${VERIFIED('p.owner_id')},
      (SELECT COALESCE(SUM(amount_usd), 0)::float FROM projet_dons d WHERE d.projet_id = p.id AND d.status = 'recu') AS got_usd,
      (SELECT COUNT(*)::int FROM projet_dons d WHERE d.projet_id = p.id AND d.status = 'recu') AS got_n
    FROM projets p JOIN projet_profils f ON f.creator_id = p.owner_id AND f.status = 'actif' JOIN creators cr ON cr.id = p.owner_id AND cr.account_status = 'actif'`;
  // $2 : la personne est bailleur ; $3 : projets sponsorisés. Les autres voient leurs projets, les projets sponsorisés et les cagnottes ouvertes.
  const VISIBLE = "(p.owner_id = $1 OR $2::boolean OR p.fund_status = 'ouverte' OR p.id = ANY($3::uuid[]))";
  const countryOf = async (id) => (await db.query('SELECT country_code FROM creators WHERE id = $1', [id])).country_code;
  const isFunder = async (id) => { const p = await profil(id); return Boolean(p && p.is_funder && p.status === 'actif'); };
  async function projetOut(r, viewer, full, funder) {
    const mine = r.owner_id === viewer, open = r.fund_status === 'ouverte', m = await mediaOut(r, url);
    const goal = r.fund_goal ? toUsd(r.fund_goal, r.fund_currency) : 0;
    return { id: r.id, title: r.title, sector: r.sector, city: r.city, countryCode: r.country_code, amount: r.amount === null ? null : Number(r.amount), currency: r.currency, views: r.view_count, promo: r.promo || null, promoKind: r.promoKind || null, mine, cover: m.cover, hasVideo: m.videos.length > 0, createdAt: r.created_at,
      fund: open || (mine && r.fund_status) ? { status: r.fund_status, goal: Number(r.fund_goal), currency: r.fund_currency, percent: goal ? Math.min(100, Math.round((r.got_usd / goal) * 100)) : 0, gotUsd: round2(r.got_usd), people: r.got_n, note: mine ? r.fund_note : null } : null,
      ...(full ? { about: r.about, photos: m.photos, videos: m.videos, status: r.status, hasPdf: Boolean(r.pdf_key), pdfName: r.pdf_name, pdfUrl: r.pdf_key && (mine || funder) ? await url(r.pdf_key) : null,
        owner: { id: r.owner_id, name: r.owner_name, photoUrl: await url(r.owner_photo), verified: Boolean(r.verified), about: r.owner_about },
        ...(mine ? { keys: { photos: r.photos, videos: r.videos, pdf: r.pdf_key } } : {}) } : {}) };
  }
  app.get('/api/projets', requireAuth, rateLimit('pjlist', 240, 60 * 1000), async (req, res) => {
    const funder = await isFunder(req.creatorId), country = await countryOf(req.creatorId), params = [req.creatorId, funder, await promo.targets(['projet', 'cagnotte'], country)]; let where = '';
    for (const w of norm(req.query.q).split(' ').filter(Boolean).slice(0, 6)) { params.push('%' + w + '%'); where += ` AND (p.search_norm LIKE $${params.length} OR f.search_norm LIKE $${params.length})`; }
    const cc = String(req.query.country || '').toUpperCase(); if (/^[A-Z]{2}$/.test(cc)) { params.push(cc); where += ` AND p.country_code = $${params.length}`; }
    if (SECTORS.includes(req.query.sector)) { params.push(req.query.sector); where += ` AND p.sector = $${params.length}`; }
    if (req.query.mine === '1') where += ' AND p.owner_id = $1';
    if (req.query.funds === '1') where += " AND p.fund_status = 'ouverte'";
    const page = Math.min(50, Math.max(0, parseInt(req.query.page, 10) || 0));
    const base = `${SQL} WHERE p.status = 'actif' AND ${VISIBLE} AND ${NOT_BLOCKED('p.owner_id')} ${where}`;
    // Projets et cagnottes sponsorisés : trois au plus en tête de chaque page, seulement s'ils correspondent à la recherche.
    const picked = req.query.mine === '1' ? [] : await promo.pick({ viewer: req.creatorId, country, kinds: ['projet', 'cagnotte'], n: 24 }), tops = [];
    if (picked.length) {
      const by = new Map((await db.all(`${base} AND p.id = ANY($${params.length + 1}::uuid[])`, [...params, picked.map((c) => c.target_id)])).map((r) => [r.id, r]));
      for (const c of picked) { if (tops.length < 3 && by.has(c.target_id)) { tops.push({ ...by.get(c.target_id), promo: c.id, promoKind: c.kind }); by.delete(c.target_id); } }
    }
    const top = new Set(tops.map((r) => r.id)), rows = await db.all(`${base} ORDER BY p.created_at DESC LIMIT 31 OFFSET ${page * 30}`, params);
    res.json({ projets: await Promise.all([...tops, ...rows.slice(0, 30).filter((r) => !top.has(r.id))].map((r) => projetOut(r, req.creatorId))), more: rows.length > 30, funder });
  });

  async function readProjet(req) {
    const b = req.body || {}, p = await profil(req.creatorId);
    if (!p || !p.is_owner || p.status !== 'actif') throw bad(403, "Inscris-toi d'abord comme porteur de projet.", 'porteur_requis');
    const title = clean(b.title, 100), about = text(b.about), sector = SECTORS.includes(b.sector) ? b.sector : 'autre';
    if (title.length < 3) throw bad(400, 'Écris le nom du projet.');
    if (words(about) < 5) throw bad(400, 'Explique ton projet.');
    if (words(about) > MAX_WORDS) throw bad(400, `${MAX_WORDS} mots au maximum.`);
    // Première case du formulaire : la personne et son établissement (gardée dans son profil).
    if (typeof b.ownerAbout === 'string') {
      const oa = text(b.ownerAbout);
      if (words(oa) < 5) throw bad(400, 'Présente-toi et présente ton établissement.');
      if (words(oa) > MAX_WORDS) throw bad(400, `${MAX_WORDS} mots au maximum.`);
      if (oa !== p.about) await db.query('UPDATE projet_profils SET about = $2, search_norm = $3 WHERE creator_id = $1', [req.creatorId, oa, norm([p.name, p.city, p.country_code, p.sectors.join(' '), oa].join(' '))]);
    }
    const m = readMedia(b, req.creatorId, bad);
    let pdf = null; if (b.pdfKey) { if (!own(req.creatorId, b.pdfKey)) throw bad(403, 'Fichier non autorisé.'); pdf = b.pdfKey; }
    const amount = b.amount ? round2(b.amount) : null, currency = isSupportedCurrency(String(b.currency || '').toUpperCase()) ? String(b.currency).toUpperCase() : 'USD';
    if (b.amount && !(amount > 0 && amount < 1e13)) throw bad(400, 'Montant invalide.');
    const cc = isKnownCountry(String(b.countryCode || '').toUpperCase()) ? String(b.countryCode).toUpperCase() : p.country_code, city = clean(b.city, 80) || p.city;
    return [title, about, sector, m.photos, JSON.stringify(m.videos), pdf, pdf ? clean(b.pdfName, 120) || 'projet.pdf' : null, amount, currency, cc, city, norm([title, about, sector, city, cc].join(' '))];
  }
  app.post('/api/projets', requireAuth, perHour('pjnew', 20), guard(async (req, res) => {
    const v = await readProjet(req), n = await db.query("SELECT COUNT(*)::int AS n FROM projets WHERE owner_id = $1 AND status = 'actif'", [req.creatorId]);
    if (n.n >= MAX_PROJECTS) throw bad(400, `${MAX_PROJECTS} projets au maximum.`);
    const r = await db.query('INSERT INTO projets (owner_id, title, about, sector, photos, videos, pdf_key, pdf_name, amount, currency, country_code, city, search_norm) VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9, $10, $11, $12, $13) RETURNING id', [req.creatorId, ...v]);
    if (watch) watch.flag({ creatorId: req.creatorId, source: 'projet', refId: r.id, origin: 'texte', text: `${v[0]} ${v[1]}` }).catch(() => {});
    res.status(201).json({ id: r.id });
  }));
  app.patch('/api/projets/:id', requireAuth, perHour('pjedit', 60), guard(async (req, res) => {
    if (!UUID_RE.test(req.params.id)) throw bad(404, 'Projet introuvable.');
    const r = await db.query("UPDATE projets SET title = $3, about = $4, sector = $5, photos = $6, videos = $7::jsonb, pdf_key = $8, pdf_name = $9, amount = $10, currency = $11, country_code = $12, city = $13, search_norm = $14 WHERE id = $1 AND owner_id = $2 AND status = 'actif' RETURNING id", [req.params.id, req.creatorId, ...await readProjet(req)]);
    if (!r) throw bad(404, 'Projet introuvable.');
    res.json({ saved: true });
  }));
  app.delete('/api/projets/:id', requireAuth, guard(async (req, res) => {
    const r = UUID_RE.test(req.params.id) && await db.query("UPDATE projets SET status = 'supprime', fund_status = CASE WHEN fund_status IS NULL THEN NULL ELSE 'fermee' END WHERE id = $1 AND owner_id = $2 AND status = 'actif' RETURNING id", [req.params.id, req.creatorId]);
    if (!r) throw bad(404, 'Projet introuvable.');
    res.json({ deleted: true });
  }));

  // ---------- Bailleurs et établissements ----------
  app.get('/api/projets/bailleurs', requireAuth, rateLimit('pjlist', 240, 60 * 1000), guard(async (req, res) => {
    const me = await profil(req.creatorId);
    if (!me || !me.is_owner || me.status !== 'actif') throw bad(403, 'Les profils des bailleurs sont réservés aux porteurs de projet.', 'porteur_requis');
    const params = [req.creatorId]; let where = '';
    for (const w of norm(req.query.q).split(' ').filter(Boolean).slice(0, 6)) { params.push('%' + w + '%'); where += ` AND p.search_norm LIKE $${params.length}`; }
    const cc = String(req.query.country || '').toUpperCase(); if (/^[A-Z]{2}$/.test(cc)) { params.push(cc); where += ` AND p.country_code = $${params.length}`; }
    if (SECTORS.includes(req.query.sector)) { params.push(req.query.sector); where += ` AND $${params.length} = ANY(p.sectors)`; }
    const rows = await db.all(`SELECT p.*, ${VERIFIED('p.creator_id')} FROM projet_profils p JOIN creators cr ON cr.id = p.creator_id AND cr.account_status = 'actif'
      WHERE p.is_funder AND p.status = 'actif' AND p.creator_id <> $1 AND ${NOT_BLOCKED('p.creator_id')} ${where} ORDER BY verified DESC, p.created_at DESC LIMIT 60`, params);
    res.json({ bailleurs: await Promise.all(rows.map((r) => profilOut(r))) });
  }));
  app.get('/api/projets/etablissement/:id', requireAuth, guard(async (req, res) => {
    if (!UUID_RE.test(req.params.id) || await isBlockedBetween(req.creatorId, req.params.id)) throw bad(404, 'Établissement introuvable.');
    const p = await db.query(`SELECT p.*, ${VERIFIED('p.creator_id')} FROM projet_profils p JOIN creators cr ON cr.id = p.creator_id AND cr.account_status = 'actif' WHERE p.creator_id = $1 AND p.status = 'actif'`, [req.params.id]);
    if (!p) throw bad(404, 'Établissement introuvable.');
    const rows = await db.all(`${SQL} WHERE p.status = 'actif' AND ${VISIBLE} AND p.owner_id = $4 ORDER BY p.created_at DESC`, [req.creatorId, await isFunder(req.creatorId), await promo.targets(['projet', 'cagnotte'], await countryOf(req.creatorId)), req.params.id]);
    res.json({ profil: await profilOut(p), projets: await Promise.all(rows.map((r) => projetOut(r, req.creatorId))) });
  }));

  // ---------- Cagnotte ----------
  const mineP = (req) => UUID_RE.test(req.params.id) && db.query("SELECT * FROM projets WHERE id = $1 AND owner_id = $2 AND status = 'actif'", [req.params.id, req.creatorId]);
  app.post('/api/projets/:id/cagnotte', requireAuth, perHour('pjfund', 10), guard(async (req, res) => {
    const p = await mineP(req), b = req.body || {}; if (!p) throw bad(404, 'Projet introuvable.');
    if (['en_attente', 'ouverte'].includes(p.fund_status)) throw bad(409, 'Une demande de cagnotte existe déjà pour ce projet.');
    if (!await identityOk(req.creatorId)) throw bad(403, "Pour protéger les donateurs, fais d'abord vérifier ton identité.", 'identite_requise');
    const goal = round2(b.goal), currency = String(b.currency || '').toUpperCase(), op = clean(b.operator, 40), num = clean(b.number, 30), holder = clean(b.holder, 80);
    if (!isSupportedCurrency(currency) || !(goal > 0 && goal < 1e13)) throw bad(400, 'Écris le montant à atteindre.');
    if (op.length < 2 || num.replace(/\D/g, '').length < 8 || holder.length < 4) throw bad(400, 'Écris le réseau, le numéro mobile money et le nom du titulaire.');
    await db.query("UPDATE projets SET fund_status = 'en_attente', fund_goal = $2, fund_currency = $3, fund_operator = $4, fund_number = $5, fund_holder = $6, fund_note = NULL, fund_at = now() WHERE id = $1", [p.id, goal, currency, op, num, holder]);
    notifyAdmins({ title: '💰 Cagnotte à vérifier', body: `« ${p.title} » demande ${goal} ${currency}.`, link: 'admin:v-projets', kind: 'paiement' });
    res.status(201).json({ status: 'en_attente' });
  }));
  app.post('/api/projets/:id/cagnotte/fermer', requireAuth, guard(async (req, res) => {
    const r = UUID_RE.test(req.params.id) && await db.query("UPDATE projets SET fund_status = 'fermee' WHERE id = $1 AND owner_id = $2 AND fund_status IN ('en_attente', 'ouverte') RETURNING id", [req.params.id, req.creatorId]);
    if (!r) throw bad(404, 'Cagnotte introuvable.');
    res.json({ closed: true });
  }));
  app.post('/api/projets/:id/don', requireAuth, perHour('pjdon', 30), guard(async (req, res) => {
    const b = req.body || {}, p = UUID_RE.test(req.params.id) && await db.query("SELECT p.* FROM projets p JOIN creators cr ON cr.id = p.owner_id AND cr.account_status = 'actif' WHERE p.id = $1 AND p.status = 'actif' AND p.fund_status = 'ouverte'", [req.params.id]);
    if (!p) throw bad(404, 'Cette cagnotte est fermée.');
    if (p.owner_id === req.creatorId) throw bad(400, 'Cette cagnotte est à toi.');
    if (await isBlockedBetween(req.creatorId, p.owner_id)) throw bad(403, 'Tu ne peux pas contribuer à ce projet.');
    const currency = String(b.currency || '').toUpperCase(), amount = round2(b.amount);
    if (!isSupportedCurrency(currency) || !(amount > 0) || !(toUsd(amount, currency) >= 0.1 && toUsd(amount, currency) <= 100000)) throw bad(400, 'Montant invalide.');
    const usd = toUsd(amount, currency), who = await db.query('SELECT name FROM creators WHERE id = $1', [req.creatorId]), name = b.anonymous === true ? 'Une personne' : who.name;
    if (b.method === 'portefeuille') {
      if (!transfersEnabled) throw bad(503, "Le paiement avec le portefeuille n'est pas encore ouvert : envoie sur le numéro du porteur.");
      if (!(await walletOpen(req))) return res.status(423).json({ code: 'pin_requis', what: 'portefeuille', error: 'Ton portefeuille est protégé : entre ton code secret.' });
      const c = await pool.connect();
      try {
        await c.query('BEGIN'); await c.query('SELECT pg_advisory_xact_lock(hashtext($1))', [String(req.creatorId)]);
        const bal = Number((await c.query('SELECT COALESCE(SUM(amount_usd), 0) AS b FROM wallet_entries WHERE creator_id = $1', [req.creatorId])).rows[0].b);
        if (bal + 0.001 < usd) throw bad(400, `Solde insuffisant (disponible : ${round2(bal)} $).`, 'solde');
        const note = `Cagnotte « ${p.title.slice(0, 60)} »`;
        await c.query("INSERT INTO wallet_entries (creator_id, amount_usd, kind, counterpart_id, note) VALUES ($1, $2, 'envoi', $3, $4), ($3, $5, 'reception', $1, $4)", [req.creatorId, -usd, p.owner_id, note, usd]);
        await c.query("INSERT INTO projet_dons (projet_id, donor_id, amount, currency, amount_usd, method, anonymous, status, answered_at) VALUES ($1, $2, $3, $4, $5, 'portefeuille', $6, 'recu', now())", [p.id, req.creatorId, amount, currency, usd, b.anonymous === true]);
        await c.query('COMMIT');
      } catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; } finally { c.release(); }
      await notify(p.owner_id, 'projet', `💰 ${name} a mis ${amount} ${currency} dans ta cagnotte « ${p.title} ». L'argent est dans ton portefeuille.`, 'projet:' + p.id);
      return res.status(201).json({ status: 'recu' });
    }
    const ref = clean(b.reference, 60); if (ref.length < 3) throw bad(400, 'Écris la référence du transfert (dans le SMS de ton opérateur).');
    await db.query("INSERT INTO projet_dons (projet_id, donor_id, amount, currency, amount_usd, method, reference, anonymous) VALUES ($1, $2, $3, $4, $5, 'direct', $6, $7)", [p.id, req.creatorId, amount, currency, usd, ref, b.anonymous === true]);
    await notify(p.owner_id, 'projet', `💰 ${name} dit avoir envoyé ${amount} ${currency} pour « ${p.title} ». Vérifie ton mobile money, puis confirme.`, 'projet:' + p.id);
    res.status(201).json({ status: 'declare' });
  }));
  app.post('/api/projets/dons/:id/:answer', requireAuth, guard(async (req, res) => {
    const st = { recu: 'recu', 'non-recu': 'non_recu' }[req.params.answer]; if (!st || !UUID_RE.test(req.params.id)) throw bad(404, 'Action inconnue.');
    const d = await db.query("UPDATE projet_dons d SET status = $3, answered_at = now() FROM projets p WHERE d.id = $1 AND p.id = d.projet_id AND p.owner_id = $2 AND d.status = 'declare' RETURNING d.donor_id, d.amount, d.currency, p.title, p.id AS pid", [req.params.id, req.creatorId, st]);
    if (!d) throw bad(404, 'Contribution introuvable ou déjà traitée.');
    if (d.donor_id) await notify(d.donor_id, 'projet', st === 'recu' ? `🙏 Ta contribution de ${Number(d.amount)} ${d.currency} pour « ${d.title} » est bien reçue. Merci !` : `⚠️ Le porteur de « ${d.title} » n'a pas reçu ta contribution de ${Number(d.amount)} ${d.currency}. Vérifie la référence avec lui.`, 'projet:' + d.pid);
    res.json({ status: st });
  }));
  app.post('/api/projets/:id/report', requireAuth, perHour('pjsignal', 20), guard(async (req, res) => {
    const p = UUID_RE.test(req.params.id) && await db.query('SELECT id, title FROM projets WHERE id = $1', [req.params.id]); if (!p) throw bad(404, 'Projet introuvable.');
    const r = await db.query('INSERT INTO projet_signalements (projet_id, creator_id, reason) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING RETURNING projet_id', [p.id, req.creatorId, clean(req.body && req.body.reason, 300) || 'Sans détail']);
    if (r) notifyAdmins({ title: '🚩 Projet signalé', body: p.title, link: 'admin:v-projets', kind: 'signalement' });
    res.json({ reported: true });
  }));
  app.get('/api/projets/:id', requireAuth, guard(async (req, res) => {
    if (!UUID_RE.test(req.params.id)) throw bad(404, 'Projet introuvable.');
    const funder = await isFunder(req.creatorId);
    const r = await db.query(`${SQL} WHERE p.id = $4 AND p.status = 'actif' AND ${VISIBLE} AND ${NOT_BLOCKED('p.owner_id')}`, [req.creatorId, funder, await promo.targets(['projet', 'cagnotte'], await countryOf(req.creatorId)), req.params.id]);
    if (!r) throw bad(404, 'Projet introuvable.');
    seen(r.id, req.creatorId, r.owner_id);
    const o = await projetOut(r, req.creatorId, true, funder);
    if (r.fund_status === 'ouverte') o.fund.pay = { operator: r.fund_operator, number: r.fund_number, holder: r.fund_holder, wallet: transfersEnabled };
    if (o.fund) {
      const d = await db.all(`SELECT d.id, d.amount, d.currency, d.status, d.reference, d.anonymous, d.donor_id, d.created_at, c.name FROM projet_dons d LEFT JOIN creators c ON c.id = d.donor_id
        WHERE d.projet_id = $1 AND (d.status = 'recu' OR (d.status = 'declare' AND ($2::uuid = $3::uuid OR d.donor_id = $2::uuid))) ORDER BY (d.status = 'declare') DESC, d.created_at DESC LIMIT 50`, [r.id, req.creatorId, r.owner_id]);
      o.fund.list = d.map((x) => ({ id: x.id, amount: Number(x.amount), currency: x.currency, status: x.status, at: x.created_at, name: x.anonymous ? null : x.name, ...(o.mine ? { reference: x.reference } : {}) }));
    }
    res.json({ projet: o });
  }));

  // ---------- Administration ----------
  const can = requireAdminPermission(['gerer_comptes_utilisateurs', 'verifier_identites']);
  app.get('/api/admin/projets', can, async (req, res) => {
    const funds = await db.all(`${SQL} WHERE p.status = 'actif' AND p.fund_status IN ('en_attente', 'ouverte') ORDER BY (p.fund_status = 'en_attente') DESC, p.fund_at LIMIT 100`);
    const reports = await db.all(`SELECT p.id, p.title, f.name AS owner, array_agg(s.reason) AS reasons FROM projet_signalements s JOIN projets p ON p.id = s.projet_id JOIN projet_profils f ON f.creator_id = p.owner_id WHERE p.status = 'actif' GROUP BY p.id, f.name ORDER BY MAX(s.created_at) DESC LIMIT 100`);
    const profils = await db.all(`SELECT p.*, ${VERIFIED('p.creator_id')}, cr.email, (SELECT COUNT(*)::int FROM projets x WHERE x.owner_id = p.creator_id AND x.status = 'actif') AS projects FROM projet_profils p JOIN creators cr ON cr.id = p.creator_id ORDER BY p.created_at DESC LIMIT 200`);
    res.json({ funds: await Promise.all(funds.map(async (r) => ({ id: r.id, title: r.title, about: r.about, owner: r.owner_name, verified: Boolean(r.verified), status: r.fund_status, goal: Number(r.fund_goal), currency: r.fund_currency, operator: r.fund_operator, number: r.fund_number, holder: r.fund_holder, gotUsd: r.got_usd, people: r.got_n, cover: (await mediaOut(r, url)).cover, pdfUrl: await url(r.pdf_key) }))),
      reports, profils: await Promise.all(profils.map(async (p) => ({ id: p.creator_id, name: p.name, owner: p.is_owner, funder: p.is_funder, city: p.city, countryCode: p.country_code, phone: p.phone, email: p.email, about: p.about, status: p.status, verified: Boolean(p.verified), projects: p.projects, photoUrl: await url(p.photo_key) }))) });
  });
  app.post('/api/admin/projets/:id/cagnotte/:decision', can, guard(async (req, res) => {
    const d = { approve: ['ouverte', "'en_attente'"], reject: ['refusee', "'en_attente'"], close: ['fermee', "'ouverte'"] }[req.params.decision]; if (!d || !UUID_RE.test(req.params.id)) throw bad(400, 'Action inconnue.');
    const note = clean(req.body && req.body.note, 300) || null;
    const p = await db.query(`UPDATE projets SET fund_status = $2, fund_note = $3 WHERE id = $1 AND fund_status = ${d[1]} RETURNING owner_id, title`, [req.params.id, d[0], note]);
    if (!p) throw bad(404, 'Cagnotte introuvable ou déjà traitée.');
    await notify(p.owner_id, 'projet', d[0] === 'ouverte' ? `✅ La cagnotte de « ${p.title} » est ouverte : tout le monde peut contribuer.` : d[0] === 'refusee' ? `❌ La cagnotte de « ${p.title} » est refusée : ${note || 'dossier incomplet.'}` : `⛔ La cagnotte de « ${p.title} » a été fermée par l'équipe Eaji${note ? ' : ' + note : '.'}`, 'projet:' + req.params.id);
    res.json({ status: d[0] });
  }));
  app.post('/api/admin/projets/:id/:decision', can, guard(async (req, res) => {
    if (!UUID_RE.test(req.params.id)) throw bad(404, 'Projet introuvable.');
    const note = clean(req.body && req.body.note, 300) || null;
    if (req.params.decision === 'keep') { await db.query('DELETE FROM projet_signalements WHERE projet_id = $1', [req.params.id]); return res.json({ kept: true }); }
    if (req.params.decision === 'remove') {
      const p = await db.query("UPDATE projets SET status = 'retire', fund_status = CASE WHEN fund_status IS NULL THEN NULL ELSE 'fermee' END WHERE id = $1 AND status = 'actif' RETURNING owner_id, title", [req.params.id]); if (!p) throw bad(404, 'Projet introuvable.');
      await notify(p.owner_id, 'projet', `⛔ Ton projet « ${p.title} » a été retiré par l'équipe Eaji${note ? ' : ' + note : '.'}`, 'projet:moi'); return res.json({ removed: true });
    }
    if (['suspend', 'restore'].includes(req.params.decision)) {
      const on = req.params.decision === 'restore', p = await db.query('UPDATE projet_profils SET status = $2, admin_note = $3 WHERE creator_id = $1 AND status = $4 RETURNING creator_id', [req.params.id, on ? 'actif' : 'suspendu', note, on ? 'suspendu' : 'actif']); if (!p) throw bad(404, 'Établissement introuvable.');
      await notify(p.creator_id, 'projet', on ? '✅ Ton établissement est rétabli.' : `⛔ Ton établissement est suspendu${note ? ' : ' + note : '.'}`, 'projet:moi'); return res.json({ status: on ? 'actif' : 'suspendu' });
    }
    throw bad(400, 'Action inconnue.');
  }));
}
module.exports = { MIGRATIONS, register, espaceOf, ESPACES, readMedia, mediaOut, viewCounter };
