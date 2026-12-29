// Eaji — sauvegarde automatique de la base, chaque nuit, dans le stockage privé (Backblaze B2).
// Le fichier est chiffré (AES-256) avec la clé secrète du serveur : même volé, il est illisible. 14 jours sont gardés.
// L'administrateur principal le télécharge depuis « 💾 Sauvegarde » : le serveur le déchiffre, et le fichier obtenu
// se remet avec « Remettre une sauvegarde », comme une copie faite à la main.
const crypto = require('crypto'), zlib = require('zlib'), fs = require('fs'), os = require('os'), path = require('path');
const { pipeline } = require('stream/promises');

const KEEP_DAYS = 14, BATCH = 500, MAGIC = Buffer.from('EAJIBK1\n');
const ident = (s) => '"' + String(s).replace(/"/g, '""') + '"';
const dayKey = (d = new Date()) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Kinshasa', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
const hourKin = () => Number(new Intl.DateTimeFormat('en-GB', { timeZone: 'Africa/Kinshasa', hour: '2-digit', hour12: false }).format(new Date())) % 24;
const fileKey = (day) => `sauvegardes/eaji-${day}.bin`;

function register({ app, db, pool, bcrypt, requireAdminPrincipal, rateLimit, notifyAdmins, isLeader, getSecret, STORAGE_CONNECTED, uploadThroughServer, createDownloadUrl }) {
  const key = () => crypto.createHash('sha256').update('eaji-sauvegarde:' + getSecret()).digest();
  const setting = async (k) => { const r = await db.query('SELECT value FROM app_settings WHERE key = $1', [k]); return r ? r.value : null; };
  const setSetting = (k, v) => db.query('INSERT INTO app_settings (key, value, updated_at) VALUES ($1, $2, now()) ON CONFLICT (key) DO UPDATE SET value = $2, updated_at = now()', [k, v]);

  // Même format que la copie faite à la main (une ligne par enregistrement, une ligne de fin avec les comptes).
  async function* lines() {
    const client = await pool.connect(), counts = {};
    try {
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const tables = (await client.query("SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY table_name")).rows.map((x) => x.table_name);
      yield JSON.stringify({ eaji_backup: 1, created_at: new Date().toISOString(), tables }) + '\n';
      for (const t of tables) {
        counts[t] = 0;
        await client.query(`DECLARE eaji_auto NO SCROLL CURSOR FOR SELECT row_to_json(x) AS j FROM ${ident(t)} x`);
        for (;;) {
          const rows = (await client.query(`FETCH ${BATCH} FROM eaji_auto`)).rows;
          if (rows.length) yield rows.map((r) => JSON.stringify({ t, r: r.j }) + '\n').join('');
          counts[t] += rows.length;
          if (rows.length < BATCH) break;
        }
        await client.query('CLOSE eaji_auto');
      }
      yield JSON.stringify({ end: true, counts }) + '\n';
      await client.query('COMMIT');
    } finally { await client.query('ROLLBACK').catch(() => {}); client.release(); }
  }

  let busy = false;
  async function run(day = dayKey()) {
    if (busy) throw new Error('Une sauvegarde est déjà en cours.');
    busy = true;
    const tmp = path.join(os.tmpdir(), `eaji-sauvegarde-${crypto.randomUUID()}`);
    try {
      const iv = crypto.randomBytes(12), enc = crypto.createCipheriv('aes-256-gcm', key(), iv);
      fs.writeFileSync(tmp, Buffer.concat([MAGIC, iv]), { mode: 0o600 });
      await pipeline(lines(), zlib.createGzip({ level: 6 }), enc, fs.createWriteStream(tmp, { flags: 'a' }));
      fs.appendFileSync(tmp, enc.getAuthTag());
      const size = fs.statSync(tmp).size;
      await uploadThroughServer(fileKey(day), 'application/octet-stream', fs.createReadStream(tmp), size);
      const list = JSON.parse((await setting('sauvegardes_auto')) || '[]').filter((x) => x.day !== day);
      list.unshift({ day, at: new Date().toISOString(), size });
      for (const old of list.slice(KEEP_DAYS)) await erase(fileKey(old.day)).catch((e) => console.warn('[Eaji] Ancienne sauvegarde non effacée :', e.message));
      await setSetting('sauvegardes_auto', JSON.stringify(list.slice(0, KEEP_DAYS)));
      console.log(`[Eaji] Sauvegarde automatique du ${day} faite (${Math.round(size / 1024)} Ko).`);
      return { day, size };
    } finally { busy = false; fs.rm(tmp, { force: true }, () => {}); }
  }
  async function erase(k) {
    const sdk = require('@aws-sdk/client-s3');
    const s3 = new sdk.S3Client({ region: process.env.B2_REGION, endpoint: process.env.B2_ENDPOINT, credentials: { accessKeyId: process.env.B2_KEY_ID, secretAccessKey: process.env.B2_APP_KEY } });
    const v = await s3.send(new sdk.ListObjectVersionsCommand({ Bucket: process.env.B2_BUCKET, Prefix: k }));
    for (const x of [...(v.Versions || []), ...(v.DeleteMarkers || [])]) await s3.send(new sdk.DeleteObjectCommand({ Bucket: process.env.B2_BUCKET, Key: x.Key, VersionId: x.VersionId }));
  }

  // Chaque nuit à partir de 2 h (Kinshasa) ; si le serveur était arrêté, dès qu'il revient. Trois essais par jour au plus.
  let tries = { day: null, n: 0 };
  async function tick() {
    if (!STORAGE_CONNECTED || !isLeader() || busy) return;
    const day = dayKey();
    if (hourKin() < 2 || tries.day === day && tries.n >= 3) return;
    const list = JSON.parse((await setting('sauvegardes_auto')) || '[]');
    if (list.some((x) => x.day === day)) return;
    if (tries.day !== day) tries = { day, n: 0 };
    tries.n++;
    try { await run(day); }
    catch (e) {
      console.error('[Eaji] Sauvegarde automatique ratée :', e.message);
      if (tries.n >= 3) notifyAdmins({ title: '⚠️ Sauvegarde automatique ratée', body: 'Fais une copie à la main dans « 💾 Sauvegarde ».', link: 'admin:v-backup', kind: 'securite' });
    }
  }
  const t = setInterval(() => tick().catch(() => {}), Number(process.env.EAJI_SAUVEGARDE_MS) || 15 * 60 * 1000);
  if (t.unref) t.unref();

  const passwordOk = async (id, pw) => { const a = await db.query('SELECT password_hash FROM admins WHERE id = $1', [id]); return Boolean(a && a.password_hash && pw && await bcrypt.compare(String(pw), a.password_hash)); };
  app.get('/api/admin/backup/auto', requireAdminPrincipal, async (req, res) => {
    res.json({ active: STORAGE_CONNECTED, keepDays: KEEP_DAYS, list: JSON.parse((await setting('sauvegardes_auto')) || '[]') });
  });
  app.post('/api/admin/backup/auto/run', requireAdminPrincipal, rateLimit('backupauto', 6, 60 * 60 * 1000), async (req, res) => {
    if (!STORAGE_CONNECTED) return res.status(503).json({ error: "Le stockage de fichiers n'est pas activé." });
    try { res.json(await run()); } catch (e) { res.status(500).json({ error: 'Sauvegarde impossible : ' + e.message }); }
  });
  app.post('/api/admin/backup/auto/:day', requireAdminPrincipal, rateLimit('backupautodl', 12, 60 * 60 * 1000), async (req, res) => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(req.params.day)) return res.status(400).json({ error: 'Jour invalide.' });
    if (!(await passwordOk(req.adminId, req.body && req.body.password))) return res.status(403).json({ error: 'Mot de passe administrateur incorrect.' });
    const tmp = path.join(os.tmpdir(), `eaji-relecture-${crypto.randomUUID()}`), out = tmp + '.gz';
    try {
      const r = await fetch(await createDownloadUrl(fileKey(req.params.day)));
      if (!r.ok || !r.body) return res.status(404).json({ error: 'Sauvegarde introuvable.' });
      await pipeline(require('stream').Readable.fromWeb(r.body), fs.createWriteStream(tmp, { mode: 0o600 }));
      const size = fs.statSync(tmp).size, fd = fs.openSync(tmp, 'r'), head = Buffer.alloc(20), tag = Buffer.alloc(16);
      fs.readSync(fd, head, 0, 20, 0); fs.readSync(fd, tag, 0, 16, size - 16); fs.closeSync(fd);
      if (!head.subarray(0, 8).equals(MAGIC)) throw new Error('fichier abîmé');
      const dec = crypto.createDecipheriv('aes-256-gcm', key(), head.subarray(8)); dec.setAuthTag(tag);
      await pipeline(fs.createReadStream(tmp, { start: 20, end: size - 17 }), dec, fs.createWriteStream(out, { mode: 0o600 })); // vérifié en entier avant l'envoi
      res.set({ 'Content-Type': 'application/gzip', 'Cache-Control': 'no-store', 'Access-Control-Expose-Headers': 'Content-Disposition', 'Content-Disposition': `attachment; filename="eaji-sauvegarde-${req.params.day}.jsonl.gz"`, 'Content-Length': fs.statSync(out).size });
      await pipeline(fs.createReadStream(out), res);
    } catch (e) {
      console.error('[Eaji] Relecture de la sauvegarde :', e.message);
      if (!res.headersSent) res.status(500).json({ error: 'Cette sauvegarde ne peut pas être relue (fichier abîmé, ou clé secrète du serveur changée).' });
    } finally { fs.rm(tmp, { force: true }, () => {}); fs.rm(out, { force: true }, () => {}); }
  });
  return { run };
}
module.exports = { register };
