// Eaji — version légère des vidéos (540p, environ 0,7 Mb/s) pour les données mobiles et les réseaux faibles.
// Une vidéo filmée par un téléphone pèse souvent 5 à 15 Mb/s : beaucoup de mégas, et elle s'arrête sans cesse en 3G.
// Le serveur prépare, tout seul et une par une, une deuxième version beaucoup plus petite, rangée dans le stockage.
// L'original n'est jamais modifié : il sert en Wi-Fi rapide et pour les téléchargements.
//   EAJI_VIDEOS_LEGERES=0 (variable Railway) : arrête la préparation des versions légères.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { ffmpegPath } = require('./video-thumbs');
const { downloadTo, run, probe } = require('./download-routes');

const KINDS = ['video_courte', 'video_longue', 'film'];
const MAX_BYTES = 500 * 1024 * 1024, MAX_SECONDS = 30 * 60; // au-delà : trop long à préparer, l'original reste
const LIGHT_BPS = 900000; // une vidéo déjà plus légère que cela n'a pas besoin d'une deuxième version

const MIGRATIONS = [
  'ALTER TABLE content_items ADD COLUMN IF NOT EXISTS light_key TEXT',
  // fait, inutile, echec (vide = pas encore regardée) ; essai1 et essai2 : en préparation, arrete : serveur redémarré pendant l'essai 1
  'ALTER TABLE content_items ADD COLUMN IF NOT EXISTS light_state TEXT',
  "CREATE INDEX IF NOT EXISTS content_items_light_idx ON content_items (created_at DESC) WHERE light_state IS NULL OR light_state = 'arrete'",
];

function start({ db, isLeader, createDownloadUrl, uploadThroughServer, buildStorageKey, everyMs = 30000, firstMs = 120000 }) {
  // Serveur de secours (Render, très petit) : il ne prépare pas de vidéos.
  const on = process.env.EAJI_VIDEOS_LEGERES !== '0' && !process.env.RENDER;
  let busy = false, first = true;

  async function make(row) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'eaji-legere-'));
    try {
      const url = await createDownloadUrl(row.storage_url);
      if (!url) throw new Error('fichier introuvable');
      const src = path.join(tmp, 'origine'), out = path.join(tmp, 'legere.mp4');
      try { await downloadTo(url, src, 15 * 60000, 0, MAX_BYTES); }
      catch (e) { if (/trop lourd/.test(e.message)) return { state: 'inutile' }; throw e; }
      const size = fs.statSync(src).size, info = await probe(src);
      if (!info.w || !info.seconds || info.seconds > MAX_SECONDS || size * 8 / info.seconds < LIGHT_BPS) return { state: 'inutile' };
      if (/bt2020|smpte2084|arib-std-b67/.test(info.raw)) return { state: 'inutile' }; // couleurs HDR : mal rendues une fois allégées
      const args = ['-hide_banner', '-loglevel', 'error', '-y', '-i', src, '-map', '0:v:0', '-map', '0:a:0?', '-map_metadata', '-1',
        '-vf', "scale='if(gt(iw,ih),-2,min(540,iw))':'if(gt(iw,ih),min(540,ih),-2)',setsar=1", '-fpsmax', '30',
        '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '27', '-maxrate', '800k', '-bufsize', '1600k', '-pix_fmt', 'yuv420p', '-g', '60', '-threads', '2',
        '-c:a', 'aac', '-b:a', '72k', '-ac', '2', '-movflags', '+faststart', out];
      const r = await run(args, Math.min(40 * 60000, 120000 + info.seconds * 6000), 15);
      if (!r.ok || !fs.existsSync(out)) throw new Error(`ffmpeg : ${r.err.split('\n').filter(Boolean).slice(-2).join(' ') || 'échec'}`);
      const light = fs.statSync(out).size;
      if (light < 1000 || light > size * 0.75) return { state: 'inutile' };
      const key = buildStorageKey(row.creator_id, 'legere.mp4');
      await uploadThroughServer(key, 'video/mp4', fs.createReadStream(out), light);
      console.log(`[Eaji] Vidéo légère prête : ${(size / 1048576).toFixed(1)} Mo → ${(light / 1048576).toFixed(1)} Mo`);
      return { state: 'fait', key };
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  }

  // Prépare la vidéo la plus récente qui n'a pas encore été regardée. Renvoie false s'il n'y a rien à faire.
  async function one() {
    if (!on || busy || !isLeader() || !ffmpegPath()) return false;
    busy = true;
    try {
      // Serveur redémarré pendant une préparation : un deuxième essai, jamais plus (une vidéo ne peut pas arrêter Eaji en boucle).
      if (first) {
        await db.query("UPDATE content_items SET light_state = CASE light_state WHEN 'essai1' THEN 'arrete' ELSE 'echec' END WHERE light_state IN ('essai1', 'essai2')");
        first = false;
      }
      const row = await db.query(
        `SELECT id, creator_id, storage_url, light_state FROM content_items
         WHERE (light_state IS NULL OR light_state = 'arrete') AND status = 'actif' AND storage_url <> '' AND content_type = ANY($1)
         ORDER BY (light_state IS NULL) DESC, created_at DESC LIMIT 1`, [KINDS]);
      if (!row) return false;
      await db.query('UPDATE content_items SET light_state = $2 WHERE id = $1', [row.id, row.light_state ? 'essai2' : 'essai1']);
      let r;
      try { r = await make(row); }
      catch (e) { console.error(`[Eaji] Vidéo légère impossible (${row.id}) :`, e.message); r = { state: 'echec' }; }
      await db.query('UPDATE content_items SET light_state = $2, light_key = $3 WHERE id = $1', [row.id, r.state, r.key || null]);
      return true;
    } finally { busy = false; }
  }
  if (on) {
    const loop = async () => {
      let more = false;
      try { more = await one(); } catch (e) { /* base momentanément indisponible */ }
      setTimeout(loop, more ? 5000 : everyMs).unref();
    };
    setTimeout(loop, firstMs).unref();
  }
  return { one };
}

module.exports = { MIGRATIONS, start };
