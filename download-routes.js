// Eaji — téléchargement d'une publication depuis l'application : le fichier enregistré sur le téléphone
// porte toujours la marque « Eaji » et le nom de celui qui l'a publiée.
//  - vidéo : « Eaji » + « @Nom » incrustés dans l'image (en haut à gauche, puis en bas à droite toutes les 5 s) ;
//  - photo : la même marque, en bas à droite ;
//  - musique, audio, podcast : « Nom · Eaji » dans les informations du fichier (artiste, album) ;
//  - autres fichiers (PDF, PowerPoint, livre…) : le nom du fichier commence par « Eaji - Nom ».
// La marque est posée une seule fois par le serveur (ffmpeg), puis le fichier marqué est gardé dans le
// stockage : les téléchargements suivants sont immédiats. Seuls les contenus gratuits se téléchargent
// (comme avant), sauf pour l'auteur lui-même.
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const https = require('https');
const { ffmpegPath } = require('./video-thumbs');

const VIDEO_KINDS = ['video_courte', 'video_longue', 'film', 'telechargement'];
const AUDIO_KINDS = ['musique', 'audio', 'podcast'];
const FONTS_DIR = path.join(__dirname, 'fonts');
const MARK_VERSION = 1; // à augmenter si l'apparence de la marque change (les fichiers sont refaits)

const MIGRATIONS = [
  'ALTER TABLE content_items ADD COLUMN IF NOT EXISTS dl_key TEXT',
  'ALTER TABLE content_items ADD COLUMN IF NOT EXISTS dl_mark TEXT',
  // L'auteur peut interdire le téléchargement de sa publication (au moment de publier, ou plus tard).
  'ALTER TABLE content_items ADD COLUMN IF NOT EXISTS allow_download BOOLEAN NOT NULL DEFAULT TRUE',
  // Téléchargements SANS la marque achetés (0,50 $ chacun) : un achat = un téléchargement.
  `CREATE TABLE IF NOT EXISTS download_passes (
     id BIGSERIAL PRIMARY KEY,
     payment_id UUID UNIQUE,
     content_id UUID NOT NULL REFERENCES content_items(id) ON DELETE CASCADE,
     payer_id UUID NOT NULL REFERENCES creators(id) ON DELETE CASCADE,
     created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
     used_at TIMESTAMPTZ)`,
  'CREATE INDEX IF NOT EXISTS download_passes_payer ON download_passes (payer_id, content_id)',
];

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const extOf = (key) => ((String(key || '').split('?')[0].match(/\.([a-z0-9]{2,5})$/i) || [])[1] || '').toLowerCase();
const safeName = (s) => String(s || '').replace(/[\\/:*?"<>|\r\n]+/g, ' ').replace(/\s+/g, ' ').trim();
const assText = (s) => String(s || '').replace(/[{}\\]/g, '').replace(/\s+/g, ' ').trim().slice(0, 40);

function assTime(s) {
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = (s % 60).toFixed(2).padStart(5, '0');
  return `${h}:${String(m).padStart(2, '0')}:${sec}`;
}
// Sous-titres ASS : « Eaji » (doré) et « @Nom » (blanc), contour sombre, lisibles sur toutes les images.
function markAss(W, H, seconds, name, still) {
  const fs1 = Math.max(18, Math.round(Math.min(W, H) * 0.075)), fs2 = Math.max(12, Math.round(fs1 * 0.55));
  const margin = Math.round(Math.min(W, H) * 0.04), outline = Math.max(2, Math.round(fs1 / 14)), shadow = Math.max(1, Math.round(fs1 / 20));
  const text = `{\\fs${fs1}\\c&H18C5F5&}Eaji{\\fs${fs2}\\c&HFFFFFF&}\\N@${assText(name)}`;
  const style = (n, align) => `Style: ${n},DejaVu Sans,${fs1},&H00FFFFFF,&H00FFFFFF,&H99000000,&H66000000,-1,0,0,0,100,100,0,0,1,${outline},${shadow},${align},${margin},${margin},${margin},1`;
  const events = [];
  if (still) events.push(`Dialogue: 0,0:00:00.00,9:59:59.00,BR,,0,0,0,,${text}`);
  else for (let t = 0, i = 0; t < seconds; t += 5, i++) events.push(`Dialogue: 0,${assTime(t)},${assTime(Math.min(seconds, t + 5))},${i % 2 ? 'BR' : 'TL'},,0,0,0,,${text}`);
  return `[Script Info]\nScriptType: v4.00+\nPlayResX: ${W}\nPlayResY: ${H}\nScaledBorderAndShadow: yes\nWrapStyle: 2\n\n[V4+ Styles]\n`
    + 'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding\n'
    + `${style('TL', 7)}\n${style('BR', 3)}\n\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n${events.join('\n')}\n`;
}

// Copie un fichier du stockage sur le disque du serveur (http/https classiques, suit les redirections).
function downloadTo(url, file, timeoutMs, hops = 0, maxBytes = 0) {
  return new Promise((resolve, reject) => {
    const lib = url.startsWith('https:') ? https : http;
    const req = lib.get(url, (res) => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location && hops < 3) {
        res.resume();
        return resolve(downloadTo(new URL(res.headers.location, url).href, file, timeoutMs, hops + 1, maxBytes));
      }
      if (res.statusCode !== 200) { res.resume(); return reject(new Error(`stockage : ${res.statusCode}`)); }
      if (maxBytes && Number(res.headers['content-length']) > maxBytes) { res.destroy(); return reject(new Error('fichier trop lourd')); }
      const out = fs.createWriteStream(file);
      res.on('error', reject);
      out.on('error', reject);
      out.on('finish', () => resolve(file));
      res.pipe(out);
    });
    req.on('error', reject);
    req.setTimeout(timeoutMs, () => req.destroy(new Error('stockage : délai dépassé')));
  });
}

// nice : priorité basse (15) pour un travail qui ne doit pas ralentir les réponses du serveur.
function run(args, timeoutMs, nice = 0) {
  return new Promise((resolve) => {
    let err = '', done = false;
    const p = spawn(ffmpegPath(), args, { stdio: ['ignore', 'ignore', 'pipe'] });
    if (nice) { try { os.setPriority(p.pid, nice); } catch (e) { /* non permis ici */ } }
    const finish = (ok) => { if (done) return; done = true; clearTimeout(t); resolve({ ok, err }); };
    const t = setTimeout(() => { try { p.kill('SIGKILL'); } catch (e) { /* fini */ } finish(false); }, timeoutMs);
    p.stderr.on('data', (c) => { if (err.length < 20000) err += c; });
    p.on('error', () => finish(false));
    p.on('close', (code) => finish(code === 0));
  });
}
// Largeur, hauteur et durée lues par ffmpeg (sans rien produire).
async function probe(file) {
  const r = await run(['-hide_banner', '-i', file], 60000);
  const dim = /Video:.*?(\d{2,5})x(\d{2,5})/.exec(r.err);
  const dur = /Duration: (\d+):(\d+):(\d+(?:\.\d+)?)/.exec(r.err);
  const rot = /rotate\s*:\s*(-?\d+)|rotation of (-?\d+)/.exec(r.err);
  let w = dim ? +dim[1] : 0, h = dim ? +dim[2] : 0;
  if (rot && Math.abs(Number(rot[1] || rot[2])) % 180 === 90) [w, h] = [h, w];
  return { w, h, seconds: dur ? (+dur[1]) * 3600 + (+dur[2]) * 60 + parseFloat(dur[3]) : 0, raw: r.err };
}

function register({ app, db, feedItems, optionalViewerId, createDownloadUrl, uploadThroughServer, buildStorageKey, rateLimit }) {
  const jobs = new Map();      // contentId → promesse en cours
  const failedAt = new Map();  // contentId → heure du dernier échec
  let running = 0;
  const waiting = [];
  const slot = () => new Promise((r) => { if (running < 1) { running++; r(); } else waiting.push(r); });
  const release = () => { const n = waiting.shift(); if (n) n(); else running--; };

  async function makeMarked(row, mark) {
    const url = await createDownloadUrl(row.storage_url);
    if (!url) throw new Error('fichier introuvable');
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'eaji-dl-'));
    try {
      // Le fichier d'origine est d'abord copié sur le serveur : ffmpeg (version « static ») ne sait pas
      // toujours trouver les adresses Internet tout seul.
      const src = path.join(tmp, `origine.${extOf(row.storage_url) || 'bin'}`);
      await downloadTo(url, src, 20 * 60000);
      const isVideo = VIDEO_KINDS.includes(row.content_type), isAudio = AUDIO_KINDS.includes(row.content_type);
      let ext = extOf(row.storage_url) || (isVideo ? 'mp4' : isAudio ? 'mp3' : 'jpg'), mime, args;
      if (isAudio) {
        mime = { mp3: 'audio/mpeg', m4a: 'audio/mp4', aac: 'audio/aac', ogg: 'audio/ogg', opus: 'audio/ogg', wav: 'audio/wav', webm: 'audio/webm' }[ext] || 'application/octet-stream';
        args = ['-hide_banner', '-loglevel', 'error', '-y', '-i', src, '-map', '0', '-c', 'copy',
          '-metadata', `artist=${row.creator_name} · Eaji`, '-metadata', 'album=Eaji', '-metadata', `title=${row.title || ''}`,
          '-metadata', `comment=Téléchargé depuis Eaji — publié par ${row.creator_name}`];
      } else {
        const info = await probe(src);
        const W = info.w || Number(row.media_width) || 1080, H = info.h || Number(row.media_height) || 1920;
        const seconds = Math.max(5, Math.ceil(info.seconds || Number(row.duration_seconds) || 3600));
        fs.writeFileSync(path.join(tmp, 'marque.ass'), markAss(W, H, seconds, row.creator_name, !isVideo));
        const filter = `ass=${path.join(tmp, 'marque.ass')}:fontsdir=${FONTS_DIR}`;
        if (isVideo) {
          ext = 'mp4'; mime = 'video/mp4';
          args = ['-hide_banner', '-loglevel', 'error', '-y', '-i', src, '-map', '0:v:0', '-map', '0:a?', '-vf', filter,
            '-c:v', 'libx264', '-preset', seconds > 600 ? 'ultrafast' : 'veryfast', '-crf', '23', '-pix_fmt', 'yuv420p',
            '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart'];
        } else {
          ext = 'jpg'; mime = 'image/jpeg';
          args = ['-hide_banner', '-loglevel', 'error', '-y', '-i', src, '-vf', filter, '-frames:v', '1', '-q:v', '2'];
        }
        mark.timeout = isVideo ? Math.min(45 * 60000, Math.max(3 * 60000, seconds * 4000)) : 90000;
      }
      const out = path.join(tmp, `marque.${ext}`);
      const r = await run([...args, out], mark.timeout || 5 * 60000);
      if (!r.ok || !fs.existsSync(out) || fs.statSync(out).size < 1000) throw new Error(`ffmpeg : ${r.err.split('\n').filter(Boolean).slice(-2).join(' ') || 'échec'}`);
      const key = buildStorageKey(row.creator_id, `eaji-telechargement.${ext}`);
      await uploadThroughServer(key, mime, fs.createReadStream(out), fs.statSync(out).size);
      if (row.part) await db.query('UPDATE content_media SET dl_key = $2, dl_mark = $3 WHERE content_id = $1 AND position = $4', [row.cid, key, mark.tag, row.part]);
      else await db.query('UPDATE content_items SET dl_key = $2, dl_mark = $3 WHERE id = $1', [row.id, key, mark.tag]);
      return key;
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  }

  function startJob(row, tag) {
    if (jobs.has(row.id)) return jobs.get(row.id);
    const job = (async () => {
      await slot();
      try { return await makeMarked(row, { tag }); }
      catch (e) { failedAt.set(row.id, Date.now()); console.error(`[Eaji] Marque Eaji impossible sur ${row.id} :`, e.message); return null; }
      finally { release(); }
    })().finally(() => jobs.delete(row.id));
    jobs.set(row.id, job);
    return job;
  }

  app.get('/api/content/:id/download', rateLimit('telechargement', 120, 60 * 60 * 1000, 'Trop de téléchargements. Réessaie dans une heure.'), async (req, res) => {
    try {
      if (!UUID_RE.test(req.params.id)) return res.status(404).json({ error: 'Publication introuvable.' });
      const viewer = optionalViewerId(req);
      const viewerId = UUID_RE.test(String(viewer || '')) ? viewer : null;
      // Mêmes règles que le fil : publication visible pour cette personne, contenu gratuit (ou l'auteur lui-même).
      const [item] = await feedItems(viewerId, null, req.params.id);
      if (!item) return res.status(404).json({ error: 'Publication introuvable.' });
      // Téléchargement interdit par l'auteur : personne d'autre que lui ne peut l'enregistrer (même en payant).
      if (item.allow_download === false && item.creator_id !== viewerId) {
        return res.status(403).json({ code: 'telechargement_interdit', error: 'L\'auteur ne permet pas de télécharger cette publication.' });
      }
      const free = !item.for_sale && !Number(item.price) && !item.locked;
      if (!free && item.creator_id !== viewerId) return res.status(403).json({ error: 'Seuls les contenus gratuits peuvent être téléchargés.' });
      const row = await db.query(
        `SELECT c.id, c.creator_id, c.content_type, c.storage_url, c.title, c.duration_seconds, c.media_width, c.media_height,
                c.dl_key, c.dl_mark, cr.name AS creator_name
         FROM content_items c JOIN creators cr ON cr.id = c.creator_id WHERE c.id = $1`, [req.params.id]);
      // Publication à plusieurs fichiers : ?part=2 donne le troisième.
      const part = Math.max(0, Math.min(20, parseInt(req.query.part, 10) || 0));
      if (row && part) {
        const m = await db.query('SELECT storage_key, duration_seconds, width, height, dl_key, dl_mark, name FROM content_media WHERE content_id = $1 AND position = $2', [row.id, part]);
        if (!m) return res.status(404).json({ error: 'Cette publication n\'a pas de fichier à télécharger.' });
        Object.assign(row, { cid: row.id, part, id: `${row.id}:${part}`, storage_url: m.storage_key, duration_seconds: m.duration_seconds, media_width: m.width, media_height: m.height, dl_key: m.dl_key, dl_mark: m.dl_mark,
          title: m.name && !VIDEO_KINDS.includes(row.content_type) && row.content_type !== 'photo' ? m.name : `${row.title || 'publication'} ${part + 1}` });
      }
      if (!row || !row.storage_url) return res.status(404).json({ error: 'Cette publication n\'a pas de fichier à télécharger.' });
      // Téléchargement SANS la marque : il faut un achat (0,50 $) pas encore utilisé. Le même achat sert encore
      // 30 minutes (si le téléchargement a été coupé), puis il faut payer à nouveau.
      if (req.query.original === '1') {
        if (!viewerId) return res.status(401).json({ error: 'Connecte-toi pour télécharger sans la marque.' });
        const pass = await db.query(
          `UPDATE download_passes SET used_at = COALESCE(used_at, now()) WHERE id = (
             SELECT id FROM download_passes WHERE payer_id = $1 AND content_id = $2
               AND (used_at IS NULL OR used_at > now() - interval '30 minutes')
             ORDER BY used_at NULLS LAST, created_at LIMIT 1) RETURNING id`, [viewerId, row.cid || row.id]);
        if (!pass) return res.status(402).json({ code: 'paiement_requis', error: 'Téléchargement sans la marque : paiement demandé.' });
        const ext = extOf(row.storage_url);
        const name = safeName(row.title || 'publication').slice(0, 100) + (ext ? `.${ext}` : '');
        return res.json({ url: await createDownloadUrl(row.storage_url, name), name, marked: false, original: true });
      }
      const marked = VIDEO_KINDS.includes(row.content_type) || AUDIO_KINDS.includes(row.content_type) || row.content_type === 'photo';
      const baseName = safeName(`Eaji - ${row.creator_name} - ${row.title || 'publication'}`).slice(0, 120);
      const tag = `${MARK_VERSION}|${row.creator_name}`;
      if (!marked || !ffmpegPath()) {
        // Pas d'incrustation possible (document, ou ffmpeg absent) : le nom du fichier porte quand même Eaji et l'auteur.
        const ext = extOf(row.storage_url);
        const name = baseName + (ext ? `.${ext}` : '');
        return res.json({ url: await createDownloadUrl(row.storage_url, name), name, marked: false });
      }
      if (row.dl_key && row.dl_mark === tag) {
        const name = `${baseName}.${extOf(row.dl_key) || 'mp4'}`;
        return res.json({ url: await createDownloadUrl(row.dl_key, name), name, marked: true });
      }
      if (Date.now() - (failedAt.get(row.id) || 0) < 10 * 60 * 1000) {
        return res.status(503).json({ error: 'Le téléchargement n\'a pas pu être préparé. Réessaie dans quelques minutes.' });
      }
      startJob(row, tag);
      res.status(202).json({ preparing: true });
    } catch (e) {
      console.error('[Eaji] Téléchargement :', e.message);
      res.status(500).json({ error: 'Téléchargement impossible pour le moment. Réessaie dans un instant.' });
    }
  });
}

module.exports = { register, MIGRATIONS, markAss, downloadTo, run, probe };
