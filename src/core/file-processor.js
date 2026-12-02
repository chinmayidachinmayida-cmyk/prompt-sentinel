import JSZip from 'jszip';
import mammoth from 'mammoth';
import { PDFDocument, rgb } from 'pdf-lib';
import { createWorker } from 'tesseract.js';
import {
  classifyFile,
  MAX_BINARY_FILE_BYTES,
  MAX_TEXT_FILE_BYTES,
  RISK_LEVELS
} from './config.js';
export { classifyFile };
import { analyzeText } from './detector.js';
import { maskPrompt } from './masker.js';

let cachedOcrWorker = null;
let cachedPdfjs = null;

export function resolveLocalAssetUrl(relativePath) {
  const clean = String(relativePath || '').replace(/^\/+/, '');
  if (typeof chrome !== 'undefined' && chrome?.runtime?.getURL) {
    return chrome.runtime.getURL(clean);
  }
  if (typeof window !== 'undefined' && window?.location?.href) {
    return new URL(`/${clean}`, window.location.origin).href;
  }
  return clean;
}

async function getPdfjs() {
  if (cachedPdfjs) return cachedPdfjs;
  const isNodeEnv = typeof window === 'undefined' || typeof document === 'undefined';
  const pdfjs = isNodeEnv
    ? await import('pdfjs-dist/legacy/build/pdf.mjs')
    : await import('pdfjs-dist');
  if (!isNodeEnv && pdfjs.GlobalWorkerOptions) {
    pdfjs.GlobalWorkerOptions.workerSrc = resolveLocalAssetUrl('vendor/pdfjs/pdf.worker.min.mjs');
  }
  cachedPdfjs = pdfjs;
  return pdfjs;
}

async function getOcrWorker() {
  if (cachedOcrWorker) return cachedOcrWorker;
  const workerPromise = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error('Local OCR initialization timed out.'));
    }, 20000);

    createWorker('eng', 1, {
      workerPath: resolveLocalAssetUrl('vendor/tesseract/worker.min.js'),
      corePath: resolveLocalAssetUrl('vendor/tesseract-core'),
      langPath: resolveLocalAssetUrl('vendor/tessdata'),
      workerBlobURL: false,
      cacheMethod: 'none',
      gzip: true,
      errorHandler: (err) => {
        clearTimeout(timer);
        reject(new Error(String(err?.message || err || 'OCR worker error')));
      }
    })
      .then((worker) => {
        clearTimeout(timer);
        resolve(worker);
      })
      .catch((err) => {
        clearTimeout(timer);
        reject(err);
      });
  });

  try {
    cachedOcrWorker = await workerPromise;
    return cachedOcrWorker;
  } catch (err) {
    cachedOcrWorker = null;
    throw err;
  }
}

export function bytesToBase64(uint8) {
  const bytes = uint8 instanceof Uint8Array ? uint8 : new Uint8Array(uint8 || 0);
  if (typeof Buffer !== 'undefined' && typeof window === 'undefined') {
    return Buffer.from(bytes).toString('base64');
  }
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

export function base64ToBytes(base64) {
  if (!base64) return new Uint8Array(0);
  if (typeof Buffer !== 'undefined' && typeof window === 'undefined') {
    return new Uint8Array(Buffer.from(base64, 'base64'));
  }
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

/**
 * Aligns OCR words sequentially against `fullText` so each bounding box maps to
 * exact character offsets [start, end] for overlap matching with `analyzeText`.
 */
export function buildWordBoxesFromOcr(data) {
  const rawText = String(data?.text || '');
  const words = [];
  for (const block of data?.blocks || []) {
    for (const para of block?.paragraphs || []) {
      for (const line of para?.lines || []) {
        for (const w of line?.words || []) {
          const wordText = String(w?.text || '').trim();
          if (wordText && w?.bbox) {
            words.push({ text: wordText, bbox: w.bbox });
          }
        }
      }
    }
  }

  if (words.length === 0) {
    return { text: rawText, wordBoxes: [] };
  }

  const buildJoinedFromWords = () => {
    let cursor = 0;
    const joined = [];
    const mapped = [];
    for (const w of words) {
      const start = cursor;
      const end = start + w.text.length;
      mapped.push({ ...w, start, end });
      joined.push(w.text);
      cursor = end + 1;
    }
    return { text: joined.join(' '), wordBoxes: mapped };
  };

  if (!rawText.trim()) {
    return buildJoinedFromWords();
  }

  let searchFrom = 0;
  const lowerRaw = rawText.toLowerCase();
  const aligned = [];
  for (const w of words) {
    let idx = rawText.indexOf(w.text, searchFrom);
    if (idx < 0) {
      idx = lowerRaw.indexOf(w.text.toLowerCase(), searchFrom);
    }
    if (idx >= 0) {
      aligned.push({ ...w, start: idx, end: idx + w.text.length });
      searchFrom = idx + w.text.length;
    }
  }

  if (aligned.length === 0) {
    return buildJoinedFromWords();
  }

  return { text: rawText, wordBoxes: aligned };
}

/**
 * Finds all bounding boxes whose character offsets overlap any detected sensitive span.
 */
export function findMatchedBoxes(boxes, detections, baseOffset = 0) {
  if (!Array.isArray(boxes) || !Array.isArray(detections) || detections.length === 0) {
    return [];
  }
  const matched = [];
  for (const box of boxes) {
    const absStart = baseOffset + box.start;
    const absEnd = baseOffset + box.end;
    const hitDet = detections.find((det) => det.start < absEnd && det.end > absStart);
    if (hitDet) {
      matched.push({ ...box, matchedDetection: hitDet });
    }
  }
  return matched;
}

async function runOcrOnImageSource(source, deps = {}) {
  if (deps.ocrRunner) {
    return deps.ocrRunner(source);
  }
  const worker = await getOcrWorker();
  const { data } = await Promise.race([
    worker.recognize(source, {}, { text: true, blocks: true }),
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error('Local OCR recognition timed out.')), 20000)
    )
  ]);
  return buildWordBoxesFromOcr(data);
}

export async function extractFromDocx(arrayBuffer) {
  const input =
    typeof window === 'undefined' && typeof Buffer !== 'undefined'
      ? { buffer: Buffer.from(arrayBuffer) }
      : { arrayBuffer };
  const result = await mammoth.extractRawText(input);
  return {
    text: String(result?.value || ''),
    pageCount: 1
  };
}

function escapeXml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function unescapeXml(str) {
  return String(str || '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

/**
 * Replaces sensitive values inside Word XML paragraph (<w:p>) runs without breaking
 * XML schema tags or formatting, seamlessly handling values split across multiple <w:t> tags.
 */
export function redactParagraphXml(pXml, replacements) {
  const wtRegex = /(<w:t\b[^>]*>)([\s\S]*?)(<\/w:t>)/g;
  const tMatches = [];
  let m;
  while ((m = wtRegex.exec(pXml)) !== null) {
    tMatches.push({
      start: m.index,
      end: m.index + m[0].length,
      openTag: m[1],
      rawText: m[2],
      text: unescapeXml(m[2]),
      closeTag: m[3]
    });
  }

  if (tMatches.length === 0) return pXml;

  let combined = '';
  const charMap = [];
  for (let i = 0; i < tMatches.length; i++) {
    const tm = tMatches[i];
    for (let c = 0; c < tm.text.length; c++) {
      charMap.push({ matchIndex: i, charOffset: c });
    }
    combined += tm.text;
  }

  const sorted = [...replacements]
    .filter((r) => r.target && r.target.length > 0)
    .sort((a, b) => b.target.length - a.target.length);

  let searchSpace = combined;
  const spansToReplace = [];
  for (const { target, placeholder } of sorted) {
    let searchIdx = 0;
    while (true) {
      const idx = searchSpace.indexOf(target, searchIdx);
      if (idx === -1) break;
      spansToReplace.push({ start: idx, end: idx + target.length, placeholder });
      searchSpace =
        searchSpace.substring(0, idx) +
        '\0'.repeat(target.length) +
        searchSpace.substring(idx + target.length);
      searchIdx = idx + target.length;
    }
  }

  if (spansToReplace.length === 0) return pXml;

  const tNewTexts = tMatches.map(() => []);
  spansToReplace.sort((a, b) => a.start - b.start);

  let c = 0;
  while (c < combined.length) {
    const activeSpan = spansToReplace.find((s) => c >= s.start && c < s.end);
    if (activeSpan) {
      if (c === activeSpan.start) {
        const { matchIndex } = charMap[c];
        tNewTexts[matchIndex].push(escapeXml(activeSpan.placeholder));
      }
      c = activeSpan.end;
    } else {
      const { matchIndex } = charMap[c];
      tNewTexts[matchIndex].push(escapeXml(combined[c]));
      c++;
    }
  }

  let result = pXml;
  for (let i = tMatches.length - 1; i >= 0; i--) {
    const tm = tMatches[i];
    const newContent = tNewTexts[i].join('');
    const replacementTag = `${tm.openTag}${newContent}${tm.closeTag}`;
    result = result.substring(0, tm.start) + replacementTag + result.substring(tm.end);
  }

  return result;
}

/**
 * Replaces detected sensitive strings directly inside Word document XML parts
 * (document, headers, footers, footnotes, endnotes) and repacks a sanitized .docx binary.
 */
export async function redactDocxToBytes({ buffer, detections = [], mapping = {} }) {
  const zip = await JSZip.loadAsync(buffer);
  const valueToPlaceholder = new Map();
  for (const [k, v] of Object.entries(mapping || {})) {
    if (k.startsWith('[') && k.endsWith(']')) {
      valueToPlaceholder.set(v, k);
    } else {
      valueToPlaceholder.set(k, v);
    }
  }

  const replacements = detections
    .filter((d) => d && d.value)
    .map((d) => ({
      target: d.value,
      placeholder: valueToPlaceholder.get(d.value) || `[${d.category || 'REDACTED'}_REDACTED]`
    }));

  if (replacements.length === 0) {
    const bytes = await zip.generateAsync({ type: 'uint8array' });
    return {
      bytes,
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      redactedBoxCount: 0
    };
  }

  const xmlPattern = /^word\/(document|header\d*|footer\d*|footnotes|endnotes)\.xml$/;
  let totalReplaced = 0;

  for (const [relativePath, file] of Object.entries(zip.files)) {
    if (xmlPattern.test(relativePath) && !file.dir) {
      const xml = await file.async('text');
      const pRegex = /(<w:p\b[^>]*>)([\s\S]*?)(<\/w:p>)/g;
      let count = 0;
      const updatedXml = xml.replace(pRegex, (fullMatch) => {
        const replaced = redactParagraphXml(fullMatch, replacements);
        if (replaced !== fullMatch) count++;
        return replaced;
      });

      const strayRegex = /(<w:t\b[^>]*>)([\s\S]*?)(<\/w:t>)/g;
      const finalXml = updatedXml.replace(strayRegex, (full, open, content, close) => {
        let unesc = unescapeXml(content);
        let changed = false;
        for (const { target, placeholder } of replacements) {
          if (unesc.includes(target)) {
            unesc = unesc.replaceAll(target, placeholder);
            changed = true;
          }
        }
        return changed ? `${open}${escapeXml(unesc)}${close}` : full;
      });

      if (finalXml !== xml) {
        zip.file(relativePath, finalXml);
        totalReplaced += count || 1;
      }
    }
  }

  const outBytes = await zip.generateAsync({
    type: 'uint8array',
    compression: 'DEFLATE',
    compressionOptions: { level: 6 }
  });

  return {
    bytes: outBytes,
    mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    redactedBoxCount: totalReplaced
  };
}

async function loadPdfDocument(pdfjs, bytes, deps = {}) {
  const isNodeEnv = typeof window === 'undefined' || typeof document === 'undefined';
  const baseOpts = {
    isEvalSupported: false,
    useWorkerFetch: false,
    verbosity: pdfjs.VerbosityLevel?.ERRORS ?? 0,
    ...(isNodeEnv ? { disableWorker: true } : {})
  };
  try {
    return await Promise.race([
      pdfjs.getDocument({ ...baseOpts, data: bytes }).promise,
      ...(!isNodeEnv && !deps.pdfjs
        ? [
            new Promise((_, reject) =>
              setTimeout(() => reject(new Error('PDF_WORKER_TIMEOUT')), 5000)
            )
          ]
        : [])
    ]);
  } catch (err) {
    if (!isNodeEnv && !deps.pdfjs && !globalThis.pdfjsWorker) {
      const workerMod = await import(/* @vite-ignore */ resolveLocalAssetUrl('vendor/pdfjs/pdf.worker.min.mjs'));
      globalThis.pdfjsWorker = workerMod;
      return await pdfjs.getDocument({ ...baseOpts, data: new Uint8Array(bytes).slice() }).promise;
    }
    throw err;
  }
}

export async function extractFromPdf(arrayBuffer, deps = {}) {
  const pdfjs = deps.pdfjs || (await getPdfjs());
  // Clone bytes before passing to PDF.js because worker transfer detaches the input ArrayBuffer
  const clonedBytes = new Uint8Array(arrayBuffer).slice();
  const pdfDoc = await loadPdfDocument(pdfjs, clonedBytes, deps);

  let combinedText = '';
  const pageInfos = [];
  const canRenderCanvas = typeof document !== 'undefined';

  for (let pageNumber = 1; pageNumber <= pdfDoc.numPages; pageNumber++) {
    const page = await pdfDoc.getPage(pageNumber);
    const viewport1x = page.getViewport({ scale: 1 });
    const textContent = await page.getTextContent();
    const charStart = combinedText.length;

    let pageText = '';
    const textBoxes = [];
    let prevY = null;

    for (const item of textContent.items || []) {
      const str = String(item?.str || '');
      if (!str) continue;

      const tx = pdfjs.Util.transform(viewport1x.transform, item.transform);
      const curY = tx[5];
      if (pageText.length > 0) {
        if (prevY !== null && Math.abs(curY - prevY) > 4) {
          pageText += '\n';
        } else if (!pageText.endsWith(' ') && !pageText.endsWith('\n')) {
          pageText += ' ';
        }
      }

      const itemStart = pageText.length;
      pageText += str;
      const itemEnd = pageText.length;
      prevY = curY;

      const fontHeight = Math.hypot(tx[2], tx[3]) || item.height || 12;
      const width = Math.max(4, item.width || str.length * fontHeight * 0.5);
      textBoxes.push({
        text: str,
        start: itemStart,
        end: itemEnd,
        bbox: {
          x0: tx[4],
          y0: curY - fontHeight * 0.85,
          x1: tx[4] + width,
          y1: curY + fontHeight * 0.25
        }
      });
    }

    let ocrWordBoxes = [];
    let isScanned = false;
    const maxOcrPages = 3;
    const ocrPagesUsed = pageInfos.filter((p) => p.isScanned).length;

    // Fallback to local OCR when PDF page contains no selectable text (bounded to avoid timeouts)
    if (pageText.trim().length < 5 && ocrPagesUsed < maxOcrPages && (canRenderCanvas || deps.ocrRunner)) {
      isScanned = true;
      if (canRenderCanvas) {
        try {
          const ocrScale = 1.5;
          const ocrViewport = page.getViewport({ scale: ocrScale });
          const canvas = document.createElement('canvas');
          canvas.width = Math.ceil(ocrViewport.width);
          canvas.height = Math.ceil(ocrViewport.height);
          const ctx = canvas.getContext('2d');
          await page.render({ canvas, canvasContext: ctx, viewport: ocrViewport }).promise;
          const ocr = await runOcrOnImageSource(canvas, deps);
          pageText = ocr.text;
          ocrWordBoxes = ocr.wordBoxes.map((wb) => ({
            ...wb,
            bbox: {
              x0: wb.bbox.x0 / ocrScale,
              y0: wb.bbox.y0 / ocrScale,
              x1: wb.bbox.x1 / ocrScale,
              y1: wb.bbox.y1 / ocrScale
            }
          }));
        } catch (ocrErr) {
          console.warn('[PROMPT SENTINEL] PDF page OCR fallback skipped:', ocrErr);
        }
      }
    }

    const charEnd = charStart + pageText.length;
    pageInfos.push({
      pageIndex: pageNumber - 1,
      width: viewport1x.width,
      height: viewport1x.height,
      charStart,
      charEnd,
      textBoxes,
      ocrWordBoxes,
      isScanned
    });

    combinedText += pageText;
    if (pageNumber < pdfDoc.numPages) {
      combinedText += '\n\n';
    }
  }

  return {
    text: combinedText,
    pageCount: pdfDoc.numPages,
    pageInfos,
    pdfDoc
  };
}

export async function detectFacesInImage(imgSource, width = 0, height = 0, deps = {}) {
  if (deps.faceRunner) {
    return deps.faceRunner(imgSource, width, height);
  }

  // 1. Browser Shape Detection API (window.FaceDetector)
  if (typeof window !== 'undefined' && typeof window.FaceDetector === 'function') {
    try {
      const detector = new window.FaceDetector({ fastMode: true, maxDetectedFaces: 5 });
      const faces = await detector.detect(imgSource);
      if (faces && faces.length > 0) {
        return faces.map((f) => ({
          x0: Math.round(f.boundingBox.x),
          y0: Math.round(f.boundingBox.y),
          x1: Math.round(f.boundingBox.x + f.boundingBox.width),
          y1: Math.round(f.boundingBox.y + f.boundingBox.height),
          width: Math.round(f.boundingBox.width),
          height: Math.round(f.boundingBox.height),
          source: 'Native FaceDetector'
        }));
      }
    } catch {
      // Fall through to canvas-based portrait heuristic
    }
  }

  // 2. High-speed portrait photo / ID card face detector
  // In ID documents (Driver's License, Aadhaar, PAN, Passport, badges),
  // photos are located in a rectangular window with human skin tones and facial contrast.
  if (typeof document !== 'undefined' && width >= 60 && height >= 60) {
    try {
      const sampleCanvas = document.createElement('canvas');
      const scale = Math.min(1, 320 / Math.max(width, height));
      sampleCanvas.width = Math.max(10, Math.round(width * scale));
      sampleCanvas.height = Math.max(10, Math.round(height * scale));
      const sCtx = sampleCanvas.getContext('2d');
      sCtx.drawImage(imgSource, 0, 0, sampleCanvas.width, sampleCanvas.height);
      const sData = sCtx.getImageData(0, 0, sampleCanvas.width, sampleCanvas.height);
      const pixels = sData.data;

      const isSkin = (r, g, b) => {
        return (
          r > 70 &&
          g > 35 &&
          b > 20 &&
          r > g &&
          r > b &&
          r - g >= 8 &&
          Math.max(r, g, b) - Math.min(r, g, b) > 10
        );
      };

      const blockSize = 8;
      const cols = Math.floor(sampleCanvas.width / blockSize);
      const rows = Math.floor(sampleCanvas.height / blockSize);
      const skinGrid = new Uint8Array(cols * rows);

      for (let ry = 0; ry < rows; ry++) {
        for (let cx = 0; cx < cols; cx++) {
          let skinCount = 0;
          for (let py = 0; py < blockSize; py += 2) {
            for (let px = 0; px < blockSize; px += 2) {
              const idx = ((ry * blockSize + py) * sampleCanvas.width + (cx * blockSize + px)) * 4;
              if (isSkin(pixels[idx], pixels[idx + 1], pixels[idx + 2])) {
                skinCount++;
              }
            }
          }
          if (skinCount >= 6) {
            skinGrid[ry * cols + cx] = 1;
          }
        }
      }

      let minX = cols, maxX = -1, minY = rows, maxY = -1, totalSkinBlocks = 0;
      for (let ry = 0; ry < rows; ry++) {
        for (let cx = 0; cx < cols; cx++) {
          if (skinGrid[ry * cols + cx]) {
            totalSkinBlocks++;
            minX = Math.min(minX, cx);
            maxX = Math.max(maxX, cx);
            minY = Math.min(minY, ry);
            maxY = Math.max(maxY, ry);
          }
        }
      }

      if (totalSkinBlocks >= 10 && maxX > minX && maxY > minY) {
        const clusterW = (maxX - minX + 1) * blockSize;
        const clusterH = (maxY - minY + 1) * blockSize;
        const aspect = clusterW / clusterH;
        if (aspect >= 0.5 && aspect <= 1.6 && clusterW >= 20 && clusterH >= 24) {
          const invScale = 1 / scale;
          return [
            {
              x0: Math.round(minX * blockSize * invScale),
              y0: Math.round(minY * blockSize * invScale),
              x1: Math.round((maxX + 1) * blockSize * invScale),
              y1: Math.round((maxY + 1) * blockSize * invScale),
              width: Math.round(clusterW * invScale),
              height: Math.round(clusterH * invScale),
              source: 'Visual Face Analysis'
            }
          ];
        }
      }
    } catch {
      // Ignore sampling failure
    }
  }

  return [];
}

export function blurFaceRegion(ctx, bbox) {
  const x0 = Math.max(0, Math.floor(bbox.x0));
  const y0 = Math.max(0, Math.floor(bbox.y0));
  const x1 = Math.min(ctx.canvas.width, Math.ceil(bbox.x1));
  const y1 = Math.min(ctx.canvas.height, Math.ceil(bbox.y1));
  const w = x1 - x0;
  const h = y1 - y0;
  if (w <= 4 || h <= 4) return;

  try {
    const pixelSize = Math.max(6, Math.floor(Math.min(w, h) / 10));
    const imgData = ctx.getImageData(x0, y0, w, h);
    const data = imgData.data;

    for (let py = 0; py < h; py += pixelSize) {
      for (let px = 0; px < w; px += pixelSize) {
        let r = 0, g = 0, b = 0, count = 0;
        const blockW = Math.min(pixelSize, w - px);
        const blockH = Math.min(pixelSize, h - py);

        for (let by = 0; by < blockH; by++) {
          for (let bx = 0; bx < blockW; bx++) {
            const idx = ((py + by) * w + (px + bx)) * 4;
            r += data[idx];
            g += data[idx + 1];
            b += data[idx + 2];
            count++;
          }
        }
        r = Math.floor(r / count);
        g = Math.floor(g / count);
        b = Math.floor(b / count);

        for (let by = 0; by < blockH; by++) {
          for (let bx = 0; bx < blockW; bx++) {
            const idx = ((py + by) * w + (px + bx)) * 4;
            data[idx] = r;
            data[idx + 1] = g;
            data[idx + 2] = b;
          }
        }
      }
    }
    ctx.putImageData(imgData, x0, y0);
  } catch {
    ctx.fillStyle = 'rgba(120, 120, 120, 0.95)';
    ctx.fillRect(x0, y0, w, h);
  }
}

export async function extractFromImage(buffer, mimeType = 'image/png', deps = {}) {
  const cloned = new Uint8Array(buffer).slice();
  const source =
    typeof Blob !== 'undefined'
      ? new Blob([cloned], { type: mimeType || 'image/png' })
      : cloned;
  const { text, wordBoxes } = await runOcrOnImageSource(source, deps);

  let faces = [];
  if (deps.detectFaces !== false && (typeof createImageBitmap === 'function' || typeof Image !== 'undefined' || deps.faceRunner)) {
    try {
      if (deps.faceRunner) {
        faces = await deps.faceRunner(source, 100, 100);
      } else if (typeof Blob !== 'undefined' && typeof createImageBitmap === 'function') {
        const bm = await createImageBitmap(new Blob([cloned], { type: mimeType || 'image/png' }));
        faces = await detectFacesInImage(bm, bm.width, bm.height, deps);
        bm.close?.();
      }
    } catch (faceErr) {
      console.warn('[PROMPT SENTINEL] Visual face detection skipped:', faceErr);
    }
  }

  return { text, wordBoxes, faces };
}

function paintRedactionBox(ctx, bbox, scale = 1, label = '') {
  const pad = 2 * scale;
  const x = Math.max(0, bbox.x0 * scale - pad);
  const y = Math.max(0, bbox.y0 * scale - pad);
  const w = Math.max(4, (bbox.x1 - bbox.x0) * scale + pad * 2);
  const h = Math.max(4, (bbox.y1 - bbox.y0) * scale + pad * 2);
  ctx.fillStyle = '#000000';
  ctx.fillRect(x, y, w, h);

  if (label && h >= 12 * scale && w >= 28 * scale) {
    ctx.save();
    ctx.beginPath();
    ctx.rect(x + 2, y, Math.max(0, w - 4), h);
    ctx.clip();
    const fontSize = Math.max(9, Math.min(14, Math.floor(h * 0.65)));
    ctx.font = `bold ${fontSize}px sans-serif`;
    ctx.fillStyle = '#ffffff';
    ctx.textBaseline = 'middle';
    ctx.fillText(label, x + 3, y + h / 2);
    ctx.restore();
  }
}

/**
 * Blacks out OCR bounding boxes matching detected entities on an image and
 * exports a scrubbed PNG/JPEG/WEBP byte array.
 */
export async function redactImageToBytes({ buffer, mimeType = 'image/png', wordBoxes = [], detections = [], faces = [], mapping = {} }) {
  if (typeof document === 'undefined' || typeof Blob === 'undefined') {
    return null;
  }
  const matched = findMatchedBoxes(wordBoxes, detections, 0);
  const faceBoxes = Array.isArray(faces) && faces.length > 0
    ? faces
    : (detections || []).filter((d) => d.category === 'FACE' && d.bbox).map((d) => d.bbox);

  if (matched.length === 0 && faceBoxes.length === 0) return null;

  const reverseMap = new Map();
  for (const [placeholder, original] of Object.entries(mapping || {})) {
    reverseMap.set(original, placeholder);
  }

  const blob = new Blob([buffer], { type: mimeType || 'image/png' });
  let bitmap = null;
  let imgUrl = null;

  try {
    let imgSource = null;
    let width = 0;
    let height = 0;

    if (typeof createImageBitmap === 'function') {
      bitmap = await createImageBitmap(blob);
      imgSource = bitmap;
      width = bitmap.width;
      height = bitmap.height;
    } else {
      imgUrl = URL.createObjectURL(blob);
      const img = await new Promise((resolve, reject) => {
        const el = new Image();
        el.onload = () => resolve(el);
        el.onerror = () => reject(new Error('Failed to decode image for redaction'));
        el.src = imgUrl;
      });
      imgSource = img;
      width = img.naturalWidth || img.width;
      height = img.height;
    }

    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(imgSource, 0, 0);

    for (const box of matched) {
      const placeholder = box.matchedDetection?.value ? reverseMap.get(box.matchedDetection.value) || '[MASKED]' : '[MASKED]';
      paintRedactionBox(ctx, box.bbox, 1, placeholder);
    }

    for (const face of faceBoxes) {
      blurFaceRegion(ctx, face);
    }

    const outMime = mimeType === 'image/jpeg' || mimeType === 'image/webp' ? mimeType : 'image/png';
    const outBlob = await new Promise((resolve) => canvas.toBlob(resolve, outMime, 0.94));
    if (!outBlob) return null;
    const outBuf = await outBlob.arrayBuffer();
    return {
      bytes: new Uint8Array(outBuf),
      mimeType: outMime,
      redactedBoxCount: matched.length + faceBoxes.length
    };
  } finally {
    bitmap?.close?.();
    if (imgUrl) URL.revokeObjectURL(imgUrl);
  }
}

export async function redactPdfDirectVector(buffer, pageInfos, detections) {
  const directPdf = await PDFDocument.load(new Uint8Array(buffer).slice());
  let directCount = 0;
  for (const info of pageInfos) {
    const pageDetections = detections.filter(
      (det) => det.start < info.charEnd && det.end > info.charStart
    );
    if (pageDetections.length === 0) continue;
    const page = directPdf.getPage(info.pageIndex);
    const pageHeight = page.getHeight();
    const boxesToMask = [
      ...findMatchedBoxes(info.textBoxes, pageDetections, info.charStart),
      ...findMatchedBoxes(info.ocrWordBoxes, pageDetections, info.charStart)
    ];
    if (boxesToMask.length > 0) {
      for (const box of boxesToMask) {
        const x = Math.max(0, box.bbox.x0 - 2);
        const y = Math.max(0, pageHeight - box.bbox.y1 - 2);
        const width = Math.max(4, box.bbox.x1 - box.bbox.x0 + 4);
        const height = Math.max(4, box.bbox.y1 - box.bbox.y0 + 4);
        page.drawRectangle({
          x,
          y,
          width,
          height,
          color: rgb(0, 0, 0)
        });
        directCount += 1;
      }
    } else {
      // Fallback: draw full page body rectangle
      page.drawRectangle({
        x: 0,
        y: 0,
        width: page.getWidth(),
        height: pageHeight,
        color: rgb(0, 0, 0)
      });
      directCount += 1;
    }
  }
  const outBytes = await directPdf.save();
  return {
    bytes: new Uint8Array(outBytes),
    mimeType: 'application/pdf',
    redactedBoxCount: directCount
  };
}

/**
 * Generates a redacted PDF where every page containing sensitive data is scrubbed.
 * For selectable text PDFs, fast direct vector redaction via pdf-lib is used (instant, < 50ms).
 * For scanned image pages, canvas rasterization is applied with instant vector recovery if budget is exceeded.
 */
export async function redactPdfToBytes({ buffer, pageInfos = [], detections = [], pdfDoc: existingPdfDoc = null, deps = {} }) {
  const hasScannedPages = pageInfos.some((p) => p.isScanned);
  if (typeof document === 'undefined' || !hasScannedPages) {
    return await redactPdfDirectVector(buffer, pageInfos, detections);
  }
  try {
    const pdfjs = deps.pdfjs || (await getPdfjs());
    const srcPdfJs =
      existingPdfDoc || (await loadPdfDocument(pdfjs, new Uint8Array(buffer).slice(), deps));

    const pagesWithDetections = new Set(
      pageInfos
        .filter((info) => detections.some((det) => det.start < info.charEnd && det.end > info.charStart))
        .map((info) => info.pageIndex)
    );
    const needsCopyPages = pagesWithDetections.size < pageInfos.length;
    const srcPdfLib = needsCopyPages ? await PDFDocument.load(new Uint8Array(buffer).slice()) : null;
    const outPdf = await PDFDocument.create();
    const renderScale = 1.5;
    let redactedCount = 0;

    for (const info of pageInfos) {
      const pageDetections = detections.filter(
        (det) => det.start < info.charEnd && det.end > info.charStart
      );

      if (pageDetections.length === 0 && srcPdfLib) {
        const [copied] = await outPdf.copyPages(srcPdfLib, [info.pageIndex]);
        outPdf.addPage(copied);
        continue;
      }

      const boxesToMask = [
        ...findMatchedBoxes(info.textBoxes, pageDetections, info.charStart),
        ...findMatchedBoxes(info.ocrWordBoxes, pageDetections, info.charStart)
      ];

      const page = await srcPdfJs.getPage(info.pageIndex + 1);
      const viewport = page.getViewport({ scale: renderScale });
      const canvas = document.createElement('canvas');
      canvas.width = Math.ceil(viewport.width);
      canvas.height = Math.ceil(viewport.height);
      const ctx = canvas.getContext('2d');
      // White background so JPEG encoding never renders transparent PDF pages as black
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      await page.render({ canvas, canvasContext: ctx, viewport }).promise;

      if (boxesToMask.length > 0) {
        for (const box of boxesToMask) {
          paintRedactionBox(ctx, box.bbox, renderScale);
          redactedCount += 1;
        }
      } else {
        // Fallback: if page had detections without precise boxes, redact full page body
        ctx.fillStyle = '#000000';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        redactedCount += 1;
      }

      // Encode flattened page as compact JPEG (5-10x smaller than PNG over extension IPC)
      const jpgBlob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.85));
      let embeddedImg;
      if (jpgBlob) {
        const jpgBytes = new Uint8Array(await jpgBlob.arrayBuffer());
        embeddedImg = await outPdf.embedJpg(jpgBytes);
      } else {
        const pngBlob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
        if (!pngBlob) {
          throw new Error('Failed to encode redacted PDF page');
        }
        const pngBytes = new Uint8Array(await pngBlob.arrayBuffer());
        embeddedImg = await outPdf.embedPng(pngBytes);
      }
      const newPage = outPdf.addPage([info.width, info.height]);
      newPage.drawImage(embeddedImg, {
        x: 0,
        y: 0,
        width: info.width,
        height: info.height
      });
    }

    const outBytes = await outPdf.save();
    return {
      bytes: new Uint8Array(outBytes),
      mimeType: 'application/pdf',
      redactedBoxCount: redactedCount
    };
  } catch (canvasErr) {
    console.warn('[PROMPT SENTINEL] Canvas PDF redaction failed; falling back to direct vector redaction:', canvasErr);
    return await redactPdfDirectVector(buffer, pageInfos, detections);
  }
}

/**
 * End-to-end local file screening, masking, and binary redaction pipeline.
 */
export async function processUploadedFile(
  { name, type = '', size = 0, buffer, text: preloadedText = null },
  settings,
  existingMapping = {},
  deps = {}
) {
  const kind = classifyFile(name, type);

  if (kind === 'legacy-doc') {
    return {
      ok: false,
      kind,
      name,
      warning: `Legacy binary .doc files ("${name}") cannot be parsed safely in-browser. Convert to .docx or .pdf, or paste the text directly.`
    };
  }

  if (kind === 'unsupported') {
    return { ok: false, kind, name, skipped: true };
  }

  const maxBytes = kind === 'text' ? MAX_TEXT_FILE_BYTES : MAX_BINARY_FILE_BYTES;
  const byteLength = size || buffer?.byteLength || 0;
  if (byteLength > maxBytes) {
    const mbLimit = Math.round(maxBytes / (1024 * 1024));
    return {
      ok: false,
      kind,
      name,
      warning: `File "${name}" exceeds the ${mbLimit} MB local screening limit.`
    };
  }

  let extractedText = '';
  let pdfData = null;
  let imageData = null;

  if (kind === 'text') {
    if (typeof preloadedText === 'string') {
      extractedText = preloadedText;
    } else if (buffer) {
      extractedText = new TextDecoder('utf-8').decode(new Uint8Array(buffer));
    }
  } else if (kind === 'docx') {
    const res = await extractFromDocx(buffer);
    extractedText = res.text;
  } else if (kind === 'pdf') {
    pdfData = await extractFromPdf(buffer, deps);
    extractedText = pdfData.text;
  } else if (kind === 'image') {
    imageData = await extractFromImage(buffer, type, deps);
    extractedText = imageData.text;
  }

  const analysis = analyzeText(extractedText, settings);
  if (kind === 'image' && imageData?.faces?.length > 0 && settings?.detectors?.faces !== false) {
    for (const face of imageData.faces) {
      analysis.detections.push({
        category: 'FACE',
        categoryLabel: 'Human Face / Photo ID',
        value: 'Face Photo',
        risk: RISK_LEVELS.HIGH,
        source: face.source || 'Visual Face Analysis',
        start: 0,
        end: 0,
        priority: 35,
        bbox: face
      });
    }
    if (!analysis.categories.includes('FACE')) {
      analysis.categories.push('FACE');
    }
    const rank = { None: 0, Low: 1, Medium: 2, High: 3 };
    if ((rank[analysis.riskLevel] || 0) < rank[RISK_LEVELS.HIGH]) {
      analysis.riskLevel = RISK_LEVELS.HIGH;
    }
    analysis.riskScore = Math.max(analysis.riskScore, 80);
    analysis.recommendedAction = settings?.riskPolicies?.[analysis.riskLevel] || 'Block';
  }

  if (analysis.detections.length === 0) {
    return {
      ok: true,
      kind,
      name,
      extractedText,
      analysis,
      sanitizedText: extractedText,
      mapping: { ...existingMapping },
      replacedCount: 0,
      redactedBytes: null,
      redactedMimeType: null,
      redactedName: null
    };
  }

  const { sanitizedText, mapping, replacedCount } = maskPrompt(
    extractedText,
    analysis.detections,
    existingMapping
  );

  let redactedResult = null;
  if (kind === 'docx') {
    try {
      redactedResult = await redactDocxToBytes({
        buffer,
        detections: analysis.detections,
        mapping
      });
    } catch (docxErr) {
      console.warn('[PROMPT SENTINEL] DOCX binary redaction failed; falling back to masked text:', docxErr);
    }
  } else if (kind === 'image' && imageData) {
    redactedResult = await redactImageToBytes({
      buffer,
      mimeType: type,
      wordBoxes: imageData.wordBoxes,
      detections: analysis.detections,
      faces: imageData.faces || [],
      mapping
    });
  } else if (kind === 'pdf' && pdfData) {
    try {
      await pdfData.pdfDoc?.destroy?.();
    } catch {
      // Ignore pdfDoc cleanup errors
    }
  }

  return {
    ok: true,
    kind,
    name,
    extractedText,
    analysis,
    sanitizedText,
    mapping,
    replacedCount,
    redactedBytes: redactedResult?.bytes || null,
    redactedMimeType: redactedResult?.mimeType || null,
    redactedName: redactedResult ? `redacted-${name}` : null
  };
}
