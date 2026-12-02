import { PLATFORMS } from '../../core/config.js';

/**
 * Dedicated platform adapter for OpenAI ChatGPT (chatgpt.com / chat.openai.com).
 * Encapsulates ChatGPT-specific DOM selectors and editor read/write logic.
 */
export const chatgptAdapter = {
  id: 'chatgpt',
  name: PLATFORMS.CHATGPT,

  isEnabled(settings) {
    return Boolean(settings?.enabled && settings?.platforms?.chatgpt !== false);
  },

  getPromptInput(doc = document) {
    return (
      doc.querySelector('#prompt-textarea') ||
      doc.querySelector('div.ProseMirror[contenteditable="true"]') ||
      doc.querySelector('textarea[data-id="root"]') ||
      doc.querySelector('form div[contenteditable="true"][role="textbox"]') ||
      doc.querySelector('div[contenteditable="true"][role="textbox"]')
    );
  },

  getSendButton(doc = document) {
    return (
      doc.querySelector('#composer-submit-button') ||
      doc.querySelector('button[data-testid="send-button"]') ||
      doc.querySelector('button[aria-label="Send prompt"]') ||
      doc.querySelector('button[aria-label*="Send" i]') ||
      doc.querySelector('form button[aria-label*="Send" i]') ||
      doc.querySelector('form button[type="submit"]')
    );
  },

  getResponseRoots(doc = document) {
    const nodes = doc.querySelectorAll('[data-message-author-role="assistant"], .markdown');
    return nodes.length ? Array.from(nodes) : [doc.body];
  },

  readPromptText(el) {
    if (!el) return '';
    const raw =
      el.tagName === 'TEXTAREA' || el.tagName === 'INPUT'
        ? el.value || ''
        : el.innerText || el.textContent || '';
    return raw.replace(/\u00a0/g, ' ');
  },

  writePromptText(el, nextText, doc = document, win = window) {
    if (!el) return;
    if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') {
      const proto = el.tagName === 'TEXTAREA' ? win?.HTMLTextAreaElement?.prototype : win?.HTMLInputElement?.prototype;
      const setter = proto ? Object.getOwnPropertyDescriptor(proto, 'value')?.set : null;
      if (setter) {
        setter.call(el, nextText);
      } else {
        el.value = nextText;
      }
      el.dispatchEvent(new win.Event('input', { bubbles: true }));
      el.dispatchEvent(new win.Event('change', { bubbles: true }));
      return;
    }

    // ChatGPT uses a ProseMirror contenteditable div (#prompt-textarea)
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
