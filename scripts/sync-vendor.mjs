import { cpSync, existsSync, mkdirSync, readdirSync } from 'fs';
import { dirname, resolve } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = resolve(__dirname, '..');

/**
 * Copies local PDF.js worker, Tesseract worker/WASM cores, and English
 * traineddata into `public/vendor/` so both Vite dev and MV3 `dist/` run
 * 100% locally with zero external CDN requests.
 */
export function ensureVendorAssets(targetVendorDir = resolve(rootDir, 'public', 'vendor')) {
  const pdfjsDir = resolve(targetVendorDir, 'pdfjs');
  const tessWorkerDir = resolve(targetVendorDir, 'tesseract');
  const tessCoreDir = resolve(targetVendorDir, 'tesseract-core');
  const tessDataDir = resolve(targetVendorDir, 'tessdata');

  mkdirSync(pdfjsDir, { recursive: true });
  mkdirSync(tessWorkerDir, { recursive: true });
  mkdirSync(tessCoreDir, { recursive: true });
  mkdirSync(tessDataDir, { recursive: true });

  const copyIfPresent = (src, dest) => {
    if (existsSync(src)) {
      cpSync(src, dest);
    }
  };

  // 1. PDF.js worker
  copyIfPresent(
    resolve(rootDir, 'node_modules/pdfjs-dist/build/pdf.worker.min.mjs'),
    resolve(pdfjsDir, 'pdf.worker.min.mjs')
  );

  // 2. Tesseract.js worker
  copyIfPresent(
    resolve(rootDir, 'node_modules/tesseract.js/dist/worker.min.js'),
    resolve(tessWorkerDir, 'worker.min.js')
  );

  // 3. Tesseract.js-core LSTM WASM & JS loaders
  const coreSrcDir = resolve(rootDir, 'node_modules/tesseract.js-core');
  if (existsSync(coreSrcDir)) {
    for (const file of readdirSync(coreSrcDir)) {
      if (file.includes('lstm') && (file.endsWith('.wasm') || file.endsWith('.wasm.js'))) {
        cpSync(resolve(coreSrcDir, file), resolve(tessCoreDir, file));
      }
    }
  }

  // 4. English traineddata (prefer LSTM-only compact model)
  const bestIntEng = resolve(rootDir, 'node_modules/@tesseract.js-data/eng/4.0.0_best_int/eng.traineddata.gz');
  const defaultEng = resolve(rootDir, 'node_modules/@tesseract.js-data/eng/4.0.0/eng.traineddata.gz');
  copyIfPresent(existsSync(bestIntEng) ? bestIntEng : defaultEng, resolve(tessDataDir, 'eng.traineddata.gz'));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  ensureVendorAssets();
  console.log('Synced local vendor assets to public/vendor/.');
}
