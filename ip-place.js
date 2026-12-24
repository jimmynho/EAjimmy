// Eaji — lieu approximatif et opérateur d'une adresse internet, pour l'administration (« Alertes sécurité »).
// Une adresse internet donne la ville (ou la région) et l'opérateur : jamais le nom de la personne ni sa maison
// (seul l'opérateur les connaît, et il ne les donne qu'à la justice).
// Services gratuits, sans clé, usage commercial permis : ipwho.is, puis freeipapi.com s'il ne répond pas.
// Chaque réponse est gardée 30 jours dans la base : une adresse n'est demandée qu'une fois.
const https = require('https');
const http = require('http');
const { clean, isRelay } = require('./real-ip');

const MIGRATIONS = [
  `CREATE TABLE IF NOT EXISTS ip_places (
     ip TEXT PRIMARY KEY,
     country_code TEXT,
     region TEXT,
     city TEXT,
     operator TEXT,
     fetched_at TIMESTAMPTZ NOT NULL DEFAULT now())`,
];

function getJson(url, timeoutMs) {
  return new Promise((resolve, reject) => {
    const req = (url.startsWith('http:') ? http : https).get(url, { headers: { accept: 'application/json', 'user-agent': 'Eaji' } }, (res) => {
      if (res.statusCode !== 200) { res.resume(); return reject(new Error(`réponse ${res.statusCode}`)); }
      let s = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { s += c; if (s.length > 100000) req.destroy(new Error('réponse trop longue')); });
      res.on('end', () => { try { resolve(JSON.parse(s)); } catch (e) { reject(e); } });
      res.on('error', reject);
    });
    req.on('error', reject);
    req.setTimeout(timeoutMs, () => req.destroy(new Error('délai dépassé')));
  });
}

const text = (v) => { const s = String(v == null ? '' : v).replace(/\s+/g, ' ').trim(); return s && s !== '-' ? s.slice(0, 80) : null; };
const SOURCES = [
  async (ip) => {
    const d = await getJson(`${process.env.EAJI_LIEU_URL || 'https://ipwho.is'}/${encodeURIComponent(ip)}`, 5000);
    if (!d || d.success === false) throw new Error(text(d && d.message) || 'adresse inconnue');
    const c = d.connection || {};
    return { country_code: text(d.country_code), region: text(d.region), city: text(d.city), operator: text(c.isp) || text(c.org) };
  },
  async (ip) => {
    const d = await getJson(`${process.env.EAJI_LIEU_URL_2 || 'https://free.freeipapi.com/api/json'}/${encodeURIComponent(ip)}`, 5000);
    if (!d || !d.countryCode) throw new Error('adresse inconnue');
    return { country_code: text(d.countryCode), region: text(d.regionName), city: text(d.cityName), operator: text(d.asnOrganization) };
  },
];

function create({ db }) {
  const failed = new Map(); // adresse → heure du dernier échec (on réessaie après 10 minutes)
  async function lookup(ip) {
    if (Date.now() - (failed.get(ip) || 0) < 10 * 60 * 1000) return null;
    for (const source of SOURCES) {
      try {
        const p = await source(ip);
        await db.query(
          `INSERT INTO ip_places (ip, country_code, region, city, operator) VALUES ($1, $2, $3, $4, $5)
           ON CONFLICT (ip) DO UPDATE SET country_code = EXCLUDED.country_code, region = EXCLUDED.region, city = EXCLUDED.city,
             operator = EXCLUDED.operator, fetched_at = now()`, [ip, p.country_code, p.region, p.city, p.operator]).catch(() => {});
        return p;
      } catch (e) { /* service suivant */ }
    }
    if (failed.size > 5000) failed.clear();
    failed.set(ip, Date.now());
    return null;
  }
  // ['102.68.12.34', …] → { '102.68.12.34': { country_code, region, city, operator } }
  async function places(list) {
    const ips = [...new Set((Array.isArray(list) ? list : []).map((x) => clean(String(x || '').replace(/\/64$/, ''))).filter((ip) => ip && !isRelay(ip)))].slice(0, 60);
    const out = {};
    if (!ips.length) return out;
    const rows = await db.all("SELECT ip, country_code, region, city, operator FROM ip_places WHERE ip = ANY($1) AND fetched_at > now() - interval '30 days'", [ips]).catch(() => []);
    rows.forEach(({ ip, ...p }) => { out[ip] = p; });
    const todo = ips.filter((ip) => !out[ip]);
    const stop = Date.now() + 12000;
    await Promise.all([0, 1, 2, 3].map(async () => {
      while (todo.length && Date.now() < stop) { const ip = todo.shift(); const p = await lookup(ip); if (p) out[ip] = p; }
    }));
    return out;
  }
  return { places };
}

module.exports = { MIGRATIONS, create };
