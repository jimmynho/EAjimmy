/* Détecteur de nudité d'Eaji (fil séparé, pour ne jamais ralentir le reste du serveur).
 * Il ne juge pas une tenue : il cherche seulement des seins de femme nus ou des parties génitales visibles.
 * Modèle : NudeNet 320n (notAI-tech), voir nudite-LICENCE.txt. */
const { parentPort, workerData } = require('worker_threads');
const ort = require('onnxruntime-node');
const jpeg = require('jpeg-js');
const SIZE = 320;
const CLASSES = ['sexe_couvert', 'visage_f', 'fesses_nues', 'sein_nu', 'sexe_f_nu', 'torse_h_nu', 'anus_nu', 'pieds_nus', 'ventre_couvert', 'pieds_couverts',
  'aisselles_couvertes', 'aisselles_nues', 'visage_h', 'ventre_nu', 'sexe_h_nu', 'anus_couvert', 'sein_couvert', 'fesses_couvertes'];
let session = null;
const load = () => session || (session = ort.InferenceSession.create(workerData.model, { intraOpNumThreads: 1, interOpNumThreads: 1, executionMode: 'sequential' }));

// Image → carré de 320 × 320 (le reste en noir), couleurs entre 0 et 1.
function tensorOf(buf) {
  const im = jpeg.decode(buf, { useTArray: true, formatAsRGBA: false, maxResolutionInMP: 12, maxMemoryUsageInMB: 96 });
  const { width: w, height: h, data: d } = im, max = Math.max(w, h), k = max / SIZE, out = new Float32Array(3 * SIZE * SIZE), n = SIZE * SIZE;
  for (let y = 0; y < SIZE; y++) {
    const y0 = Math.floor(y * k), y1 = Math.max(y0 + 1, Math.floor((y + 1) * k));
    if (y0 >= h) break;
    for (let x = 0; x < SIZE; x++) {
      const x0 = Math.floor(x * k), x1 = Math.max(x0 + 1, Math.floor((x + 1) * k));
      if (x0 >= w) break;
      let r = 0, g = 0, b = 0, c = 0;
      for (let j = y0; j < Math.min(y1, h); j++) for (let i = x0; i < Math.min(x1, w); i++) { const o = (j * w + i) * 3; r += d[o]; g += d[o + 1]; b += d[o + 2]; c++; }
      const p = y * SIZE + x; out[p] = r / c / 255; out[p + n] = g / c / 255; out[p + 2 * n] = b / c / 255;
    }
  }
  return new ort.Tensor('float32', out, [1, 3, SIZE, SIZE]);
}
// Meilleure note de chaque partie du corps. Comme dans le modèle d'origine : chaque zone compte seulement pour la partie la plus probable
// (un sein couvert ne compte jamais comme un sein nu).
async function look(buf) {
  const s = await load();
  const o = (await s.run({ [s.inputNames[0]]: tensorOf(buf) }))[s.outputNames[0]];
  const [, rows, n] = o.dims, v = o.data, best = {};
  for (let i = 0; i < n; i++) {
    let c = -1, m = 0.2;
    for (let j = 4; j < rows; j++) if (v[j * n + i] > m) { m = v[j * n + i]; c = j - 4; }
    if (c >= 0) { const name = CLASSES[c]; if (!(best[name] >= m)) best[name] = m; }
  }
  return best;
}
parentPort.on('message', async ({ id, images }) => {
  const parts = [];
  try { for (const b of images) parts.push(await look(Buffer.from(b)).catch(() => null)); parentPort.postMessage({ id, parts }); }
  catch (e) { parentPort.postMessage({ id, error: e.message }); }
});
