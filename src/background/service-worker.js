import { getSettings, recordProtectionEvent } from '../core/storage.js';

const SESSION_KEY_PREFIX = 'ps_tab_map_';

/**
 * Creates the background controller with injectable chrome APIs for testability.
 * Stores original placeholder mappings strictly in RAM (in-memory Map +
 * chrome.storage.session so mappings survive MV3 service worker sleep
 * without ever being written to disk).
 */
export function createBackgroundController(chromeApi) {
  const tabMappings = new Map();
  let creatingOffscreenPromise = null;

  async function ensureOffscreenDocument() {
    if (!chromeApi?.offscreen?.createDocument) {
      throw new Error('Chrome offscreen API unavailable');
    }

    const offscreenUrl = chromeApi.runtime?.getURL?.('offscreen.html') || 'offscreen.html';
    let exists = false;
    if (typeof chromeApi.offscreen.hasDocument === 'function') {
      exists = await chromeApi.offscreen.hasDocument();
    } else if (typeof chromeApi.runtime?.getContexts === 'function') {
      const contexts = await chromeApi.runtime.getContexts({
        contextTypes: ['OFFSCREEN_DOCUMENT'],
        documentUrls: [offscreenUrl]
      });
      exists = contexts.length > 0;
    }

    if (exists) {
      try {
        const pong = await chromeApi.runtime.sendMessage({ type: 'PS_OFFSCREEN_PING' });
        if (pong?.ok) return;
      } catch {
        // Stale or unresponsive offscreen document; close and recreate below
      }
      if (typeof chromeApi.offscreen.closeDocument === 'function') {
        await chromeApi.offscreen.closeDocument().catch(() => {});
      }
    }

    if (!creatingOffscreenPromise) {
      creatingOffscreenPromise = chromeApi.offscreen
        .createDocument({
          url: 'offscreen.html',
          reasons: ['WORKERS', 'BLOBS'],
          justification: 'Run local PDF parsing and Tesseract OCR workers outside host page CSP.'
        })
        .catch((err) => {
          const msg = String(err?.message || err);
          if (!msg.toLowerCase().includes('single offscreen')) {
            throw err;
          }
        })
        .finally(() => {
          creatingOffscreenPromise = null;
        });
    }
    await creatingOffscreenPromise;

    // Wait until offscreen.js module listener finishes registering
    for (let attempt = 0; attempt < 60; attempt++) {
      try {
        const pong = await chromeApi.runtime.sendMessage({ type: 'PS_OFFSCREEN_PING' });
        if (pong?.ok) return;
      } catch {
        // Listener not registered yet; wait and retry
      }
      await new Promise((resolve) => setTimeout(resolve, 75));
    }
    throw new Error('Offscreen processor did not become ready in time.');
  }

  function sessionKey(tabId) {
    return `${SESSION_KEY_PREFIX}${tabId}`;
  }

  async function readTabMapping(tabId) {
    if (tabId == null) return {};
    if (tabMappings.has(tabId)) {
      return tabMappings.get(tabId);
    }
    try {
      const sessionStorage = chromeApi?.storage?.session;
      if (sessionStorage) {
        const key = sessionKey(tabId);
        const res = await sessionStorage.get(key);
        const mapping = res?.[key] || {};
        tabMappings.set(tabId, mapping);
        return mapping;
      }
    } catch {
      // Fallback safely to in-memory Map if session storage is unavailable
    }
    return {};
  }

  async function writeTabMapping(tabId, mapping) {
    if (tabId == null) return {};
    tabMappings.set(tabId, mapping);
    try {
      const sessionStorage = chromeApi?.storage?.session;
      if (sessionStorage) {
        await sessionStorage.set({ [sessionKey(tabId)]: mapping });
      }
    } catch {
      // Non-fatal: in-memory Map remains active
    }
    return mapping;
  }

  async function clearTabMapping(tabId) {
    if (tabId == null) return;
    tabMappings.delete(tabId);
    try {
      const sessionStorage = chromeApi?.storage?.session;
      if (sessionStorage) {
        await sessionStorage.remove(sessionKey(tabId));
      }
    } catch {
      // Ignore cleanup errors
    }
  }

  async function openOrFocusDashboard() {
    const dashboardUrl = chromeApi?.runtime?.getURL?.('dashboard.html');
    if (!dashboardUrl || !chromeApi?.tabs) return { ok: false, error: 'Tabs API unavailable' };

    try {
      const existingTabs = await chromeApi.tabs.query({ url: dashboardUrl });
      if (Array.isArray(existingTabs) && existingTabs.length > 0 && existingTabs[0].id != null) {
        await chromeApi.tabs.update(existingTabs[0].id, { active: true });
        if (existingTabs[0].windowId != null && chromeApi.windows?.update) {
          await chromeApi.windows.update(existingTabs[0].windowId, { focused: true });
        }
        return { ok: true, reused: true };
      }
      await chromeApi.tabs.create({ url: dashboardUrl });
      return { ok: true, reused: false };
    } catch (err) {
      return { ok: false, error: String(err) };
    }
  }

  async function handleMessage(message, sender) {
    const senderTabId = message?.tabId ?? sender?.tab?.id;

    switch (message?.type) {
      case 'PS_LOG_EVENT': {
        const res = await recordProtectionEvent(message.payload);
        return { ok: true, entry: res.entry };
      }

      case 'PS_GET_TAB_MAPPING': {
        const mapping = await readTabMapping(senderTabId);
        return { ok: true, mapping };
      }

      case 'PS_MERGE_TAB_MAPPING': {
        if (senderTabId == null || !message?.mapping || typeof message.mapping !== 'object') {
          return { ok: false, error: 'Missing tabId or mapping payload' };
        }
        const prev = await readTabMapping(senderTabId);
        const next = { ...prev, ...message.mapping };
        await writeTabMapping(senderTabId, next);
        return { ok: true, mapping: next };
      }

      case 'PS_CLEAR_TAB_MAPPING': {
        await clearTabMapping(senderTabId);
        return { ok: true };
      }

      case 'PS_OPEN_DASHBOARD': {
        return await openOrFocusDashboard();
      }

      case 'PS_PROCESS_FILE': {
        try {
          await ensureOffscreenDocument();
          const existingMapping = await readTabMapping(senderTabId);
          const result = await Promise.race([
            chromeApi.runtime.sendMessage({
              type: 'PS_OFFSCREEN_PROCESS_FILE',
              payload: {
                ...message.payload,
                existingMapping
              }
            }),
            new Promise((_, reject) =>
              setTimeout(() => reject(new Error('Offscreen processor timed out after 35s.')), 35000)
            )
          ]);
          return result || { ok: false, error: 'Empty response from offscreen processor' };
        } catch (err) {
          return { ok: false, error: String(err?.message || err) };
        }
      }

      default:
        return { ok: false, error: 'Unknown message type' };
    }
  }

  function registerListeners() {
    if (!chromeApi?.runtime) return;

    chromeApi.runtime.onInstalled?.addListener(async () => {
      try {
        await getSettings();
      } catch (err) {
        console.error('[PROMPT SENTINEL] Failed to initialize settings:', err);
      }
    });

    chromeApi.tabs?.onRemoved?.addListener((tabId) => {
      clearTabMapping(tabId);
    });

    chromeApi.runtime.onMessage?.addListener((message, sender, sendResponse) => {
      if (message?.type === 'PS_OFFSCREEN_PROCESS_FILE' || message?.type === 'PS_OFFSCREEN_PING') {
        return false;
      }
      handleMessage(message, sender)
        .then((res) => sendResponse(res))
        .catch((err) => {
          console.error('[PROMPT SENTINEL] Background message error:', err);
          sendResponse({ ok: false, error: String(err) });
        });
      return true;
    });
  }

  return {
    handleMessage,
    clearTabMapping,
    readTabMapping,
    registerListeners
  };
}

// Auto-register when executed inside Chrome's MV3 service worker environment
if (typeof chrome !== 'undefined' && chrome?.runtime?.onMessage) {
  const controller = createBackgroundController(chrome);
  controller.registerListeners();
}
