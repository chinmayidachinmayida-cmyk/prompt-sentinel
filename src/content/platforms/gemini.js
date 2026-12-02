import { PLATFORMS } from '../../core/config.js';

/**
 * Dedicated platform adapter for Google Gemini (gemini.google.com).
 * Encapsulates Gemini's rich-textarea / Quill editor and model-response DOM selectors.
 */
export const geminiAdapter = {
  id: 'gemini',
  name: PLATFORMS.GEMINI,

  isEnabled(settings) {
    return Boolean(settings?.enabled && settings?.platforms?.gemini !== false);
  },

  getPromptInput(doc = document) {
    return (
      doc.querySelector('.ql-editor[contenteditable="true"]') ||
      doc.querySelector('rich-textarea [contenteditable="true"]') ||
      doc.querySelector('div[contenteditable="true"][role="textbox"]')
    );
  },

  getSendButton(doc = document) {
    return (
      doc.querySelector('button.send-button') ||
      doc.querySelector('.send-button-container button') ||
      doc.querySelector('button[aria-label*="Send message" i]') ||
      doc.querySelector('button[aria-label*="Send" i]')
    );
  },

  getResponseRoots(doc = document) {
    const nodes = doc.querySelectorAll('model-response, .model-response-text, message-content');
    return nodes.length ? Array.from(nodes) : [doc.body];
  },

  readPromptText(el) {
    if (!el) return '';
    return (el.innerText || el.textContent || '').replace(/\u00a0/g, ' ');
  },

  writePromptText(el, nextText, doc = document, win = window) {
    if (!el) return;
    el.focus?.();
    if (win.getSelection && doc.createRange && typeof doc.execCommand === 'function') {
      const selection = win.getSelection();
      const range = doc.createRange();
      range.selectNodeContents(el);
      selection.removeAllRanges();
      selection.addRange(range);
      if (doc.execCommand('insertText', false, nextText) && (el.innerText || el.textContent || '').trim() === nextText.trim()) {
        return;
      }
    }
    el.textContent = nextText;
    if (el.innerText !== undefined) {
      el.innerText = nextText;
    }
    const InputEvt = win.InputEvent || win.Event;
    el.dispatchEvent(new InputEvt('input', { bubbles: true, data: nextText, inputType: 'insertText' }));
  }
};
