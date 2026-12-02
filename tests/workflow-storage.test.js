import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_SETTINGS, PLATFORMS, PRIVACY_ACTIONS, RISK_LEVELS } from '../src/core/config.js';
import {
  clearDashboardData,
  getActivityLogs,
  getSettings,
  getStats,
  recordProtectionEvent,
  saveSettings
} from '../src/core/storage.js';
import { chatgptAdapter } from '../src/content/platforms/chatgpt.js';
import { geminiAdapter } from '../src/content/platforms/gemini.js';

function createMemoryLocalStorage() {
  const store = new Map();
  return {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
    clear: () => store.clear()
  };
}

test('Storage records activity history, stats, and settings cleanly', async () => {
  globalThis.localStorage = createMemoryLocalStorage();

  await clearDashboardData();
  const customSettings = {
    ...DEFAULT_SETTINGS,
    riskPolicies: { Low: PRIVACY_ACTIONS.ALLOW, Medium: PRIVACY_ACTIONS.WARN, High: PRIVACY_ACTIONS.BLOCK }
  };
  await saveSettings(customSettings);
  const loadedSettings = await getSettings();
  assert.equal(loadedSettings.riskPolicies.Medium, PRIVACY_ACTIONS.WARN);

  await recordProtectionEvent({
    platform: PLATFORMS.CHATGPT,
    inputType: 'Prompt',
    riskLevel: RISK_LEVELS.MEDIUM,
    riskScore: 44,
    action: PRIVACY_ACTIONS.MASK,
    entityCount: 2,
    categories: ['EMAIL', 'PERSON'],
    summary: 'Masked 2 values on ChatGPT'
  });

  await recordProtectionEvent({
    platform: PLATFORMS.GEMINI,
    inputType: 'Prompt',
    riskLevel: RISK_LEVELS.HIGH,
    riskScore: 85,
    action: PRIVACY_ACTIONS.BLOCK,
    entityCount: 1,
    categories: ['API_KEY'],
    summary: 'Blocked API key on Gemini'
  });

  const stats = await getStats();
  const logs = await getActivityLogs();

  assert.equal(stats.totalScreened, 2);
  assert.equal(stats.totalEntitiesDetected, 3);
  assert.equal(stats.actions.Mask, 1);
  assert.equal(stats.actions.Block, 1);
  assert.equal(stats.platformCounts[PLATFORMS.CHATGPT], 1);
  assert.equal(stats.platformCounts[PLATFORMS.GEMINI], 1);
  assert.equal(logs.length, 2);
  assert.equal(logs[0].platform, PLATFORMS.GEMINI);
});

test('ChatGPT and Gemini adapters work independently and honor separate platform toggles', () => {
  const settingsOnlyChatGpt = {
    ...DEFAULT_SETTINGS,
    platforms: { chatgpt: true, gemini: false }
  };

  assert.equal(chatgptAdapter.isEnabled(settingsOnlyChatGpt), true);
  assert.equal(geminiAdapter.isEnabled(settingsOnlyChatGpt), false);

  // Mock ChatGPT textarea element & document
  const dispatchedEvents = [];
  const mockTextarea = {
    tagName: 'TEXTAREA',
    value: 'Email alex@gmail.com',
    dispatchEvent: (evt) => dispatchedEvents.push(evt.type)
  };
  const mockChatGptDoc = {
    querySelector: (sel) => (sel === '#prompt-textarea' ? mockTextarea : null)
  };
  const mockWindow = {
    HTMLTextAreaElement: { prototype: {} },
    HTMLInputElement: { prototype: {} },
    Event: class {
      constructor(type) {
        this.type = type;
      }
    }
  };

  const foundInput = chatgptAdapter.getPromptInput(mockChatGptDoc);
  assert.equal(chatgptAdapter.readPromptText(foundInput), 'Email alex@gmail.com');
  chatgptAdapter.writePromptText(foundInput, 'Email [EMAIL_1]', mockChatGptDoc, mockWindow);
  assert.equal(mockTextarea.value, 'Email [EMAIL_1]');
  assert.ok(dispatchedEvents.includes('input'));

  // Mock Gemini Quill contenteditable editor & document
  const geminiEvents = [];
  const mockQuill = {
    tagName: 'DIV',
    innerText: 'Pay ₹1,00,000',
    textContent: 'Pay ₹1,00,000',
    focus: () => {},
    dispatchEvent: (evt) => geminiEvents.push(evt.type)
  };
  const mockGeminiDoc = {
    querySelector: (sel) => (sel === '.ql-editor[contenteditable="true"]' ? mockQuill : null)
  };

  const geminiInput = geminiAdapter.getPromptInput(mockGeminiDoc);
  assert.equal(geminiAdapter.readPromptText(geminiInput), 'Pay ₹1,00,000');
  geminiAdapter.writePromptText(geminiInput, 'Pay [AMOUNT_1]', mockGeminiDoc, mockWindow);
  assert.equal(mockQuill.textContent, 'Pay [AMOUNT_1]');
  assert.ok(geminiEvents.includes('input'));
});
