// Eaji — réponses compressées (gzip) : le fil, les messages, les notifications… pèsent environ 5 fois moins de mégas.
// Seulement les réponses JSON de plus de 1 Ko, et seulement si le téléphone sait les lire (tous les navigateurs actuels).
const zlib = require('zlib');

module.exports = function compression(req, res, next) {
  if (!/\bgzip\b/.test(String(req.headers['accept-encoding'] || ''))) return next();
  const json = res.json;
  res.json = function (body) {
    let raw;
    try { raw = JSON.stringify(body); } catch (e) { return json.call(this, body); }
    if (raw === undefined || raw.length < 1024 || this.headersSent) return json.call(this, body);
    this.vary('Accept-Encoding');
    this.set({ 'Content-Type': 'application/json; charset=utf-8', 'Content-Encoding': 'gzip' });
    return this.send(zlib.gzipSync(raw, { level: 6 })); // rien n'a changé depuis la dernière fois → réponse vide (304), comme avant
  };
  next();
};
