import { base64ToBytes, bytesToBase64, processUploadedFile } from '../core/file-processor.js';
import { getSettings } from '../core/storage.js';

/**
 * Offscreen document message handler for Chrome MV3.
 * Executes local PDF parsing, DOCX extraction, Tesseract WASM OCR, and canvas
 * redaction under the extension's own CSP rather than host AI site CSPs.
 */
export function registerOffscreenListener(chromeApi = typeof chrome !== 'undefined' ? chrome : null, processor = processUploadedFile) {
  if (!chromeApi?.runtime?.onMessage) return;

  chromeApi.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message?.type === 'PS_OFFSCREEN_PING') {
      sendResponse({ ok: true });
      return false;
    }

    if (message?.type !== 'PS_OFFSCREEN_PROCESS_FILE') {
      // Do not intercept messages meant for the service worker
      return false;
    }

    (async () => {
      try {
        const { file, settings: providedSettings, existingMapping = {} } = message.payload || {};
        const settings = providedSettings || (await getSettings());
        const bytes = file?.bytesBase64
          ? base64ToBytes(file.bytesBase64)
          : Array.isArray(file?.bytes)
            ? new Uint8Array(file.bytes)
            : file?.bytes instanceof Uint8Array
              ? file.bytes
              : new Uint8Array(0);

        const result = await Promise.race([
          processor(
            {
              name: file?.name || 'upload',
              type: file?.type || '',
              size: file?.size ?? bytes.byteLength,
              buffer: bytes.buffer
            },
            settings,
            existingMapping
          ),
          new Promise((_, reject) =>
            setTimeout(() => reject(new Error('Offscreen file extraction timed out after 30s.')), 30000)
          )
        ]);

        sendResponse({
          ...result,
          redactedBytes: null,
          redactedBytesBase64: result.redactedBytes ? bytesToBase64(result.redactedBytes) : null
        });
      } catch (err) {
        sendResponse({
          ok: false,
          error: String(err?.message || err)
        });
      }
    })();

    return true;
  });
}

if (typeof chrome !== 'undefined' && chrome?.runtime?.onMessage) {
  registerOffscreenListener(chrome);
}
