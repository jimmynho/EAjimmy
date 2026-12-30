// Eaji — 🌐 Zando : vendeurs et livreurs.
//  • Un vendeur ou un livreur est accepté par l'administration après contrôle : pièce d'identité, visage, téléphone,
//    2 adresses (à son nom, ou au nom de son responsable avec la pièce de celui-ci). Rien de cela n'est montré aux autres.
//  • Chacun cherche un article ou un livreur par mot, ville, quartier ou pays ; les plus proches d'abord.
//  • Commande : le vendeur accepte, le livreur accepte, la remise se fait avec un code à 4 chiffres donné par l'acheteur.
//  • Paiement : en face à face, ou avec le portefeuille Eaji. Avec le portefeuille, l'argent est gardé par Eaji jusqu'à la
//    remise, puis versé au vendeur et au livreur ; il est rendu si la commande est annulée. Ce paiement suit le même
//    réglage que les transferts (TRANSFERS_ENABLED) : éteint tant que l'autorisation n'est pas obtenue.
const crypto = require('crypto');
const { readMedia, mediaOut, viewCounter } = require('./projets-routes');

const ID_TYPES = { carte_identite: "Carte d'identité nationale", carte_electeur: "Carte d'électeur", passeport: 'Passeport', permis: 'Permis de conduire' };
const CATEGORIES = ['alimentation', 'mode', 'telephones', 'electronique', 'maison', 'beaute', 'agriculture', 'vehicules', 'construction', 'livres', 'enfants', 'artisanat', 'autre'];
const VEHICLES = ['pied', 'velo', 'moto', 'voiture', 'camion', 'bateau', 'avion'];
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const norm = (v) => String(v || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const round2 = (n) => Math.round(Number(n) * 100) / 100;

const MIGRATIONS = [
  `CREATE TABLE IF NOT EXISTS zando_partners (
     creator_id UUID PRIMARY KEY REFERENCES creators(id) ON DELETE CASCADE,
     is_seller BOOLEAN NOT NULL DEFAULT FALSE,
     is_courier BOOLEAN NOT NULL DEFAULT FALSE,
     business_name TEXT,
     full_name TEXT NOT NULL, birth_date DATE NOT NULL, phone TEXT NOT NULL,
     id_type TEXT NOT NULL, id_number TEXT NOT NULL,
     id_front_key TEXT NOT NULL, id_back_key TEXT, selfie_key TEXT NOT NULL,
     address1 TEXT NOT NULL, address2 TEXT NOT NULL,
     address_owner TEXT NOT NULL DEFAULT 'moi' CHECK (address_owner IN ('moi', 'responsable')),
     guardian_name TEXT, guardian_phone TEXT, guardian_id_key TEXT,
     country_code TEXT NOT NULL, city TEXT NOT NULL, area TEXT, search_norm TEXT NOT NULL DEFAULT '', city_norm TEXT NOT NULL DEFAULT '',
     vehicle TEXT, about TEXT, ships_abroad BOOLEAN NOT NULL DEFAULT FALSE,
     available BOOLEAN NOT NULL DEFAULT TRUE,
     status TEXT NOT NULL DEFAULT 'en_attente' CHECK (status IN ('en_attente', 'verifie', 'rejete', 'suspendu')),
     admin_note TEXT, admin_id UUID, reviewed_at TIMESTAMPTZ,
     created_at TIMESTAMPTZ NOT NULL DEFAULT now())`,
  'CREATE INDEX IF NOT EXISTS zando_partners_status ON zando_partners (status, created_at)',
  `CREATE TABLE IF NOT EXISTS zando_items (
     id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
     seller_id UUID NOT NULL REFERENCES creators(id) ON DELETE CASCADE,
     title TEXT NOT NULL, description TEXT, category TEXT NOT NULL DEFAULT 'autre',
     price NUMERIC(14,2) NOT NULL, currency TEXT NOT NULL,
     photos TEXT[] NOT NULL DEFAULT '{}',
     country_code TEXT NOT NULL, city TEXT NOT NULL, area TEXT, search_norm TEXT NOT NULL, city_norm TEXT NOT NULL,
     status TEXT NOT NULL DEFAULT 'actif' CHECK (status IN ('actif', 'epuise', 'retire', 'supprime')),
     created_at TIMESTAMPTZ NOT NULL DEFAULT now())`,
  'CREATE INDEX IF NOT EXISTS zando_items_list ON zando_items (status, country_code, city_norm, created_at DESC)',
  `CREATE TABLE IF NOT EXISTS zando_orders (
     id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
     number TEXT UNIQUE NOT NULL,
     buyer_id UUID REFERENCES creators(id) ON DELETE SET NULL,
     item_id UUID REFERENCES zando_items(id) ON DELETE SET NULL,
     item_title TEXT,
     seller_id UUID REFERENCES creators(id) ON DELETE SET NULL,
     courier_id UUID REFERENCES creators(id) ON DELETE SET NULL,
     quantity INTEGER NOT NULL DEFAULT 1,
     item_total NUMERIC(14,2) NOT NULL DEFAULT 0, courier_fee NUMERIC(14,2) NOT NULL DEFAULT 0, currency TEXT NOT NULL,
     item_usd NUMERIC(12,2) NOT NULL DEFAULT 0, courier_usd NUMERIC(12,2) NOT NULL DEFAULT 0,
     pickup TEXT, dropoff TEXT NOT NULL, note TEXT,
     payment TEXT NOT NULL DEFAULT 'main' CHECK (payment IN ('main', 'portefeuille')),
     held_usd NUMERIC(12,2) NOT NULL DEFAULT 0, paid_at TIMESTAMPTZ,
     seller_ok BOOLEAN, courier_ok BOOLEAN,
     status TEXT NOT NULL DEFAULT 'demande' CHECK (status IN ('demande', 'acceptee', 'en_route', 'livree', 'annulee', 'refusee', 'litige')),
     code TEXT NOT NULL, code_tries INTEGER NOT NULL DEFAULT 0,
     dispute TEXT, admin_note TEXT,
     created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now(), delivered_at TIMESTAMPTZ)`,
  'CREATE INDEX IF NOT EXISTS zando_orders_buyer ON zando_orders (buyer_id, created_at DESC)',
  'CREATE INDEX IF NOT EXISTS zando_orders_seller ON zando_orders (seller_id, created_at DESC)',
  'CREATE INDEX IF NOT EXISTS zando_orders_courier ON zando_orders (courier_id, created_at DESC)',
  `CREATE TABLE IF NOT EXISTS zando_reports (
     item_id UUID NOT NULL REFERENCES zando_items(id) ON DELETE CASCADE,
     creator_id UUID NOT NULL REFERENCES creators(id) ON DELETE CASCADE,
     reason TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
     PRIMARY KEY (item_id, creator_id))`,
  // Chaque article porte son adresse, son contact, jusqu'à 5 photos et 3 vidéos ; il peut être sponsorisé.
  'ALTER TABLE zando_items ADD COLUMN IF NOT EXISTS address TEXT',
  'ALTER TABLE zando_items ADD COLUMN IF NOT EXISTS contact TEXT',
  "ALTER TABLE zando_items ADD COLUMN IF NOT EXISTS videos JSONB NOT NULL DEFAULT '[]'::jsonb",
  'ALTER TABLE zando_items ADD COLUMN IF NOT EXISTS view_count INTEGER NOT NULL DEFAULT 0',
];

function register({ app, db, pool, promo, requireAuth, requireAdminPermission, createDownloadUrl, isKnownCountry, isBlockedBetween, notify, notifyAdmins, rateLimit, convertFromUSD, isSupportedCurrency, walletBalance, walletOpen, transfersEnabled, watch }) {
  const seen = viewCounter(db, 'zando_items');
  const own = (id, key) => key && String(key).startsWith(`${id}/`) && !String(key).includes('..');
  const clean = (v, n) => String(v || '').trim().replace(/\s+/g, ' ').slice(0, n);
  const url = (k) => (k ? createDownloadUrl(k).catch(() => null) : null);
  const me = (id) => db.query('SELECT id, name, country_code, city, gift_currency FROM creators WHERE id = $1', [id]);
  const partner = (id) => db.query('SELECT * FROM zando_partners WHERE creator_id = $1', [id]);
  const toUsd = (amount, currency) => { const one = currency === 'USD' ? 1 : convertFromUSD(1000000, currency) / 1000000; return round2(Number(amount) / one); };
  const toCur = (usd, currency) => { try { return { amount: convertFromUSD(Number(usd), currency), currency }; } catch (e) { return { amount: Number(usd), currency: 'USD' }; } };
  const perHour = (name, n) => rateLimit(name, n, 60 * 60 * 1000, 'Tu vas trop vite : réessaie dans quelques minutes.', (req) => req.creatorId);
  // Une opération d'argent par commande et par compte à la fois. Tout réussit, ou rien ne change.
  async function tx(ids, fn) {
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      for (const id of [...new Set(ids.filter(Boolean).map(String))].sort()) await c.query('SELECT pg_advisory_xact_lock(hashtext($1))', [id]);
      const r = await fn({ one: async (s, p) => (await c.query(s, p)).rows[0], run: (s, p) => c.query(s, p) });
      await c.query('COMMIT'); return r;
    } catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; } finally { c.release(); }
  }
  const bad = (status, error, code) => Object.assign(new Error(error), { zando: { status, error, code } });
  const guard = (h) => async (req, res, next) => { try { await h(req, res, next); } catch (e) { if (e.zando) return res.status(e.zando.status).json(e.zando); throw e; } };

  // ---------- Mon espace : devenir vendeur ou livreur ----------
  app.get('/api/zando/me', requireAuth, async (req, res) => {
    const p = await partner(req.creatorId), u = await me(req.creatorId);
    const open = await db.query("SELECT COUNT(*)::int AS n FROM zando_orders WHERE ((seller_id = $1 AND seller_ok IS NULL) OR (courier_id = $1 AND courier_ok IS NULL)) AND status IN ('demande', 'acceptee')", [req.creatorId]);
    const idv = await db.query("SELECT 1 FROM identity_verifications WHERE creator_id = $1 AND status = 'verifie' LIMIT 1", [req.creatorId]);
    res.json({
      partner: p ? { seller: p.is_seller, courier: p.is_courier, businessName: p.business_name, status: p.status, adminNote: ['rejete', 'suspendu'].includes(p.status) ? p.admin_note : null,
        available: p.available, city: p.city, area: p.area, countryCode: p.country_code, vehicle: p.vehicle, about: p.about, shipsAbroad: p.ships_abroad } : null,
      identityVerified: Boolean(idv), city: u.city, countryCode: u.country_code, currency: u.gift_currency || 'USD', walletPay: transfersEnabled, waiting: open.n,
      categories: CATEGORIES, vehicles: VEHICLES, idTypes: ID_TYPES,
    });
  });

  app.post('/api/zando/partner', requireAuth, perHour('zandopart', 10), async (req, res) => {
    const b = req.body || {}, cur = await partner(req.creatorId);
    if (cur && cur.status === 'en_attente') return res.status(409).json({ error: 'Ta demande est déjà en cours de vérification.' });
    if (cur && cur.status === 'verifie') return res.status(409).json({ error: 'Ton espace Zando est déjà validé.' });
    if (cur && cur.status === 'suspendu') return res.status(403).json({ error: 'Ton espace Zando est suspendu. Écris à l\'équipe Eaji.' });
    const seller = b.seller === true, courier = b.courier === true;
    if (!seller && !courier) return res.status(400).json({ error: 'Choisis : vendeur, livreur, ou les deux.' });
    // Identité déjà vérifiée par Eaji (retraits) : la pièce n'est pas redemandée.
    const v = await db.query("SELECT * FROM identity_verifications WHERE creator_id = $1 AND status = 'verifie' ORDER BY created_at DESC LIMIT 1", [req.creatorId]);
    const d = v ? { fullName: v.full_name, birth: new Date(v.birth_date), idType: v.id_type, idNumber: v.id_number, front: v.id_front_key, back: v.id_back_key, selfie: v.selfie_key }
      : { fullName: clean(b.fullName, 120), birth: new Date(String(b.birthDate || '')), idType: b.idType, idNumber: clean(b.idNumber, 40), front: b.idFrontKey, back: b.idBackKey || null, selfie: b.selfieKey };
    if (d.fullName.split(' ').length < 2) return res.status(400).json({ error: 'Écris ton nom complet (au moins nom et prénom), exactement comme sur ta pièce.' });
    if (!ID_TYPES[d.idType]) return res.status(400).json({ error: "Choisis le type de pièce d'identité." });
    if (d.idNumber.length < 4) return res.status(400).json({ error: 'Numéro de pièce invalide.' });
    const age = (Date.now() - d.birth.getTime()) / (365.25 * 864e5);
    if (!(age >= 18 && age < 110)) return res.status(400).json({ error: 'Il faut avoir au moins 18 ans pour vendre ou livrer sur Eaji.' });
    if (!v) for (const k of [d.front, d.selfie, ...(d.back ? [d.back] : [])]) if (!own(req.creatorId, k)) return res.status(400).json({ error: "Ajoute la photo de ta pièce d'identité et celle de ton visage." });
    const phone = clean(b.phone, 30), a1 = clean(b.address1, 300), a2 = clean(b.address2, 300), city = clean(b.city, 80), area = clean(b.area, 80);
    if (phone.replace(/\D/g, '').length < 8) return res.status(400).json({ error: 'Numéro de téléphone invalide.' });
    if (a1.length < 8 || a2.length < 8) return res.status(400).json({ error: 'Écris tes 2 adresses complètes (numéro, avenue, quartier, commune).' });
    if (norm(a1) === norm(a2)) return res.status(400).json({ error: 'Écris 2 adresses différentes.' });
    const owner = b.addressOwner === 'responsable' ? 'responsable' : 'moi', gName = clean(b.guardianName, 120), gPhone = clean(b.guardianPhone, 30);
    if (owner === 'responsable' && (gName.split(' ').length < 2 || gPhone.replace(/\D/g, '').length < 8 || !own(req.creatorId, b.guardianIdKey))) return res.status(400).json({ error: 'Ajoute le nom, le téléphone et la photo de la pièce de ton responsable.' });
    const cc = String(b.countryCode || '').toUpperCase();
    if (!isKnownCountry(cc)) return res.status(400).json({ error: 'Choisis ton pays.' });
    if (city.length < 2) return res.status(400).json({ error: 'Indique ta ville.' });
    const vehicle = courier && VEHICLES.includes(b.vehicle) ? b.vehicle : null;
    if (courier && !vehicle) return res.status(400).json({ error: 'Choisis ton moyen de livraison.' });
    const biz = clean(b.businessName, 80) || null, about = clean(b.about, 300) || null;
    const vals = [req.creatorId, seller, courier, biz, d.fullName, d.birth.toISOString().slice(0, 10), phone, d.idType, d.idNumber, d.front, d.back, d.selfie, a1, a2, owner,
      owner === 'responsable' ? gName : null, owner === 'responsable' ? gPhone : null, owner === 'responsable' ? b.guardianIdKey : null, cc, city, area || null, norm([biz, city, area, cc, about].join(' ')), norm(city), vehicle, about, b.shipsAbroad === true];
    const cols = 'creator_id, is_seller, is_courier, business_name, full_name, birth_date, phone, id_type, id_number, id_front_key, id_back_key, selfie_key, address1, address2, address_owner, guardian_name, guardian_phone, guardian_id_key, country_code, city, area, search_norm, city_norm, vehicle, about, ships_abroad'.split(', ');
    await db.query(`INSERT INTO zando_partners (${cols.join(', ')}) VALUES (${cols.map((_, i) => '$' + (i + 1)).join(', ')})
      ON CONFLICT (creator_id) DO UPDATE SET ${cols.slice(1).map((c) => `${c} = EXCLUDED.${c}`).join(', ')}, status = 'en_attente', admin_note = NULL, created_at = now()`, vals);
    notifyAdmins({ title: '🌐 Zando : demande à vérifier', body: `${d.fullName} veut être ${[seller && 'vendeur', courier && 'livreur'].filter(Boolean).join(' et ')} (${city}).`, link: 'admin:v-zando', kind: 'identite' });
    res.status(201).json({ status: 'en_attente' });
  });

  // Disponibilité, ou deuxième rôle : l'identité est déjà contrôlée, le dossier n'est pas redemandé.
  app.patch('/api/zando/partner', requireAuth, async (req, res) => {
    const b = req.body || {}, vehicle = VEHICLES.includes(b.vehicle) ? b.vehicle : null;
    if (b.courier === true && !vehicle) return res.status(400).json({ error: 'Choisis ton moyen de livraison.' });
    const p = await db.query(`UPDATE zando_partners SET available = COALESCE($2, available), is_seller = is_seller OR $3, is_courier = is_courier OR $4, vehicle = COALESCE($5, vehicle)
      WHERE creator_id = $1 AND status = 'verifie' RETURNING available, full_name`, [req.creatorId, typeof b.available === 'boolean' ? b.available : null, b.seller === true, b.courier === true, vehicle]);
    if (!p) return res.status(404).json({ error: "Ton espace Zando n'est pas encore validé." });
    if (b.seller === true || b.courier === true) notifyAdmins({ title: '🌐 Zando', body: `${p.full_name} (déjà vérifié) est maintenant aussi ${b.seller === true ? 'vendeur' : 'livreur'}.`, link: 'admin:v-zando', kind: 'identite' });
    res.json({ available: p.available });
  });

  // ---------- Articles ----------
  async function itemOut(r, viewer) {
    const m = await mediaOut(r, url), mine = r.seller_id === viewer.id;
    return { id: r.id, title: r.title, description: r.description, category: r.category, price: Number(r.price), currency: r.currency,
      priceLocal: toCur(toUsd(r.price, r.currency), viewer.gift_currency || 'USD'), photos: m.photos, videos: m.videos, cover: m.cover, address: r.address, contact: r.contact, views: r.view_count, promo: r.promo || null,
      ...(mine ? { keys: { photos: r.photos, videos: r.videos } } : {}),
      countryCode: r.country_code, city: r.city, area: r.area, status: r.status, createdAt: r.created_at,
      seller: { id: r.seller_id, name: r.business_name || r.seller_name, photoUrl: await url(r.seller_photo), sales: r.sales }, mine };
  }
  const ITEM_SQL = `SELECT i.*, cr.name AS seller_name, cr.photo_url AS seller_photo, zp.business_name,
      (SELECT COUNT(*)::int FROM zando_orders o WHERE o.seller_id = i.seller_id AND o.status = 'livree') AS sales
    FROM zando_items i JOIN creators cr ON cr.id = i.seller_id AND cr.account_status = 'actif' JOIN zando_partners zp ON zp.creator_id = i.seller_id AND zp.status = 'verifie' AND zp.is_seller`;
  const NOT_BLOCKED = (col) => `NOT EXISTS (SELECT 1 FROM blocks b WHERE (b.blocker_id = ${col} AND b.blocked_id = $1) OR (b.blocker_id = $1 AND b.blocked_id = ${col}))`;
  // Mots cherchés : chaque mot doit se trouver dans le nom, la description, la ville, le quartier ou le pays.
  function filters(req, alias, params) {
    let sql = '';
    for (const w of norm(req.query.q).split(' ').filter(Boolean).slice(0, 6)) { params.push('%' + w + '%'); sql += ` AND ${alias}.search_norm LIKE $${params.length}`; }
    const cc = String(req.query.country || '').toUpperCase(); if (/^[A-Z]{2}$/.test(cc)) { params.push(cc); sql += ` AND ${alias}.country_code = $${params.length}`; }
    const city = norm(req.query.city); if (city) { params.push('%' + city + '%'); sql += ` AND (${alias}.city_norm LIKE $${params.length} OR ${alias}.search_norm LIKE $${params.length})`; }
    return sql;
  }
  app.get('/api/zando/items', requireAuth, rateLimit('zandolist', 240, 60 * 1000), async (req, res) => {
    const u = await me(req.creatorId), params = [req.creatorId, u.country_code, norm(u.city) || '-'];
    let where = filters(req, 'i', params);
    if (CATEGORIES.includes(req.query.category)) { params.push(req.query.category); where += ` AND i.category = $${params.length}`; }
    if (UUID_RE.test(String(req.query.seller || ''))) { params.push(req.query.seller); where += ` AND i.seller_id = $${params.length}`; }
    const page = Math.min(50, Math.max(0, parseInt(req.query.page, 10) || 0));
    // Articles sponsorisés : trois au plus en tête de chaque page, seulement s'ils correspondent à la recherche.
    const picked = await promo.pick({ viewer: req.creatorId, country: u.country_code, kinds: ['article'], n: 24 }), tops = [];
    if (picked.length) {
      const by = new Map((await db.all(`${ITEM_SQL} WHERE i.status = 'actif' AND ${NOT_BLOCKED('i.seller_id')} ${where} AND $2::text IS NOT NULL AND $3::text IS NOT NULL AND i.id = ANY($${params.length + 1}::uuid[])`, [...params, picked.map((c) => c.target_id)])).map((r) => [r.id, r]));
      for (const c of picked) { if (tops.length < 3 && by.has(c.target_id)) tops.push({ ...by.get(c.target_id), promo: c.id }); }
    }
    const rows = await db.all(`${ITEM_SQL} WHERE i.status = 'actif' AND ${NOT_BLOCKED('i.seller_id')} ${where}
      ORDER BY (i.country_code = $2 AND i.city_norm = $3) DESC, (i.country_code = $2) DESC, i.created_at DESC LIMIT 31 OFFSET ${page * 30}`, params);
    const top = new Set(tops.map((r) => r.id));
    res.json({ items: await Promise.all([...tops, ...rows.slice(0, 30).filter((r) => !top.has(r.id))].map((r) => itemOut(r, u))), more: rows.length > 30 });
  });
  app.get('/api/zando/my-items', requireAuth, async (req, res) => {
    const u = await me(req.creatorId), rows = await db.all(`${ITEM_SQL.replace("AND zp.status = 'verifie' AND zp.is_seller", '')} WHERE i.seller_id = $1 AND i.status <> 'supprime' ORDER BY i.created_at DESC LIMIT 200`, [req.creatorId]);
    res.json({ items: await Promise.all(rows.map((r) => itemOut(r, u))) });
  });
  app.get('/api/zando/items/:id', requireAuth, async (req, res) => {
    if (!UUID_RE.test(req.params.id)) return res.status(404).json({ error: 'Article introuvable.' });
    const r = await db.query(`${ITEM_SQL} WHERE i.id = $2 AND i.status IN ('actif', 'epuise') AND ${NOT_BLOCKED('i.seller_id')}`, [req.creatorId, req.params.id]);
    if (!r) return res.status(404).json({ error: 'Article introuvable.' });
    seen(r.id, req.creatorId, r.seller_id);
    res.json({ item: await itemOut(r, await me(req.creatorId)) });
  });
  async function readItem(req) {
    const b = req.body || {}, p = await partner(req.creatorId);
    // Dossier envoyé : l'article peut déjà être préparé. Il reste caché jusqu'à la validation du vendeur.
    if (!p || !p.is_seller || !['verifie', 'en_attente'].includes(p.status)) throw bad(403, 'Envoie d\'abord ton dossier de vendeur (une seule fois).', 'vendeur_requis');
    const title = clean(b.title, 100), description = String(b.description || '').trim().slice(0, 2000), price = round2(b.price), currency = String(b.currency || '').toUpperCase();
    if (title.length < 3) throw bad(400, "Écris le nom de l'article.");
    if (!isSupportedCurrency(currency)) throw bad(400, 'Choisis la devise du prix.');
    if (!(price > 0) || price > 1e10 || !(toUsd(price, currency) >= 0.01)) throw bad(400, 'Prix invalide.');
    const m = readMedia(b, req.creatorId, bad), address = clean(b.address, 200), contact = clean(b.contact, 30);
    if (address.length < 6) throw bad(400, "Écris l'adresse où se trouve l'article.");
    if (contact.replace(/\D/g, '').length < 8) throw bad(400, 'Écris le numéro de contact.');
    const cc = isKnownCountry(String(b.countryCode || '').toUpperCase()) ? String(b.countryCode).toUpperCase() : p.country_code, city = clean(b.city, 80) || p.city, area = clean(b.area, 80) || p.area;
    const category = CATEGORIES.includes(b.category) ? b.category : 'autre';
    return [title, description || null, category, price, currency, m.photos, cc, city, area, norm([title, description, category, p.business_name, city, area, address, cc].join(' ')), norm(city), address, contact, JSON.stringify(m.videos)];
  }
  app.post('/api/zando/items', requireAuth, perHour('zandoitem', 60), guard(async (req, res) => {
    const v = await readItem(req), n = await db.query("SELECT COUNT(*)::int AS n FROM zando_items WHERE seller_id = $1 AND status IN ('actif', 'epuise')", [req.creatorId]);
    if (n.n >= 200) throw bad(400, '200 articles au maximum.');
    const r = await db.query('INSERT INTO zando_items (seller_id, title, description, category, price, currency, photos, country_code, city, area, search_norm, city_norm, address, contact, videos) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15::jsonb) RETURNING id', [req.creatorId, ...v]);
    if (watch) watch.flag({ creatorId: req.creatorId, source: 'zando', refId: r.id, origin: 'texte', text: `${v[0]} ${v[1] || ''}` }).catch(() => {});
    res.status(201).json({ id: r.id });
  }));
  app.patch('/api/zando/items/:id', requireAuth, perHour('zandoitem', 120), guard(async (req, res) => {
    if (!UUID_RE.test(req.params.id)) throw bad(404, 'Article introuvable.');
    let r;
    if (['actif', 'epuise'].includes(req.body && req.body.status) && !req.body.title) r = await db.query("UPDATE zando_items SET status = $3 WHERE id = $1 AND seller_id = $2 AND status IN ('actif', 'epuise') RETURNING id", [req.params.id, req.creatorId, req.body.status]);
    else r = await db.query("UPDATE zando_items SET title = $3, description = $4, category = $5, price = $6, currency = $7, photos = $8, country_code = $9, city = $10, area = $11, search_norm = $12, city_norm = $13, address = $14, contact = $15, videos = $16::jsonb WHERE id = $1 AND seller_id = $2 AND status IN ('actif', 'epuise') RETURNING id", [req.params.id, req.creatorId, ...await readItem(req)]);
    if (!r) throw bad(404, 'Article introuvable.');
    res.json({ saved: true });
  }));
  app.delete('/api/zando/items/:id', requireAuth, async (req, res) => {
    const r = UUID_RE.test(req.params.id) && await db.query("UPDATE zando_items SET status = 'supprime' WHERE id = $1 AND seller_id = $2 AND status <> 'supprime' RETURNING id", [req.params.id, req.creatorId]);
    if (!r) return res.status(404).json({ error: 'Article introuvable.' });
    res.json({ deleted: true });
  });
  app.post('/api/zando/items/:id/report', requireAuth, perHour('zandosignal', 20), async (req, res) => {
    const it = UUID_RE.test(req.params.id) && await db.query('SELECT id, title FROM zando_items WHERE id = $1', [req.params.id]);
    if (!it) return res.status(404).json({ error: 'Article introuvable.' });
    const r = await db.query('INSERT INTO zando_reports (item_id, creator_id, reason) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING RETURNING item_id', [it.id, req.creatorId, clean(req.body && req.body.reason, 300) || 'Sans détail']);
    if (r) notifyAdmins({ title: '🚩 Zando : article signalé', body: it.title, link: 'admin:v-zando', kind: 'signalement' });
    res.json({ reported: true });
  });

  // ---------- Livreurs et agences ----------
  app.get('/api/zando/couriers', requireAuth, rateLimit('zandolist', 240, 60 * 1000), async (req, res) => {
    const u = await me(req.creatorId), params = [req.creatorId, u.country_code, norm(u.city) || '-'], where = filters(req, 'p', params).replace(/p\.search_norm/g, "(p.search_norm || ' ' || lower(cr.name))");
    const rows = await db.all(`SELECT p.*, cr.name, cr.photo_url, cr.last_seen_at > now() - interval '3 minutes' AS online,
        (SELECT COUNT(*)::int FROM zando_orders o WHERE o.courier_id = p.creator_id AND o.status = 'livree') AS deliveries
      FROM zando_partners p JOIN creators cr ON cr.id = p.creator_id AND cr.account_status = 'actif'
      WHERE p.status = 'verifie' AND p.is_courier AND p.available AND p.creator_id <> $1 AND ${NOT_BLOCKED('p.creator_id')} ${where}
      ORDER BY (p.country_code = $2 AND p.city_norm = $3) DESC, (p.country_code = $2) DESC, online DESC, deliveries DESC LIMIT 60`, params);
    res.json({ couriers: await Promise.all(rows.map(async (r) => ({ id: r.creator_id, name: r.business_name || r.name, photoUrl: await url(r.photo_url), city: r.city, area: r.area, countryCode: r.country_code,
      vehicle: r.vehicle, about: r.about, shipsAbroad: r.ships_abroad, deliveries: r.deliveries, online: Boolean(r.online) }))) });
  });

  // ---------- Commandes ----------
  const verified = async (id, col) => UUID_RE.test(String(id || '')) && db.query(`SELECT p.*, cr.name FROM zando_partners p JOIN creators cr ON cr.id = p.creator_id AND cr.account_status = 'actif' WHERE p.creator_id = $1 AND p.status = 'verifie' AND p.${col}`, [id]);
  app.post('/api/zando/orders', requireAuth, perHour('zandocmd', 30), guard(async (req, res) => {
    const b = req.body || {}, u = await me(req.creatorId);
    let item = null, courier = null;
    if (b.itemId) {
      item = UUID_RE.test(b.itemId) && await db.query(`${ITEM_SQL} WHERE i.id = $1 AND i.status = 'actif'`, [b.itemId]);
      if (!item) throw bad(404, "Cet article n'est plus disponible.");
      if (item.seller_id === req.creatorId) throw bad(400, 'Cet article est à toi.');
      if (await isBlockedBetween(req.creatorId, item.seller_id)) throw bad(403, 'Tu ne peux pas commander à ce compte.');
    }
    if (b.courierId) {
      courier = await verified(b.courierId, 'is_courier');
      if (!courier) throw bad(404, "Ce livreur n'est plus disponible.");
      if (courier.creator_id === req.creatorId) throw bad(400, 'Tu ne peux pas te choisir comme livreur.');
      if (await isBlockedBetween(req.creatorId, courier.creator_id)) throw bad(403, 'Tu ne peux pas commander à ce compte.');
    }
    if (!item && !courier) throw bad(400, 'Choisis un article ou un livreur.');
    const quantity = item ? Math.min(1000, Math.max(1, parseInt(b.quantity, 10) || 1)) : 1;
    const currency = item ? item.currency : isSupportedCurrency(String(b.currency || '').toUpperCase()) ? String(b.currency).toUpperCase() : (u.gift_currency || 'USD');
    const fee = courier ? round2(b.courierFee) : 0, total = item ? round2(Number(item.price) * quantity) : 0;
    if (courier && !(fee > 0 && toUsd(fee, currency) <= 5000)) throw bad(400, 'Écris le prix de la livraison, convenu avec le livreur.');
    const dropoff = clean(b.dropoff, 300), pickup = clean(b.pickup, 300);
    if (dropoff.length < 6) throw bad(400, "Écris l'adresse de livraison.");
    if (!item && pickup.length < 6) throw bad(400, "Écris l'adresse où le livreur récupère le colis.");
    const payment = b.payment === 'portefeuille' ? 'portefeuille' : 'main';
    if (payment === 'portefeuille' && !transfersEnabled) throw bad(503, "Le paiement avec le portefeuille n'est pas encore ouvert : choisis le paiement en face à face.");
    const number = 'ZD-' + [...crypto.randomBytes(6)].map((x) => 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'[x % 31]).join('');
    const o = await db.query(`INSERT INTO zando_orders (number, buyer_id, item_id, item_title, seller_id, courier_id, quantity, item_total, courier_fee, currency, item_usd, courier_usd, pickup, dropoff, note, payment, seller_ok, courier_ok, code)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, NULL, NULL, $17) RETURNING id, number`,
      [number, req.creatorId, item ? item.id : null, item ? item.title : null, item ? item.seller_id : null, courier ? courier.creator_id : null, quantity, total, fee, currency,
        item ? toUsd(total, currency) : 0, courier ? toUsd(fee, currency) : 0, pickup || null, dropoff, clean(b.note, 500) || null, payment, String(crypto.randomInt(1000, 10000))]);
    if (item) await notify(item.seller_id, 'zando', `🛍️ ${u.name} commande « ${item.title} » (${number}). Accepte ou refuse.`, 'zando:' + o.id, { from: req.creatorId });
    if (courier) await notify(courier.creator_id, 'zando', `🛵 ${u.name} te demande une livraison (${number}). Accepte ou refuse.`, 'zando:' + o.id, { from: req.creatorId });
    res.status(201).json({ id: o.id, number: o.number });
  }));

  async function orderOut(o, id) {
    const role = o.buyer_id === id ? 'acheteur' : o.seller_id === id ? 'vendeur' : 'livreur';
    const person = async (pid, name, photo) => (pid ? { id: pid, name, photoUrl: await url(photo) } : null);
    return { id: o.id, number: o.number, role, status: o.status, itemTitle: o.item_title, itemId: o.item_id, photoUrl: await url((o.photos || [])[0]), quantity: o.quantity,
      itemTotal: Number(o.item_total), courierFee: Number(o.courier_fee), currency: o.currency, totalUsd: round2(Number(o.item_usd) + Number(o.courier_usd)), pickup: o.pickup, dropoff: o.dropoff, note: o.note,
      payment: o.payment, paid: Boolean(o.paid_at), sellerOk: o.seller_ok, courierOk: o.courier_ok, code: role === 'acheteur' ? o.code : null, dispute: o.dispute, adminNote: o.admin_note, createdAt: o.created_at, deliveredAt: o.delivered_at,
      buyer: await person(o.buyer_id, o.buyer_name, o.buyer_photo), seller: await person(o.seller_id, o.seller_name, o.seller_photo), courier: await person(o.courier_id, o.courier_name, o.courier_photo) };
  }
  const ORDER_SQL = `SELECT o.*, i.photos, b.name AS buyer_name, b.photo_url AS buyer_photo, COALESCE(sp.business_name, s.name) AS seller_name, s.photo_url AS seller_photo, COALESCE(cp.business_name, c.name) AS courier_name, c.photo_url AS courier_photo
    FROM zando_orders o LEFT JOIN zando_items i ON i.id = o.item_id LEFT JOIN creators b ON b.id = o.buyer_id LEFT JOIN creators s ON s.id = o.seller_id LEFT JOIN creators c ON c.id = o.courier_id
    LEFT JOIN zando_partners sp ON sp.creator_id = o.seller_id LEFT JOIN zando_partners cp ON cp.creator_id = o.courier_id`;
  app.get('/api/zando/orders', requireAuth, async (req, res) => {
    const rows = await db.all(`${ORDER_SQL} WHERE o.buyer_id = $1 OR o.seller_id = $1 OR o.courier_id = $1 ORDER BY o.created_at DESC LIMIT 100`, [req.creatorId]);
    res.json({ orders: await Promise.all(rows.map((o) => orderOut(o, req.creatorId))), walletPay: transfersEnabled });
  });

  const entry = (t, id, amount, kind, note, other) => t.run('INSERT INTO wallet_entries (creator_id, amount_usd, kind, counterpart_id, note) VALUES ($1, $2, $3, $4, $5)', [id, amount, kind, other || null, note]);
  // Remise faite : l'argent gardé va au vendeur et au livreur.
  async function release(t, o) {
    if (Number(o.held_usd) > 0) {
      if (o.seller_id && Number(o.item_usd) > 0) await entry(t, o.seller_id, Number(o.item_usd), 'zando_gain', `Vente ${o.number}`, o.buyer_id);
      if (o.courier_id && Number(o.courier_usd) > 0) await entry(t, o.courier_id, Number(o.courier_usd), 'zando_gain', `Livraison ${o.number}`, o.buyer_id);
    }
    await t.run("UPDATE zando_orders SET status = 'livree', held_usd = 0, delivered_at = now(), updated_at = now() WHERE id = $1", [o.id]);
  }
  async function refund(t, o, status, note) {
    if (Number(o.held_usd) > 0 && o.buyer_id) await entry(t, o.buyer_id, Number(o.held_usd), 'remboursement', `Commande ${o.number} annulée`, o.seller_id || o.courier_id);
    await t.run('UPDATE zando_orders SET status = $2, held_usd = 0, admin_note = COALESCE($3, admin_note), updated_at = now() WHERE id = $1', [o.id, status, note || null]);
  }
  app.post('/api/zando/orders/:id/:action', requireAuth, perHour('zandoact', 300), guard(async (req, res) => {
    if (!UUID_RE.test(req.params.id)) throw bad(404, 'Commande introuvable.');
    const first = await db.query('SELECT buyer_id, seller_id, courier_id FROM zando_orders WHERE id = $1 AND (buyer_id = $2 OR seller_id = $2 OR courier_id = $2)', [req.params.id, req.creatorId]);
    if (!first) throw bad(404, 'Commande introuvable.');
    const isBuyer = first.buyer_id === req.creatorId, isSeller = first.seller_id === req.creatorId, isCourier = first.courier_id === req.creatorId, act = req.params.action, tell = [];
    if (act === 'payer' && !(await walletOpen(req))) throw Object.assign(bad(423, 'Ton portefeuille est protégé : entre ton code secret.'), { zando: { status: 423, code: 'pin_requis', what: 'portefeuille', error: 'Ton portefeuille est protégé : entre ton code secret.' } });
    const wrong = await tx([req.params.id, act === 'payer' ? req.creatorId : null], async (t) => {
      const o = await t.one('SELECT * FROM zando_orders WHERE id = $1 FOR UPDATE', [req.params.id]);
      const open = ['demande', 'acceptee', 'en_route'].includes(o.status), all = (o.seller_id ? o.seller_ok === true : true) && (o.courier_id ? o.courier_ok === true : true);
      if (act === 'accepter' || act === 'refuser') {
        const col = isSeller && o.seller_ok === null ? 'seller_ok' : isCourier && o.courier_ok === null ? 'courier_ok' : null;
        if (!col || o.status !== 'demande') throw bad(409, 'Tu as déjà répondu à cette commande.');
        const yes = act === 'accepter';
        await t.run(`UPDATE zando_orders SET ${col} = $2, updated_at = now() WHERE id = $1`, [o.id, yes]);
        if (!yes) { await refund(t, o, 'refusee'); tell.push([o.buyer_id, `❌ Commande ${o.number} : ${col === 'seller_ok' ? 'le vendeur' : 'le livreur'} ne peut pas.`]); }
        else {
          const ready = (col === 'seller_ok' || !o.seller_id || o.seller_ok) && (col === 'courier_ok' || !o.courier_id || o.courier_ok);
          if (ready) await t.run("UPDATE zando_orders SET status = 'acceptee' WHERE id = $1", [o.id]);
          tell.push([o.buyer_id, ready ? (o.payment === 'portefeuille' ? `✅ Commande ${o.number} acceptée : tu peux payer avec ton portefeuille.` : `✅ Commande ${o.number} acceptée. Tu paies à la remise.`) : `👍 Commande ${o.number} : ${col === 'seller_ok' ? 'le vendeur' : 'le livreur'} accepte.`]);
        }
      } else if (act === 'payer') {
        if (!isBuyer || o.payment !== 'portefeuille' || o.paid_at || o.status !== 'acceptee' || !all) throw bad(409, 'Cette commande ne peut pas être payée maintenant.');
        if (!transfersEnabled) throw bad(503, "Le paiement avec le portefeuille n'est pas encore ouvert.");
        const total = round2(Number(o.item_usd) + Number(o.courier_usd)), bal = Number((await t.one('SELECT COALESCE(SUM(amount_usd), 0) AS b FROM wallet_entries WHERE creator_id = $1', [req.creatorId])).b);
        if (bal + 0.001 < total) throw bad(400, `Solde insuffisant (disponible : ${round2(bal)} $).`, 'solde');
        await entry(t, req.creatorId, -total, 'zando_achat', `Commande ${o.number}`, o.seller_id || o.courier_id);
        await t.run('UPDATE zando_orders SET held_usd = $2, paid_at = now(), updated_at = now() WHERE id = $1', [o.id, total]);
        for (const id of [o.seller_id, o.courier_id]) if (id) tell.push([id, `🔒 Commande ${o.number} payée : Eaji garde l'argent et te le verse à la remise.`]);
      } else if (act === 'en_route') {
        if (!(isCourier || (isSeller && !o.courier_id)) || o.status !== 'acceptee') throw bad(409, 'Action impossible pour le moment.');
        if (o.payment === 'portefeuille' && !o.paid_at) throw bad(409, "Attends que l'acheteur ait payé.");
        await t.run("UPDATE zando_orders SET status = 'en_route', updated_at = now() WHERE id = $1", [o.id]);
        tell.push([o.buyer_id, `🛵 Commande ${o.number} en route. À la remise, donne ton code à 4 chiffres seulement quand tu as l'article en main.`]);
      } else if (act === 'livrer' || act === 'recu') {
        if (!['acceptee', 'en_route'].includes(o.status) || (o.payment === 'portefeuille' && !o.paid_at)) throw bad(409, 'Action impossible pour le moment.');
        if (act === 'recu' ? !isBuyer : !(isCourier || (isSeller && !o.courier_id))) throw bad(403, 'Action réservée à une autre personne de la commande.');
        if (act === 'livrer') {
          if (o.code_tries >= 5) throw bad(429, "Trop de codes faux : demande à l'acheteur de toucher « J'ai bien reçu ».");
          const a = Buffer.from(String((req.body && req.body.code) || '').padEnd(4).slice(0, 4)), c = Buffer.from(o.code);
          if (a.length !== c.length || !crypto.timingSafeEqual(a, c)) { await t.run('UPDATE zando_orders SET code_tries = code_tries + 1 WHERE id = $1', [o.id]); return bad(400, "Ce code n'est pas le bon. Demande le code à l'acheteur."); }
        }
        await release(t, o);
        for (const id of [o.buyer_id, o.seller_id, o.courier_id]) if (id && id !== req.creatorId) tell.push([id, `📦 Commande ${o.number} remise.${Number(o.held_usd) > 0 && id !== o.buyer_id ? ' Ton argent est dans ton portefeuille.' : ''}`]);
      } else if (act === 'annuler') {
        if (!open) throw bad(409, 'Cette commande est déjà terminée.');
        if (o.status === 'en_route') throw bad(409, 'La livraison a commencé : signale un problème si besoin.');
        await refund(t, o, 'annulee');
        for (const id of [o.buyer_id, o.seller_id, o.courier_id]) if (id && id !== req.creatorId) tell.push([id, `🚫 Commande ${o.number} annulée.`]);
      } else if (act === 'probleme') {
        const recent = o.status === 'livree' && o.delivered_at && Date.now() - new Date(o.delivered_at) < 7 * 864e5;
        if (!open && !recent) throw bad(409, 'Cette commande est déjà terminée.');
        const why = clean(req.body && req.body.reason, 500); if (why.length < 5) throw bad(400, 'Explique le problème.');
        await t.run("UPDATE zando_orders SET status = CASE WHEN status = 'livree' THEN status ELSE 'litige' END, dispute = $2, updated_at = now() WHERE id = $1", [o.id, `${isBuyer ? 'Acheteur' : isSeller ? 'Vendeur' : 'Livreur'} : ${why}`]);
        notifyAdmins({ title: `⚠️ Zando : problème sur ${o.number}`, body: why, link: 'admin:v-zando', kind: 'signalement' });
      } else throw bad(404, 'Action inconnue.');
      return null;
    });
    if (wrong) throw wrong; // code faux : l'essai est compté
    for (const [id, text] of tell) if (id) await notify(id, 'zando', text, 'zando:' + req.params.id, { from: req.creatorId });
    const o = await db.query(`${ORDER_SQL} WHERE o.id = $1`, [req.params.id]);
    res.json({ order: await orderOut(o, req.creatorId) });
  }));

  // ---------- Administration ----------
  const can = requireAdminPermission(['gerer_comptes_utilisateurs', 'verifier_identites']);
  app.get('/api/admin/zando/partners', can, async (req, res) => {
    const st = ['en_attente', 'verifie', 'rejete', 'suspendu'].includes(req.query.status) ? req.query.status : 'en_attente';
    const rows = await db.all('SELECT p.*, cr.name AS account_name, cr.email, cr.phone AS account_phone FROM zando_partners p JOIN creators cr ON cr.id = p.creator_id WHERE p.status = $1 ORDER BY p.created_at LIMIT 100', [st]);
    res.json({ partners: await Promise.all(rows.map(async (r) => { const { id_front_key: a, id_back_key: b, selfie_key: c, guardian_id_key: d, search_norm, city_norm, ...x } = r;
      return { ...x, idTypeLabel: ID_TYPES[r.id_type] || r.id_type, idFrontUrl: await url(a), idBackUrl: await url(b), selfieUrl: await url(c), guardianIdUrl: await url(d) }; })) });
  });
  app.post('/api/admin/zando/partners/:id/:decision', can, async (req, res) => {
    const to = { approve: 'verifie', reject: 'rejete', suspend: 'suspendu', restore: 'verifie' }[req.params.decision], from = { approve: 'en_attente', reject: 'en_attente', suspend: 'verifie', restore: 'suspendu' }[req.params.decision];
    if (!to || !UUID_RE.test(req.params.id)) return res.status(400).json({ error: 'Action inconnue.' });
    const note = clean(req.body && req.body.note, 300) || null;
    const p = await db.query('UPDATE zando_partners SET status = $2, admin_note = $3, admin_id = $4, reviewed_at = now() WHERE creator_id = $1 AND status = $5 RETURNING creator_id', [req.params.id, to, note, req.adminId, from]);
    if (!p) return res.status(404).json({ error: 'Demande introuvable ou déjà traitée.' });
    await notify(p.creator_id, 'zando', to === 'verifie' ? '✅ Ton espace Zando est validé : tu peux commencer.' : to === 'rejete' ? `❌ Ta demande Zando est refusée : ${note || 'documents illisibles ou non conformes.'} Tu peux la renvoyer.` : `⛔ Ton espace Zando est suspendu${note ? ' : ' + note : '.'}`, 'zando:moi');
    res.json({ status: to });
  });
  app.get('/api/admin/zando/problems', can, async (req, res) => {
    const orders = await db.all(`${ORDER_SQL} WHERE o.dispute IS NOT NULL AND o.admin_note IS NULL ORDER BY o.updated_at LIMIT 100`);
    const items = await db.all("SELECT i.id, i.title, i.price, i.currency, i.photos, cr.name AS seller, array_agg(r.reason) AS reasons FROM zando_reports r JOIN zando_items i ON i.id = r.item_id JOIN creators cr ON cr.id = i.seller_id WHERE i.status IN ('actif', 'epuise') GROUP BY i.id, cr.name ORDER BY MAX(r.created_at) DESC LIMIT 100");
    res.json({ orders: orders.map((o) => ({ id: o.id, number: o.number, status: o.status, dispute: o.dispute, item: o.item_title, held: Number(o.held_usd), buyer: o.buyer_name, seller: o.seller_name, courier: o.courier_name })),
      items: await Promise.all(items.map(async (i) => ({ id: i.id, title: i.title, seller: i.seller, price: Number(i.price), currency: i.currency, reasons: i.reasons, photoUrl: await url((i.photos || [])[0]) }))) });
  });
  app.post('/api/admin/zando/orders/:id/close', can, guard(async (req, res) => {
    if (!UUID_RE.test(req.params.id)) throw bad(404, 'Commande introuvable.');
    const pay = req.body && req.body.pay === true, note = clean(req.body && req.body.note, 300) || (pay ? 'Commande terminée par l\'équipe Eaji.' : 'Commande annulée par l\'équipe Eaji.');
    const o = await tx([req.params.id], async (t) => {
      const x = await t.one('SELECT * FROM zando_orders WHERE id = $1 AND dispute IS NOT NULL AND admin_note IS NULL FOR UPDATE', [req.params.id]);
      if (!x) throw bad(404, 'Commande introuvable ou déjà traitée.');
      if (x.status === 'litige') { if (pay) await release(t, x); else await refund(t, x, 'annulee'); }
      await t.run('UPDATE zando_orders SET admin_note = $2 WHERE id = $1', [x.id, note]); return x;
    });
    for (const id of [o.buyer_id, o.seller_id, o.courier_id]) if (id) await notify(id, 'zando', `⚖️ Commande ${o.number} : ${note}`, 'zando:' + o.id);
    res.json({ closed: true });
  }));
  app.post('/api/admin/zando/items/:id/:decision', can, async (req, res) => {
    if (!UUID_RE.test(req.params.id)) return res.status(404).json({ error: 'Article introuvable.' });
    if (req.params.decision === 'keep') { await db.query('DELETE FROM zando_reports WHERE item_id = $1', [req.params.id]); return res.json({ kept: true }); }
    const it = req.params.decision === 'remove' && await db.query("UPDATE zando_items SET status = 'retire' WHERE id = $1 AND status IN ('actif', 'epuise') RETURNING seller_id, title", [req.params.id]);
    if (!it) return res.status(404).json({ error: 'Article introuvable.' });
    await notify(it.seller_id, 'zando', `⛔ Ton article « ${it.title} » a été retiré : il ne respecte pas les règles de Zando.`, 'zando:moi');
    res.json({ removed: true });
  });
}
module.exports = { MIGRATIONS, register, CATEGORIES, VEHICLES };
