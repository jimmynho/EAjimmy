/* Nudité : une publication n'est refusée que si une personne n'est pas habillée et que ses seins ou ses parties génitales se voient.
 * Le téléphone fait un premier tri ; les images qui l'inquiètent sont regardées ici, partie du corps par partie du corps.
 * Une personne habillée (robe, tenue courte ou moulante, maillot de bain, torse nu d'homme, danse) passe toujours.
 * Si le détecteur n'est pas installé, rien ne casse : { pret: false }. */
const path = require('path'), fs = require('fs');
const { fork } = require('child_process');
const MODEL = path.join(__dirname, 'nudite.onnx');
const NUS = { sein_nu: 0.5, sexe_f_nu: 0.45, sexe_h_nu: 0.5, anus_nu: 0.5 };
const REPOS = Number(process.env.NUDITE_REPOS_MS) || 3 * 60000; // arrêté après 3 minutes sans publication, relancé à la suivante
let READY = null, w = null, seq = 0, idle = null, fails = 0, pause = 0;
const wait = new Map();
function available() {
  if (READY === null) {
    try { require.resolve('onnxruntime-node'); require.resolve('jpeg-js'); READY = fs.statSync(MODEL).size > 1e6; } catch (e) { READY = false; }
    console.log(READY ? '[Eaji] Détecteur de nudité : prêt.' : '[Eaji] Détecteur de nudité : absent (nudite.onnx ou ses outils manquent), contrôle simple gardé.');
  }
  if (fails >= 5) { fails = 0; pause = Date.now() + 10 * 60000; } // trop d'échecs de suite : nouvel essai dans 10 minutes
  return READY && Date.now() > pause;
}
function stop(err) { const old = w; w = null; clearTimeout(idle); for (const p of wait.values()) p.ko(err || new Error('arrêté')); wait.clear(); if (old) old.kill(); }
function worker() {
  if (w) return w;
  // Programme à part : aucune clé du serveur ne lui est donnée.
  const me = w = fork(path.join(__dirname, 'nudite-worker.js'), [MODEL], { serialization: 'advanced', execArgv: ['--max-old-space-size=192'],
    env: { PATH: process.env.PATH, NODE_PATH: process.env.NODE_PATH || '', LD_LIBRARY_PATH: process.env.LD_LIBRARY_PATH || '' }, stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  me.unref(); me.channel.unref();
  me.on('message', (m) => { const p = wait.get(m.id); if (!p) return; wait.delete(m.id); if (m.error) { fails++; p.ko(new Error(m.error)); } else { fails = 0; p.ok(m.parts); } });
  me.on('error', (e) => { fails++; console.error('[Eaji] Détecteur de nudité :', e.message); if (w === me) stop(e); });
  me.on('exit', () => { if (w === me) { if (wait.size) fails++; stop(); } });
  return me;
}
// images : JPEG (Buffer). Renvoie pour chacune { nu: true | false, parties } ou null si elle est illisible.
// « doute » : le premier tri était presque sûr ; le détecteur est alors plus sévère.
function look(images, doute = []) {
  if (!available() || !images.length) return Promise.resolve(null);
  clearTimeout(idle); idle = setTimeout(() => { if (!wait.size) stop(); }, REPOS); idle.unref(); // mémoire rendue quand personne ne publie
  const id = ++seq;
  return new Promise((ok, ko) => {
    const t = setTimeout(() => { wait.delete(id); ko(new Error('délai dépassé')); }, 20000);
    wait.set(id, { ok: (v) => { clearTimeout(t); ok(v); }, ko: (e) => { clearTimeout(t); ko(e); } });
    worker().send({ id, images }, (e) => { if (e && wait.has(id)) { wait.get(id).ko(e); wait.delete(id); } });
  }).then((parts) => parts.map((p, i) => p && { nu: Object.entries(NUS).some(([k, s]) => (p[k] || 0) >= (doute[i] ? 0.3 : s)), parties: p }));
}
function register({ app, rateLimit }) {
  // Images réduites (320 points) envoyées par le téléphone avant une publication ; elles ne sont pas gardées.
  app.post('/api/safety/nudite', require('express').json({ limit: '2mb' }), rateLimit('nudite', 300, 60 * 60 * 1000), async (req, res) => {
    const list = (Array.isArray(req.body && req.body.images) ? req.body.images : []).slice(0, 8);
    const images = list.map((s) => Buffer.from(String(s || '').slice(0, 400000), 'base64')).filter((b) => b.length > 200 && b[0] === 0xFF && b[1] === 0xD8);
    if (!images.length || images.length !== list.length) return res.status(400).json({ error: 'Image invalide.' });
    const doute = (Array.isArray(req.body.doute) ? req.body.doute : []).map(Boolean);
    const r = await look(images, doute).catch(() => null);
    if (!r || r.some((x) => !x)) return res.json({ pret: false });
    res.json({ pret: true, nu: r.some((x) => x.nu) });
  });
  setTimeout(available, 4000).unref();
}
module.exports = { register, look, available };
