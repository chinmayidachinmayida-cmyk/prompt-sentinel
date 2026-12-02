import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { DEFAULT_SETTINGS, PRIVACY_ACTIONS } from '../src/core/config.js';
import { clearDashboardData, getActivityLogs } from '../src/core/storage.js';
import { createBackgroundController } from '../src/background/service-worker.js';
import { createSentinelController } from '../src/content/sentinel-runner.js';
import { chatgptAdapter } from '../src/content/platforms/chatgpt.js';
import { geminiAdapter } from '../src/content/platforms/gemini.js';

function createMemoryStorageArea() {
  const data = new Map();
  return {
    async get(key) {
      if (typeof key === 'string') {
        return data.has(key) ? { [key]: data.get(key) } : {};
      }
      return {};
    },
    async set(obj) {
      for (const [k, v] of Object.entries(obj)) {
        data.set(k, v);
      }
    },
    async remove(key) {
      data.delete(key);
    }
  };
}

function createMockDocument(initialPromptText = '') {
  const elementsById = new Map();
  const listeners = new Map();
  let modalRoot = null;

  function makeEl(tag, id = '') {
    const attrs = new Map();
    const children = [];
    const el = {
      tagName: tag.toUpperCase(),
      id,
      value: initialPromptText,
      textContent: initialPromptText,
      innerText: initialPromptText,
      style: {},
      className: '',
      classList: {
        add() {},
        remove() {}
      },
      children,
      appendChild(child) {
        children.push(child);
        if (child.id) elementsById.set(child.id, child);
        if (child.id === 'ps-modal-backdrop') modalRoot = child;
        return child;
      },
      remove() {
        if (this.id) elementsById.delete(this.id);
        if (this.id === 'ps-modal-backdrop') modalRoot = null;
      },
      setAttribute(k, v) {
        attrs.set(k, v);
      },
      getAttribute(k) {
        return attrs.get(k);
      },
      addEventListener(type, fn) {
        if (!listeners.has(this)) listeners.set(this, new Map());
        const elListeners = listeners.get(this);
        if (!elListeners.has(type)) elListeners.set(type, []);
        elListeners.get(type).push(fn);
      },
      click() {
        const elListeners = listeners.get(this);
        const fns = elListeners?.get('click') || [];
        for (const fn of fns) fn({ preventDefault() {}, stopImmediatePropagation() {} });
      },
      dispatchEvent() {},
      focus() {},
      closest() {
        return null;
      }
    };
    return el;
  }

  const editor = makeEl('TEXTAREA', 'prompt-textarea');
  const sendBtn = makeEl('BUTTON');
  sendBtn.disabled = false;
  sendBtn.click = () => {};

  const body = makeEl('BODY');

  const doc = {
    body,
    getElementById(id) {
      return elementsById.get(id) || null;
    },
    createElement(tag) {
      return makeEl(tag);
    },
    querySelector(sel) {
      if (sel === '#prompt-textarea' || sel === '.ql-editor[contenteditable="true"]') return editor;
      if (sel === 'button[data-testid="send-button"]' || sel === 'button.send-button') return sendBtn;
      return null;
    },
    querySelectorAll() {
      return [];
    },
    addEventListener(type, fn) {
      listeners.set(type, fn);
    },
    createTreeWalker(root) {
      const textNodes = root._textNodes || [];
      let idx = -1;
      return {
        nextNode() {
          idx += 1;
          return idx < textNodes.length ? textNodes[idx] : null;
        }
      };
    },
    _editor: editor,
    _getModal: () => modalRoot
  };

  return doc;
}

test('Manifest V3 defines separate ChatGPT & Gemini content scripts, service worker, and popup/dashboard', () => {
  const manifestPath = resolve(process.cwd(), 'public/manifest.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));

  assert.equal(manifest.manifest_version, 3);
  assert.equal(manifest.background.service_worker, 'background.js');
  assert.equal(manifest.action.default_popup, 'popup.html');
  assert.equal(manifest.options_page, 'dashboard.html');
  assert.ok(manifest.permissions.includes('storage'));
  assert.ok(manifest.permissions.includes('offscreen'));
  assert.ok(manifest.content_security_policy?.extension_pages?.includes("'wasm-unsafe-eval'"));

  const scripts = manifest.content_scripts.flatMap((c) => c.js);
  assert.ok(scripts.includes('chatgpt-content.js'));
  assert.ok(scripts.includes('gemini-content.js'));
});

test('Background service worker manages RAM-only session mappings, logs, dashboard tabs, and errors', async () => {
  const localStore = new Map();
  globalThis.localStorage = {
    getItem: (k) => (localStore.has(k) ? localStore.get(k) : null),
    setItem: (k, v) => localStore.set(k, String(v)),
    removeItem: (k) => localStore.delete(k),
    clear: () => localStore.clear()
  };

  const sessionStorage = createMemoryStorageArea();
  const createdTabs = [];
  const fakeChrome = {
    storage: { session: sessionStorage },
    runtime: {
      getURL: (p) => `chrome-extension://test-id/${p}`,
      onInstalled: { addListener() {} },
      onMessage: { addListener() {} }
    },
    tabs: {
      onRemoved: { addListener() {} },
      query: async () => [],
      create: async (opts) => {
        createdTabs.push(opts);
        return { id: 99 };
      },
      update: async () => {}
    }
  };

  await clearDashboardData();
  const bg = createBackgroundController(fakeChrome);

  const mergeRes = await bg.handleMessage(
    { type: 'PS_MERGE_TAB_MAPPING', mapping: { '[EMAIL_1]': 'alex@gmail.com' } },
    { tab: { id: 7 } }
  );
  assert.equal(mergeRes.ok, true);
  assert.equal(mergeRes.mapping['[EMAIL_1]'], 'alex@gmail.com');

  // Simulate service worker restart by creating a new controller sharing chrome.storage.session
  const restartedBg = createBackgroundController(fakeChrome);
  const getRes = await restartedBg.handleMessage({ type: 'PS_GET_TAB_MAPPING' }, { tab: { id: 7 } });
  assert.equal(getRes.ok, true);
  assert.equal(getRes.mapping['[EMAIL_1]'], 'alex@gmail.com');

  const logRes = await bg.handleMessage(
    {
      type: 'PS_LOG_EVENT',
      payload: { platform: 'ChatGPT', riskLevel: 'Medium', action: 'Mask', entityCount: 1, categories: ['EMAIL'] }
    },
    { tab: { id: 7 } }
  );
  assert.equal(logRes.ok, true);
  const logs = await getActivityLogs();
  assert.equal(logs.length, 1);

  const dashRes = await bg.handleMessage({ type: 'PS_OPEN_DASHBOARD' }, {});
  assert.equal(dashRes.ok, true);
  assert.equal(createdTabs[0].url, 'chrome-extension://test-id/dashboard.html');

  const badRes = await bg.handleMessage({ type: 'PS_MERGE_TAB_MAPPING' }, {});
  assert.equal(badRes.ok, false);

  // Verify PS_PROCESS_FILE creates offscreen document, pings readiness, and forwards payload
  let offscreenCreated = false;
  let offscreenPinged = false;
  let offscreenMsg = null;
  const offscreenChrome = {
    ...fakeChrome,
    offscreen: {
      hasDocument: async () => offscreenCreated,
      createDocument: async () => {
        offscreenCreated = true;
      }
    },
    runtime: {
      ...fakeChrome.runtime,
      sendMessage: async (msg) => {
        if (msg.type === 'PS_OFFSCREEN_PING') {
          offscreenPinged = true;
          return { ok: true };
        }
        offscreenMsg = msg;
        return { ok: true, kind: 'pdf', analysis: { detections: [], riskLevel: 'None' } };
      }
    }
  };
  const offscreenBg = createBackgroundController(offscreenChrome);
  await offscreenBg.handleMessage(
    { type: 'PS_MERGE_TAB_MAPPING', mapping: { '[EMAIL_1]': 'alex@gmail.com' } },
    { tab: { id: 7 } }
  );
  const procRes = await offscreenBg.handleMessage(
    { type: 'PS_PROCESS_FILE', payload: { file: { name: 'doc.pdf', bytesBase64: 'AQID' } } },
    { tab: { id: 7 } }
  );
  assert.equal(offscreenCreated, true);
  assert.equal(offscreenPinged, true);
  assert.equal(offscreenMsg.type, 'PS_OFFSCREEN_PROCESS_FILE');
  assert.equal(offscreenMsg.payload.existingMapping['[EMAIL_1]'], 'alex@gmail.com');
  assert.equal(procRes.ok, true);

  // Verify PS_PROCESS_FILE returns structured { ok: false } if offscreen throws instead of rejecting handleMessage
  const failingBg = createBackgroundController({
    ...fakeChrome,
    offscreen: {
      hasDocument: async () => false,
      createDocument: async () => {
        throw new Error('Offscreen unavailable');
      }
    }
  });
  const failRes = await failingBg.handleMessage(
    { type: 'PS_PROCESS_FILE', payload: { file: { name: 'doc.pdf' } } },
    { tab: { id: 7 } }
  );
  assert.equal(failRes.ok, false);
  assert.ok(failRes.error.includes('Offscreen unavailable'));
});

test('Content controller intercepts Mask submission, prevents raw leaks, and restores AI response locally', () => {
  const doc = createMockDocument('Send ₹1,00,000 to alex@gmail.com');
  const win = {
    HTMLTextAreaElement: { prototype: {} },
    HTMLInputElement: { prototype: {} },
    Event: class {
      constructor(type) {
        this.type = type;
      }
    }
  };
  const sentMessages = [];
  const fakeChrome = {
    runtime: {
      lastError: null,
      sendMessage(payload) {
        sentMessages.push(payload);
      }
    }
  };

  const controller = createSentinelController({
    adapter: chatgptAdapter,
    doc,
    win,
    chromeApi: fakeChrome
  });
  controller.setSettings({
    ...DEFAULT_SETTINGS,
    confirmBeforeMask: false,
    riskPolicies: { Low: PRIVACY_ACTIONS.MASK, Medium: PRIVACY_ACTIONS.MASK, High: PRIVACY_ACTIONS.BLOCK }
  });

  let prevented = false;
  let stopped = false;
  const result = controller.handleSubmissionAttempt(
    {
      preventDefault() {
        prevented = true;
      },
      stopImmediatePropagation() {
        stopped = true;
      }
    },
    { autoSubmitAfterMask: false }
  );

  assert.equal(prevented, true);
  assert.equal(stopped, true);
  assert.equal(result.ok, true);
  assert.equal(result.action, PRIVACY_ACTIONS.MASK);
  // Original sensitive values are completely removed from editor text
  assert.equal(doc._editor.value.includes('alex@gmail.com'), false);
  assert.equal(doc._editor.value.includes('₹1,00,000'), false);
  assert.ok(doc._editor.value.includes('[EMAIL_1]'));
  assert.ok(doc._editor.value.includes('[AMOUNT_1]'));

  // Simulate AI response DOM node containing placeholders and verify local restoration
  const parentSpan = {
    attrs: {},
    setAttribute(k, v) {
      this.attrs[k] = v;
    }
  };
  const responseNode = {
    nodeValue: 'Confirmed payment of [AMOUNT_1] for [EMAIL_1].',
    parentElement: parentSpan
  };
  const restoredCount = controller.restoreResponseTree({ _textNodes: [responseNode] });
  assert.equal(restoredCount, 2);
  assert.equal(responseNode.nodeValue, 'Confirmed payment of ₹1,00,000 for alex@gmail.com.');
  assert.equal(parentSpan.attrs['data-ps-restored'], 'true');
});

test('Content controller enforces Block & Warn policies and aborts if editor fails to mask', () => {
  // 1. Block policy test on Gemini adapter
  const geminiDoc = createMockDocument('My OpenAI key is sk-proj-ABCDEFGHIJKLMNOPQRSTUVWXYZ12345');
  const win = {
    Event: class {
      constructor(type) {
        this.type = type;
      }
    }
  };
  const geminiController = createSentinelController({
    adapter: geminiAdapter,
    doc: geminiDoc,
    win,
    chromeApi: null
  });
  geminiController.setSettings(DEFAULT_SETTINGS);

  let blockedPrevented = false;
  const blockResult = geminiController.handleSubmissionAttempt(
    {
      preventDefault() {
        blockedPrevented = true;
      },
      stopImmediatePropagation() {}
    },
    { autoSubmitAfterMask: false }
  );
  assert.equal(blockedPrevented, true);
  assert.equal(blockResult.action, PRIVACY_ACTIONS.BLOCK);
  assert.ok(geminiDoc._getModal(), 'Expected Block modal to be rendered');

  // 2. Strict leak-prevention test: if adapter.writePromptText fails to scrub raw text, abort Mask submission
  const brokenDoc = createMockDocument('Email alex@gmail.com');
  const brokenAdapter = {
    ...chatgptAdapter,
    writePromptText() {
      // Simulate DOM failure where editor value stays unmasked
    }
  };
  const brokenController = createSentinelController({
    adapter: brokenAdapter,
    doc: brokenDoc,
    win,
    chromeApi: null
  });
  brokenController.setSettings({
    ...DEFAULT_SETTINGS,
    confirmBeforeMask: false,
    riskPolicies: { Low: PRIVACY_ACTIONS.MASK, Medium: PRIVACY_ACTIONS.MASK, High: PRIVACY_ACTIONS.BLOCK }
  });

  const maskFailRes = brokenController.handleSubmissionAttempt(
    { preventDefault() {}, stopImmediatePropagation() {} },
    { autoSubmitAfterMask: false }
  );
  assert.equal(maskFailRes.ok, false);
  assert.ok(brokenDoc._getModal(), 'Expected verification error modal when editor fails to mask');
});

test('Content controller lets PDF/image attach to composer first and masks on clicking Send/Next', async () => {
  const doc = createMockDocument('');
  const win = {
    HTMLTextAreaElement: { prototype: {} },
    HTMLInputElement: { prototype: {} },
    Event: class {
      constructor(t) {
        this.type = t;
      }
    }
  };
  const controller = createSentinelController({
    adapter: chatgptAdapter,
    doc,
    win,
    chromeApi: null,
    fileProcessor: async () => ({
      ok: true,
      kind: 'pdf',
      name: 'secret.pdf',
      extractedText: 'Email alex@gmail.com',
      sanitizedText: 'Email [EMAIL_1]',
      mapping: { '[EMAIL_1]': 'alex@gmail.com' },
      analysis: {
        detections: [{ category: 'EMAIL', categoryLabel: 'Email Address', value: 'alex@gmail.com', risk: 'Medium', source: 'Pattern (Email)' }],
        riskLevel: 'Medium',
        riskScore: 22,
        recommendedAction: PRIVACY_ACTIONS.MASK,
        categories: ['EMAIL']
      },
      redactedBytes: null,
      redactedMimeType: null,
      redactedName: null
    })
  });
  controller.setSettings(DEFAULT_SETTINGS);

  let uploadPrevented = false;
  let uploadStopped = false;
  const mockInput = { tagName: 'INPUT', type: 'file', value: 'C:\\fakepath\\secret.pdf' };
  const fakeFile = { name: 'secret.pdf', type: 'application/pdf', size: 100, arrayBuffer: async () => new ArrayBuffer(100) };

  const queued = controller.interceptFileUploadEvent(
    {
      preventDefault() { uploadPrevented = true; },
      stopImmediatePropagation() { uploadStopped = true; }
    },
    [fakeFile],
    { source: 'input', inputEl: mockInput }
  );

  // Upload passes through immediately to the ChatGPT/Gemini composer without blocking
  assert.equal(queued, true);
  assert.equal(uploadPrevented, false);
  assert.equal(uploadStopped, false);
  assert.equal(mockInput.value, 'C:\\fakepath\\secret.pdf');
  assert.equal(controller.getPendingAttachments().length, 1);

  // Clicking Send / Next intercepts submission and masks/asks on the attached PDF
  let sendPrevented = false;
  let sendStopped = false;
  const submitRes = controller.handleSubmissionAttempt(
    {
      preventDefault() { sendPrevented = true; },
      stopImmediatePropagation() { sendStopped = true; }
    },
    { autoSubmitAfterMask: false }
  );

  assert.equal(sendPrevented, true);
  assert.equal(sendStopped, true);
  assert.equal(submitRes.action, 'PendingScreening');
  const modalRes = await submitRes.promise;
  assert.equal(modalRes.action, PRIVACY_ACTIONS.WARN);
  const modal = doc._getModal();
  assert.ok(modal, 'Expected Sentinel modal when clicking Send/Next with sensitive PDF attached');

  // Clicking mask on the modal inserts sanitized text from the PDF into prompt editor
  const buttons = modal.children[0].children.at(-1).children;
  const maskBtn = buttons.find((b) => b.textContent.includes('Mask & Send Safely') || b.textContent.includes('Mask'));
  assert.ok(maskBtn, 'Expected Mask button');
  maskBtn.click();
  assert.ok(doc._editor.value.includes('[Sanitized content from secret.pdf]'));
  assert.ok(doc._editor.value.includes('[EMAIL_1]'));
});

test('ChatGPT prompt submission asks user whether to mask or allow when confirmBeforeMask is enabled', () => {
  const doc = createMockDocument('Send ₹1,00,000 to alex@gmail.com');
  const win = {
    HTMLTextAreaElement: { prototype: {} },
    HTMLInputElement: { prototype: {} },
    Event: class {
      constructor(type) {
        this.type = type;
      }
    }
  };
  const controller = createSentinelController({
    adapter: chatgptAdapter,
    doc,
    win,
    chromeApi: null
  });
  controller.setSettings(DEFAULT_SETTINGS);

  let prevented = false;
  let stopped = false;
  const res = controller.handleSubmissionAttempt(
    {
      preventDefault() {
        prevented = true;
      },
      stopImmediatePropagation() {
        stopped = true;
      }
    },
    { autoSubmitAfterMask: false }
  );

  assert.equal(prevented, true);
  assert.equal(stopped, true);
  assert.equal(res.action, PRIVACY_ACTIONS.WARN);
  assert.equal(res.promptAction, PRIVACY_ACTIONS.MASK);
  const modal = doc._getModal();
  assert.ok(modal, 'Expected confirmation modal asking whether to mask or send anyway');
  // Raw text remains unmasked until the user clicks "Mask & Send Safely"
  assert.equal(doc._editor.value, 'Send ₹1,00,000 to alex@gmail.com');

  // Verify both "Allow & Send Anyway" and "Mask & Send Safely" buttons appear
  const buttons = modal.children[0].children.at(-1).children;
  const maskBtn = buttons.find((b) => b.textContent === 'Mask & Send Safely');
  const allowBtn = buttons.find((b) => b.textContent === 'Allow & Send Anyway');
  assert.ok(maskBtn, 'Expected Mask & Send Safely button in modal');
  assert.ok(allowBtn, 'Expected Allow & Send Anyway button in modal');
});

test('Safe PDF re-attaches via drop fallback when ChatGPT unmounts file input', async () => {
  const doc = createMockDocument('');
  const dispatched = [];
  doc._editor.dispatchEvent = (evt) => dispatched.push(evt.type);

  class MockDataTransfer {
    constructor() {
      this._items = [];
      this.files = [];
    }
    get items() {
      return {
        add: (f) => {
          this._items.push(f);
          this.files = [...this._items];
        }
      };
    }
  }
  const win = {
    DataTransfer: MockDataTransfer,
    Event: class {
      constructor(t, init = {}) {
        this.type = t;
        Object.assign(this, init);
      }
    },
    DragEvent: class {
      constructor(t, init = {}) {
        this.type = t;
        Object.assign(this, init);
      }
    }
  };

  const controller = createSentinelController({
    adapter: chatgptAdapter,
    doc,
    win,
    chromeApi: null,
    fileProcessor: async () => ({
      ok: true,
      kind: 'pdf',
      name: 'safe.pdf',
      extractedText: 'Public documentation',
      sanitizedText: 'Public documentation',
      analysis: { detections: [], riskLevel: 'None', riskScore: 0, categories: [] }
    })
  });
  controller.setSettings(DEFAULT_SETTINGS);

  const detachedInput = { tagName: 'INPUT', type: 'file', isConnected: false, value: 'safe.pdf' };
  const safeFile = { name: 'safe.pdf', type: 'application/pdf', size: 64, arrayBuffer: async () => new ArrayBuffer(64) };
  await controller.screenUploadedFile(safeFile, { source: 'input', inputEl: detachedInput, intercepted: true });

  assert.ok(dispatched.includes('drop'), `Expected drop fallback event, got ${dispatched}`);

  // Also verify fallback to drop when connected input ignores synthetic change
  const inputEvents = [];
  const connectedInput = {
    tagName: 'INPUT',
    type: 'file',
    isConnected: true,
    value: '',
    files: null,
    dispatchEvent: (evt) => inputEvents.push(evt.type)
  };
  dispatched.length = 0;
  await controller.screenUploadedFile(safeFile, { source: 'input', inputEl: connectedInput, intercepted: true });
  assert.ok(inputEvents.includes('change'));
  await new Promise((r) => setTimeout(r, 200));
  assert.ok(dispatched.includes('drop'), `Expected delayed drop fallback when input.change is unconsumed, got ${dispatched}`);
});

test('Sensitive DOCX is directly masked to a scrubbed .docx binary and attached without converting into prompt textarea', async () => {
  const doc = createMockDocument('Please summarize this document:');
  const dispatchedEvents = [];
  doc._editor.dispatchEvent = (evt) => dispatchedEvents.push(evt);

  class MockDataTransfer {
    constructor() {
      this._items = [];
      this.files = [];
    }
    get items() {
      return {
        add: (f) => {
          this._items.push(f);
          this.files = [...this._items];
        }
      };
    }
  }

  const win = {
    DataTransfer: MockDataTransfer,
    File: globalThis.File,
    Event: class {
      constructor(t, init = {}) {
        this.type = t;
        Object.assign(this, init);
      }
    },
    DragEvent: class {
      constructor(t, init = {}) {
        this.type = t;
        Object.assign(this, init);
      }
    }
  };

  const fakeScrubbedDocxBytes = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 1, 2, 3, 4]);

  const controller = createSentinelController({
    adapter: chatgptAdapter,
    doc,
    win,
    chromeApi: null,
    fileProcessor: async () => ({
      ok: true,
      kind: 'docx',
      name: 'sensitive-plan.docx',
      extractedText: 'Contact devops@acme.io with secret key sk-proj-1234567890abcdef',
      sanitizedText: 'Contact [EMAIL_1] with secret key [API_KEY_1]',
      analysis: {
        detections: [
          { value: 'devops@acme.io', category: 'EMAIL', risk: 'Medium', start: 8, end: 24 },
          { value: 'sk-proj-1234567890abcdef', category: 'API_KEY', risk: 'High', start: 41, end: 66 }
        ],
        riskLevel: 'High',
        riskScore: 85,
        categories: ['EMAIL', 'API_KEY'],
        recommendedAction: PRIVACY_ACTIONS.MASK
      },
      redactedBytes: fakeScrubbedDocxBytes,
      redactedMimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      redactedName: 'redacted-sensitive-plan.docx'
    })
  });

  // Policy: Auto-mask without confirmation
  controller.setSettings({
    ...DEFAULT_SETTINGS,
    confirmBeforeMask: false,
    riskPolicies: {
      ...DEFAULT_SETTINGS.riskPolicies,
      High: 'Mask'
    }
  });

  const rawDocxFile = {
    name: 'sensitive-plan.docx',
    type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    size: 1024,
    arrayBuffer: async () => new ArrayBuffer(1024)
  };

  const mockInput = {
    tagName: 'INPUT',
    type: 'file',
    value: 'C:\\fakepath\\sensitive-plan.docx',
    dispatchEvent: () => {}
  };

  // Upload file - queued for background screening
  controller.interceptFileUploadEvent(
    {
      preventDefault: () => {},
      stopImmediatePropagation: () => {}
    },
    [rawDocxFile],
    { source: 'input', inputEl: mockInput }
  );

  assert.equal(controller.getPendingAttachments().length, 1);

  // User clicks Send
  let prevented = false;
  const res = controller.handleSubmissionAttempt({
    preventDefault: () => {
      prevented = true;
    },
    stopImmediatePropagation: () => {}
  });

  assert.equal(prevented, true);
  assert.equal(res.action, 'PendingScreening');
  const outcome = await res.promise;

  assert.equal(outcome.action, PRIVACY_ACTIONS.MASK);

  // CRITICAL ASSERTION: The prompt textarea must NOT contain converted docx text
  assert.equal(doc._editor.value, 'Please summarize this document:');
  assert.equal(doc._editor.value.includes('[Sanitized content from'), false);

  // CRITICAL ASSERTION: The scrubbed .docx file must be attached via synthetic drop or input change
  await new Promise((r) => setTimeout(r, 200));
  const dropEvent = dispatchedEvents.find((e) => e.type === 'drop');
  const attachedFile = dropEvent?.dataTransfer?.files?.[0] || mockInput.files?.[0];
  assert.ok(attachedFile, 'Expected redacted .docx binary file to be attached');
  assert.equal(attachedFile.name, 'redacted-sensitive-plan.docx');
  assert.equal(
    attachedFile.type,
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
  );
});
