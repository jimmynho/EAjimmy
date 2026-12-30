// Eaji — 🚀 Sponsoriser : un article de Zando, un projet ou une cagnotte. Seulement dans Zando et dans Entrepreneurs.
//  • La personne choisit son montant par jour (1 $ à 100 $), sa durée (en jours, en mois, ou en continu) et les pays.
//  • 1 $ = 2 000 affichages au plus. Seul un affichage vraiment vu à l'écran est compté et payé ; le reste reste dans son budget.
//  • Le budget de sponsorisation est à part : ni portefeuille, ni gains, ni Premium, ni cadeaux. Il ne se retire pas.
//  • En continu : jusqu'à ce que la personne l'arrête, ou jusqu'à la fin de son budget (elle est prévenue pour recharger).
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const VIEWS_PER_USD = 2000, DAILY_MIN = 1, DAILY_MAX = 100, MAX_DAYS = 365, BUDGET_MAX = 10000;
const AGAIN = "interval '30 minutes'"; // la même personne n'est recomptée qu'après 30 minutes
const KINDS = { article: 'zandoitem', projet: 'projet', cagnotte: 'projet' };

const MIGRATIONS = [
  `CREATE TABLE IF NOT EXISTS promo_budget (
     id BIGSERIAL PRIMARY KEY, creator_id UUID NOT NULL REFERENCES creators(id) ON DELETE CASCADE,
     amount_usd NUMERIC(14,4) NOT NULL, kind TEXT NOT NULL CHECK (kind IN ('achat', 'offert', 'rembourse')),
     payment_id UUID, created_at TIMESTAMPTZ NOT NULL DEFAULT now())`,
  'CREATE UNIQUE INDEX IF NOT EXISTS promo_budget_paiement ON promo_budget (payment_id, kind) WHERE payment_id IS NOT NULL',
  'CREATE INDEX IF NOT EXISTS promo_budget_compte ON promo_budget (creator_id)',
  `CREATE TABLE IF NOT EXISTS promo_campagnes (
     id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
     creator_id UUID NOT NULL REFERENCES creators(id) ON DELETE CASCADE,
     kind TEXT NOT NULL CHECK (kind IN ('article', 'projet', 'cagnotte')), target_id UUID NOT NULL,
     daily_usd NUMERIC(8,2) NOT NULL, days INTEGER, countries TEXT[] NOT NULL DEFAULT '{}',
     status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'pause', 'finie')),
     starts_at TIMESTAMPTZ, ends_at TIMESTAMPTZ, paused_at TIMESTAMPTZ, warned BOOLEAN NOT NULL DEFAULT FALSE,
     spent_usd NUMERIC(14,4) NOT NULL DEFAULT 0, displays INTEGER NOT NULL DEFAULT 0, people INTEGER NOT NULL DEFAULT 0, clicks INTEGER NOT NULL DEFAULT 0,
     created_at TIMESTAMPTZ NOT NULL DEFAULT now())`,
  'CREATE INDEX IF NOT EXISTS promo_campagnes_compte ON promo_campagnes (creator_id, status)',
  "CREATE INDEX IF NOT EXISTS promo_campagnes_actives ON promo_campagnes (status) WHERE status = 'active'",
  'CREATE TABLE IF NOT EXISTS promo_jours (campagne_id UUID NOT NULL REFERENCES promo_campagnes(id) ON DELETE CASCADE, day DATE NOT NULL, displays INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (campagne_id, day))',
  `CREATE TABLE IF NOT EXISTS promo_vues (
     campagne_id UUID NOT NULL REFERENCES promo_campagnes(id) ON DELETE CASCADE, creator_id UUID NOT NULL REFERENCES creators(id) ON DELETE CASCADE,
     last_at TIMESTAMPTZ NOT NULL DEFAULT now(), clicked BOOLEAN NOT NULL DEFAULT FALSE, PRIMARY KEY (campagne_id, creator_id))`,
];

// Paiement confirmé (une seule fois par paiement) ou remboursé par Google.
async function credit(db, creatorId, amountUsd, kind, paymentId = null) {
  await db.query('INSERT INTO promo_budget (creator_id, amount_usd, kind, payment_id) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING RETURNING id', [creatorId, amountUsd, kind, paymentId]);
  await db.query('UPDATE promo_campagnes SET warned = FALSE WHERE creator_id = $1 AND warned', [creatorId]);
}
const refund = (db, paymentId) => db.query("INSERT INTO promo_budget (creator_id, amount_usd, kind, payment_id) SELECT creator_id, -amount_usd, 'rembourse', payment_id FROM promo_budget WHERE payment_id = $1 AND kind = 'achat' ON CONFLICT DO NOTHING", [paymentId]);

const BALANCE = (col) => `(COALESCE((SELECT SUM(amount_usd) FROM promo_budget b WHERE b.creator_id = ${col}), 0) - COALESCE((SELECT SUM(spent_usd) FROM promo_campagnes s WHERE s.creator_id = ${col}), 0))`;
// L'article, le projet ou la cagnotte est visible par tous : sinon la campagne attend, sans rien compter.
const VISIBLE = `EXISTS (SELECT 1 FROM creators a WHERE a.id = c.creator_id AND a.account_status = 'actif') AND CASE c.kind
    WHEN 'article' THEN EXISTS (SELECT 1 FROM zando_items i JOIN zando_partners z ON z.creator_id = i.seller_id AND z.status = 'verifie' AND z.is_seller WHERE i.id = c.target_id AND i.seller_id = c.creator_id AND i.status = 'actif')
    ELSE EXISTS (SELECT 1 FROM projets p JOIN projet_profils f ON f.creator_id = p.owner_id AND f.status = 'actif' WHERE p.id = c.target_id AND p.owner_id = c.creator_id AND p.status = 'actif' AND (c.kind = 'projet' OR p.fund_status = 'ouverte')) END`;

function create({ db }) {
  let live = [], readAt = 0, reading = null, notify = async () => {};
  async function refresh() {
    // Le compte des jours commence quand le budget est là et que l'annonce est visible.
    await db.query(`UPDATE promo_campagnes c SET starts_at = now(), ends_at = CASE WHEN days IS NULL THEN NULL ELSE now() + (days || ' days')::interval END WHERE status = 'active' AND starts_at IS NULL AND ${BALANCE('c.creator_id')} > 0.0001 AND ${VISIBLE}`);
    for (const c of await db.all("UPDATE promo_campagnes SET status = 'finie' WHERE status = 'active' AND ends_at < now() RETURNING creator_id, kind, target_id, displays, people")) {
      notify(c.creator_id, 'promo', `🚀 Ta sponsorisation est terminée : ${c.displays} affichages, ${c.people} personnes touchées. Le budget non utilisé reste à toi.`, 'promo:' + c.kind).catch(() => {});
    }
    for (const c of await db.all(`UPDATE promo_campagnes c SET warned = TRUE WHERE status = 'active' AND NOT warned AND starts_at IS NOT NULL AND ${BALANCE('c.creator_id')} <= 0.0001 RETURNING creator_id, kind`)) {
      notify(c.creator_id, 'promo', '🚀 Ton budget de sponsorisation est fini : recharge-le pour continuer.', 'promo:' + c.kind).catch(() => {});
    }
    live = (await db.all(`SELECT c.id, c.creator_id, c.kind, c.target_id, c.countries, c.daily_usd::float AS daily, COALESCE(j.displays, 0) AS today
      FROM promo_campagnes c LEFT JOIN promo_jours j ON j.campagne_id = c.id AND j.day = CURRENT_DATE
      WHERE c.status = 'active' AND c.starts_at IS NOT NULL AND (c.ends_at IS NULL OR c.ends_at > now()) AND ${BALANCE('c.creator_id')} > 0.0001 AND ${VISIBLE}`));
    readAt = Date.now();
  }
  // Relu au plus toutes les 10 secondes ; en cas d'erreur, la liste précédente reste.
  const fresh = async () => { if (Date.now() - readAt < 10000) return live; reading = reading || refresh().catch((e) => console.warn('[Eaji] Sponsorisation :', e.message)).finally(() => { reading = null; readAt = Date.now(); }); await reading; return live; };
  const soon = () => { readAt = 0; };
  const inCountry = (c, country) => !c.countries.length || c.countries.includes(country);
  return {
    fresh, soon, setNotify: (f) => { notify = f; },
    // Campagnes à montrer à cette personne : celles qui n'ont pas atteint leur nombre d'affichages du jour. Plus le montant du jour est grand, plus elles sortent.
    async pick({ viewer, country, kinds, n }) {
      const all = (await fresh()).filter((c) => kinds.includes(c.kind) && c.creator_id !== viewer && inCountry(c, country) && c.today < c.daily * VIEWS_PER_USD);
      return all.map((c) => ({ c, k: Math.random() ** (1 / c.daily) })).sort((a, b) => b.k - a.k).slice(0, n).map((x) => x.c);
    },
    // Projets sponsorisés : visibles aussi par ceux qui ne sont pas bailleurs.
    async targets(kinds, country) { return (await fresh()).filter((c) => kinds.includes(c.kind) && inCountry(c, country)).map((c) => c.target_id); },
  };
}

function register({ app, db, promo, requireAuth, requireAdminPrincipal, isKnownCountry, notify, rateLimit, googlePrices }) {
  promo.setNotify(notify);
  const bad = (status, error, code) => Object.assign(new Error(error), { pj: { status, error, code } });
  const guard = (h) => async (req, res, next) => { try { await h(req, res, next); } catch (e) { if (e.pj) return res.status(e.pj.status).json(e.pj); throw e; } };
  const balanceOf = async (id) => Number((await db.query(`SELECT ${BALANCE('$1::uuid')} AS b`, [id])).b);
  const cents = (n) => Math.max(0, Math.floor(Number(n) * 100 + 1e-6) / 100);
  const LIST = `SELECT c.*, c.daily_usd::float AS daily, c.spent_usd::float AS spent, COALESCE(j.displays, 0) AS today, COALESCE(i.title, p.title) AS title, ${VISIBLE} AS visible
    FROM promo_campagnes c LEFT JOIN promo_jours j ON j.campagne_id = c.id AND j.day = CURRENT_DATE LEFT JOIN zando_items i ON c.kind = 'article' AND i.id = c.target_id LEFT JOIN projets p ON c.kind <> 'article' AND p.id = c.target_id`;
  const out = (c, balance) => ({ id: c.id, kind: c.kind, targetId: c.target_id, title: c.title, daily: c.daily, days: c.days, countries: c.countries, startsAt: c.starts_at, endsAt: c.ends_at, displays: c.displays, people: c.people, clicks: c.clicks, today: c.today, perDay: Math.round(c.daily * VIEWS_PER_USD), spent: Math.round(c.spent * 100) / 100,
    state: c.status !== 'active' ? c.status : !(balance > 0.0001) ? 'budget' : !c.visible ? 'cachee' : 'active' });

  app.get('/api/promo', requireAuth, async (req, res) => {
    await promo.fresh();
    const balance = await balanceOf(req.creatorId), rows = await db.all(`${LIST} WHERE c.creator_id = $1 ORDER BY (c.status = 'finie'), c.created_at DESC LIMIT 60`, [req.creatorId]);
    const u = await db.query('SELECT country_code FROM creators WHERE id = $1', [req.creatorId]);
    res.json({ balance: cents(balance), viewsPerUsd: VIEWS_PER_USD, dailyMin: DAILY_MIN, dailyMax: DAILY_MAX, maxDays: MAX_DAYS, budgetMax: BUDGET_MAX, countryCode: u.country_code, googlePrices, campaigns: rows.map((c) => out(c, balance)) });
  });
  app.post('/api/promo', requireAuth, rateLimit('promo', 40, 60 * 60 * 1000, 'Tu vas trop vite : réessaie dans quelques minutes.', (req) => req.creatorId), guard(async (req, res) => {
    const b = req.body || {}, daily = Math.round(Number(b.daily) * 100) / 100, days = b.days === null || b.days === undefined ? null : Number(b.days);
    if (!KINDS[b.kind] || !UUID_RE.test(String(b.targetId || ''))) throw bad(400, 'Choisis ce que tu veux sponsoriser.');
    if (!(daily >= DAILY_MIN && daily <= DAILY_MAX)) throw bad(400, `Choisis un montant entre ${DAILY_MIN} $ et ${DAILY_MAX} $ par jour.`);
    if (days !== null && !(Number.isInteger(days) && days >= 1 && days <= MAX_DAYS)) throw bad(400, 'Durée invalide.');
    const countries = [...new Set((Array.isArray(b.countries) ? b.countries : []).map((c) => String(c).toUpperCase()))]; if (countries.length > 60 || !countries.every((c) => isKnownCountry(c))) throw bad(400, 'Pays invalide.');
    const t = b.kind === 'article' ? await db.query("SELECT id FROM zando_items WHERE id = $1 AND seller_id = $2 AND status = 'actif'", [b.targetId, req.creatorId])
      : await db.query("SELECT id, fund_status FROM projets WHERE id = $1 AND owner_id = $2 AND status = 'actif'", [b.targetId, req.creatorId]);
    if (!t) throw bad(404, 'Article ou projet introuvable.');
    if (b.kind === 'cagnotte' && t.fund_status !== 'ouverte') throw bad(400, "Ta cagnotte n'est pas encore ouverte.");
    // Une seule campagne par article, projet ou cagnotte : la nouvelle remplace l'ancienne, le budget non utilisé reste.
    await db.query("UPDATE promo_campagnes SET status = 'finie' WHERE creator_id = $1 AND kind = $2 AND target_id = $3 AND status <> 'finie'", [req.creatorId, b.kind, t.id]);
    const n = await db.query("SELECT COUNT(*)::int AS n FROM promo_campagnes WHERE creator_id = $1 AND status <> 'finie'", [req.creatorId]); if (n.n >= 30) throw bad(400, '30 sponsorisations au maximum en même temps.');
    const c = await db.query('INSERT INTO promo_campagnes (creator_id, kind, target_id, daily_usd, days, countries) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id', [req.creatorId, b.kind, t.id, daily, days, countries]);
    promo.soon(); await promo.fresh();
    const balance = cents(await balanceOf(req.creatorId)), total = days === null ? daily : Math.round(daily * days * 100) / 100;
    res.status(201).json({ id: c.id, balance, total, missing: Math.max(0, Math.round((total - balance) * 100) / 100) });
  }));
  app.post('/api/promo/:id/:action', requireAuth, guard(async (req, res) => {
    const sql = { pause: "status = 'pause', paused_at = now() WHERE status = 'active'", arreter: "status = 'finie' WHERE status <> 'finie'",
      reprendre: "status = 'active', warned = FALSE, ends_at = CASE WHEN ends_at IS NULL THEN NULL ELSE ends_at + (now() - paused_at) END, paused_at = NULL WHERE status = 'pause'" }[req.params.action];
    const r = sql && UUID_RE.test(req.params.id) && await db.query(`UPDATE promo_campagnes SET ${sql} AND id = $1 AND creator_id = $2 RETURNING status`, [req.params.id, req.creatorId]);
    if (!r) throw bad(404, 'Sponsorisation introuvable.');
    promo.soon(); res.json({ status: r.status });
  }));

  // Affichage vraiment vu à l'écran : { ids: [campagnes], clic: id }. Une personne compte une fois par demi-heure ; le propriétaire ne compte pas.
  app.post('/api/promo-vu', requireAuth, rateLimit('promovu', 600, 10 * 60 * 1000, null, (req) => req.creatorId), async (req, res) => {
    const b = req.body || {}, live = new Map((await promo.fresh()).map((c) => [c.id, c])); let n = 0;
    const country = (await db.query('SELECT country_code FROM creators WHERE id = $1', [req.creatorId])).country_code;
    for (const id of [...new Set(Array.isArray(b.ids) ? b.ids : [])].slice(0, 12)) {
      const c = live.get(id); if (!c || c.creator_id === req.creatorId || (c.countries.length && !c.countries.includes(country))) continue;
      const v = await db.query(`INSERT INTO promo_vues (campagne_id, creator_id) VALUES ($1, $2) ON CONFLICT (campagne_id, creator_id) DO UPDATE SET last_at = now() WHERE promo_vues.last_at < now() - ${AGAIN} RETURNING (xmax = 0) AS first`, [id, req.creatorId]); if (!v) continue;
      // Au-delà du nombre du jour : montré gratuitement, jamais compté.
      const d = await db.query(`INSERT INTO promo_jours (campagne_id, day, displays) VALUES ($1, CURRENT_DATE, 1) ON CONFLICT (campagne_id, day) DO UPDATE SET displays = promo_jours.displays + 1 WHERE promo_jours.displays < $2 RETURNING displays`, [id, Math.round(c.daily * VIEWS_PER_USD)]); if (!d) continue;
      await db.query('UPDATE promo_campagnes SET spent_usd = spent_usd + $2, displays = displays + 1, people = people + $3 WHERE id = $1', [id, 1 / VIEWS_PER_USD, v.first ? 1 : 0]);
      c.today = d.displays; n++;
    }
    if (UUID_RE.test(String(b.clic || '')) && live.has(b.clic) && live.get(b.clic).creator_id !== req.creatorId) {
      const v = await db.query('UPDATE promo_vues SET clicked = TRUE WHERE campagne_id = $1 AND creator_id = $2 AND NOT clicked RETURNING campagne_id', [b.clic, req.creatorId]);
      if (v) await db.query('UPDATE promo_campagnes SET clicks = clicks + 1 WHERE id = $1', [b.clic]);
    }
    res.json({ counted: n });
  });

  // ---------- Administrateur principal ----------
  app.get('/api/admin/promo', requireAdminPrincipal, async (req, res) => {
    const rows = await db.all(`${LIST.replace('SELECT c.*,', `SELECT c.*, cr.name AS owner, ${BALANCE('c.creator_id')}::float AS balance,`)} JOIN creators cr ON cr.id = c.creator_id ORDER BY (c.status = 'finie'), c.created_at DESC LIMIT 200`);
    const t = await db.query("SELECT COALESCE(SUM(amount_usd) FILTER (WHERE kind <> 'offert'), 0)::float AS paid, COALESCE(SUM(amount_usd) FILTER (WHERE kind = 'offert'), 0)::float AS gifted FROM promo_budget");
    res.json({ ...t, campaigns: rows.map((c) => ({ ...out(c, c.balance), owner: c.owner, ownerId: c.creator_id })) });
  });
  // Budget offert (aucun argent compté comme reçu).
  app.post('/api/admin/promo/offrir', requireAdminPrincipal, guard(async (req, res) => {
    const id = String((req.body && req.body.creatorId) || ''), a = Math.round(Number(req.body && req.body.amount) * 100) / 100;
    if (!UUID_RE.test(id) || !await db.query('SELECT 1 FROM creators WHERE id = $1', [id])) throw bad(404, 'Compte introuvable.');
    if (!(a >= 1 && a <= 1000)) throw bad(400, 'Montant entre 1 $ et 1 000 $.');
    await credit(db, id, a, 'offert'); promo.soon();
    await notify(id, 'promo', `🎁 L'équipe Eaji t'offre ${a} $ de budget pour sponsoriser dans Zando ou Entrepreneurs.`, 'promo:');
    res.json({ gifted: a });
  }));
  setInterval(() => promo.fresh().catch(() => {}), 60 * 1000).unref();
}
module.exports = { MIGRATIONS, create, register, credit, refund, BUDGET_MAX };
