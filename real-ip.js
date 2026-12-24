// Eaji — la VRAIE adresse internet du visiteur.
//
// Devant le serveur, l'hébergeur place des relais : Railway ajoute l'adresse de son relais à la fin de la liste
// « X-Forwarded-For », et Render passe par Cloudflare. Avant, le serveur prenait l'adresse du relais pour celle du
// visiteur : l'administration affichait 172.71.x.x (Cloudflare) et, quand un robot était bloqué, c'est le relais qui
// était bloqué, donc aussi tous les vrais visiteurs qui passaient par lui.
//
//  - Railway : « X-Real-IP » est écrite par Railway lui-même (la valeur envoyée par un visiteur est remplacée).
//  - Render / Cloudflare : « CF-Connecting-IP » est écrite par Cloudflare (même garantie).
//  - ailleurs : la première adresse, en partant de la fin de la liste, qui n'est pas celle d'un relais.
// Un pirate ne peut donc pas se cacher derrière une fausse adresse.
const net = require('net');

const list = (v4, v6) => {
  const b = new net.BlockList();
  v4.forEach((c) => { const [a, n] = c.split('/'); b.addSubnet(a, Number(n), 'ipv4'); });
  v6.forEach((c) => { const [a, n] = c.split('/'); b.addSubnet(a, Number(n), 'ipv6'); });
  return b;
};
// Adresses publiques de Cloudflare (https://www.cloudflare.com/ips/).
const CLOUDFLARE = list(
  ['173.245.48.0/20', '103.21.244.0/22', '103.22.200.0/22', '103.31.4.0/22', '141.101.64.0/18', '108.162.192.0/18', '190.93.240.0/20',
    '188.114.96.0/20', '197.234.240.0/22', '198.41.128.0/17', '162.158.0.0/15', '104.16.0.0/13', '104.24.0.0/14', '172.64.0.0/13', '131.0.72.0/22'],
  ['2400:cb00::/32', '2606:4700::/32', '2803:f800::/32', '2405:b500::/32', '2405:8100::/32', '2a06:98c0::/29', '2c0f:f248::/32']);
// Réseaux internes des hébergeurs (jamais l'adresse d'un visiteur).
const PRIVATE = list(
  ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '127.0.0.0/8', '169.254.0.0/16', '100.64.0.0/10', '0.0.0.0/8'],
  ['::1/128', 'fc00::/7', 'fe80::/10']);

// « 1.2.3.4:5678 », « [2001:db8::1]:443 », « ::ffff:1.2.3.4 » → adresse seule, ou null.
function clean(raw) {
  let s = String(raw || '').trim();
  if (!s || s.length > 80) return null;
  const br = s.match(/^\[([^\]]+)\]/);
  if (br) s = br[1];
  else if (/^\d+\.\d+\.\d+\.\d+:\d+$/.test(s)) s = s.split(':')[0];
  s = s.replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/i, '').toLowerCase();
  return net.isIP(s) ? s : null;
}
const inside = (b, ip) => b.check(ip, net.isIP(ip) === 6 ? 'ipv6' : 'ipv4');
const isCloudflare = (ip) => Boolean(ip) && inside(CLOUDFLARE, ip);
const isRelay = (ip) => Boolean(ip) && (inside(PRIVATE, ip) || inside(CLOUDFLARE, ip));

const onRailway = () => Boolean(process.env.RAILWAY_ENVIRONMENT_ID || process.env.RAILWAY_PROJECT_ID || process.env.RAILWAY_SERVICE_ID);
const onRender = () => Boolean(process.env.RENDER || process.env.RENDER_SERVICE_ID);

function clientIp(req) {
  const h = req.headers || {};
  const peer = clean(req.socket && req.socket.remoteAddress);
  const chain = String(h['x-forwarded-for'] || '').split(',').map(clean).filter(Boolean);
  const real = clean(h['x-real-ip']);
  const cf = clean(h['cf-connecting-ip']) || clean(h['true-client-ip']);
  const visitor = (ip) => ip && !isRelay(ip);
  if (onRailway()) {
    if (visitor(real)) return real;
    if (isCloudflare(real) && visitor(cf)) return cf; // si un jour api.eaji.org passe par Cloudflare
    if (visitor(chain[0])) return chain[0];           // Railway réécrit toute la liste : le visiteur est le premier
  }
  // Serveur ouvert directement sur Internet : les en-têtes ne prouvent rien, seule la connexion compte.
  if (!onRailway() && !onRender() && visitor(peer)) return peer;
  const lastPublic = [...chain].reverse().find((ip) => !inside(PRIVATE, ip));
  if (visitor(cf) && (onRender() || isCloudflare(lastPublic))) return cf;
  return [...chain].reverse().find((ip) => !isRelay(ip)) || (visitor(real) ? real : null) || peer || '';
}

// Une adresse IPv6 change souvent sur un même téléphone : pour bloquer, on garde la partie qui ne change pas (/64).
function blockKey(ip) {
  const s = clean(ip);
  if (!s) return null;
  if (net.isIP(s) === 4) return s;
  const [a, b] = s.split('::');
  const left = a ? a.split(':') : [], right = b ? b.split(':') : [];
  const full = b === undefined ? left : [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right];
  return full.slice(0, 4).map((x) => (parseInt(x, 16) || 0).toString(16)).join(':') + '::/64';
}

// « req.ip » donne maintenant la vraie adresse partout (Eaji et le site de l'ONGD), sans changer les autres fichiers.
function install(express) {
  Object.defineProperty(express.request, 'ip', { configurable: true, enumerable: true, get() { return clientIp(this); } });
}

module.exports = { install, clientIp, isRelay, isCloudflare, blockKey, clean };
