import { classifyFile, DEFAULT_SETTINGS, MAX_TEXT_FILE_BYTES, PRIVACY_ACTIONS, RISK_LEVELS } from '../core/config.js';
import { analyzeText } from '../core/detector.js';
import { maskPrompt, redactForDisplay, restoreText } from '../core/masker.js';
import { getSettings, subscribeStorageChanges } from '../core/storage.js';

/**
 * Safely sends a message to the MV3 background service worker without throwing
 * if the extension context was invalidated or the worker is restarting.
 */
function safeSendMessage(chromeApi, payload, onSuccess = null) {
  try {
    if (!chromeApi?.runtime?.sendMessage) return;
    chromeApi.runtime.sendMessage(payload, (res) => {
      if (chromeApi.runtime.lastError) {
        return;
      }
      if (onSuccess) onSuccess(res);
    });
  } catch {
    // Ignore extension context invalidation errors during page lifecycle
  }
}

function uint8ToBase64(bytes) {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

function base64ToUint8(base64) {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function sendMessageAsync(chromeApi, payload, timeoutMs = 45000) {
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve({ ok: false, error: 'Local file screening timed out. Please try again.' });
    }, timeoutMs);

    try {
      if (!chromeApi?.runtime?.sendMessage) {
        clearTimeout(timer);
        resolve(null);
        return;
      }
      chromeApi.runtime.sendMessage(payload, (res) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (chromeApi.runtime.lastError) {
          resolve({ ok: false, error: chromeApi.runtime.lastError.message });
          return;
        }
        resolve(res || null);
      });
    } catch (err) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ok: false, error: String(err) });
    }
  });
}

/**
 * Creates an isolated, testable content-script controller for a specific AI platform.
 * Handles real-time screening, pre-submission interception, strict post-mask leak verification,
 * ephemeral in-memory placeholder storage, file screening & blocking, and local DOM response restoration.
 */
export function createSentinelController({
  adapter,
  doc = document,
  win = window,
  chromeApi = typeof chrome !== 'undefined' ? chrome : null,
  fileProcessor = null
}) {
  let currentSettings = structuredClone(DEFAULT_SETTINGS);
  // Ephemeral in-memory mapping for this tab: { "[EMAIL_1]": "alex@gmail.com" }
  let sessionMapping = {};
  let bypassNextSubmit = false;
  let bypassNextFileEvent = false;
  let pendingAttachments = [];
  let toastTimer = null;
  let liveScanTimer = null;
  let modalOpen = false;
  let observer = null;

  function isProtectionActive() {
    return Boolean(currentSettings && adapter.isEnabled(currentSettings));
  }

  function setSettings(nextSettings) {
    currentSettings = nextSettings;
  }

  function getSessionMapping() {
    return { ...sessionMapping };
  }

  function triggerPlatformSubmit(editorEl) {
    bypassNextSubmit = true;
    const submitNow = () => {
      const sendBtn = adapter.getSendButton(doc);
      if (sendBtn && !sendBtn.disabled) {
        sendBtn.click();
        return true;
      }
      return false;
    };

    if (!submitNow()) {
      // Allow React/Angular/ProseMirror one tick to enable the send button after input event
      setTimeout(() => {
        if (!submitNow() && editorEl) {
          const KeyboardEvt = win.KeyboardEvent || KeyboardEvent;
          const enterEvent = new KeyboardEvt('keydown', {
            key: 'Enter',
            code: 'Enter',
            keyCode: 13,
            which: 13,
            bubbles: true,
            cancelable: true
          });
          editorEl.dispatchEvent(enterEvent);
        }
        setTimeout(() => {
          bypassNextSubmit = false;
        }, 250);
      }, 40);
      return;
    }

    setTimeout(() => {
      bypassNextSubmit = false;
    }, 250);
  }

  function ensureFloatingUI() {
    if (!doc.body) return;
    if (!doc.getElementById('ps-floating-pill')) {
      const pill = doc.createElement('div');
      pill.id = 'ps-floating-pill';
      pill.setAttribute('data-risk', 'None');
      pill.title = `PROMPT SENTINEL (${adapter.name}) — Click to open Privacy Dashboard`;

      const dot = doc.createElement('span');
      dot.className = 'ps-dot';

      const label = doc.createElement('span');
      label.id = 'ps-pill-label';
      label.textContent = `Sentinel (${adapter.name}) • Safe`;

      pill.appendChild(dot);
      pill.appendChild(label);
      pill.addEventListener('click', () => {
        safeSendMessage(chromeApi, { type: 'PS_OPEN_DASHBOARD' });
      });
      doc.body.appendChild(pill);
    }

    if (!doc.getElementById('ps-toast')) {
      const toast = doc.createElement('div');
      toast.id = 'ps-toast';
      doc.body.appendChild(toast);
    }
  }

  function updateFloatingPill(analysis) {
    ensureFloatingUI();
    const pill = doc.getElementById('ps-floating-pill');
    const label = doc.getElementById('ps-pill-label');
    if (!pill || !label) return;

    if (!isProtectionActive()) {
      pill.setAttribute('data-risk', 'None');
      label.textContent = `Sentinel (${adapter.name}) • Paused`;
      return;
    }

    if (!analysis || analysis.detections.length === 0) {
      pill.setAttribute('data-risk', 'None');
      label.textContent = `Sentinel (${adapter.name}) • Safe`;
      return;
    }

    pill.setAttribute('data-risk', analysis.riskLevel);
    label.textContent = `Sentinel • ${analysis.riskLevel} (${analysis.detections.length}) • ${analysis.recommendedAction}`;
  }

  function showToast(message) {
    ensureFloatingUI();
    const toast = doc.getElementById('ps-toast');
    if (!toast) return;
    toast.textContent = message;
    toast.classList.add('ps-visible');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      toast.classList.remove('ps-visible');
    }, 4000);
  }

  function closeModal() {
    const existing = doc.getElementById('ps-modal-backdrop');
    if (existing) existing.remove();
    modalOpen = false;
  }

  function showSentinelModal({
    mode,
    analysis,
    inputType = 'Prompt',
    customError = '',
    onMaskAndSend,
    maskButtonLabel = 'Mask & Send Safely',
    onAttachRedacted,
    attachRedactedLabel = 'Attach Redacted File',
    onAllowAnyway,
    onCancel
  }) {
    if (!doc.body) return;
    closeModal();
    modalOpen = true;

    const backdrop = doc.createElement('div');
    backdrop.id = 'ps-modal-backdrop';

    const card = doc.createElement('div');
    card.id = 'ps-modal-card';

    const title = doc.createElement('h3');
    title.textContent =
      mode === 'Block'
        ? `Submission Blocked (${adapter.name})`
        : mode === 'Error'
          ? `Masking Verification Failed (${adapter.name})`
          : `Privacy Warning (${adapter.name})`;

    const desc = doc.createElement('p');
    desc.textContent = customError
      ? customError
      : mode === 'Block'
        ? `Your ${inputType.toLowerCase()} contains ${analysis.riskLevel}-risk sensitive data and is blocked by your privacy policy.`
        : `PROMPT SENTINEL detected ${analysis.detections.length} sensitive item(s) (${analysis.riskLevel} Risk, Score ${analysis.riskScore}/100) in your ${inputType.toLowerCase()}.`;

    const list = doc.createElement('div');
    list.className = 'ps-entity-list';

    for (const det of analysis.detections || []) {
      const item = doc.createElement('div');
      item.className = 'ps-entity-item';

      const left = doc.createElement('div');
      const strong = doc.createElement('strong');
      strong.textContent = det.categoryLabel;
      const preview = doc.createElement('div');
      preview.style.color = '#94a3b8';
      preview.style.marginTop = '2px';
      preview.textContent = `${redactForDisplay(det.value)} • ${det.source}`;
      left.appendChild(strong);
      left.appendChild(preview);

      const badge = doc.createElement('span');
      badge.className = `ps-badge ps-badge-${det.risk}`;
      badge.textContent = det.risk;

      item.appendChild(left);
      item.appendChild(badge);
      list.appendChild(item);
    }

    const actions = doc.createElement('div');
    actions.className = 'ps-modal-actions';

    const cancelBtn = doc.createElement('button');
    cancelBtn.className = 'ps-btn';
    cancelBtn.textContent = mode === 'Block' || mode === 'Error' ? 'Close & Edit' : 'Cancel';
    cancelBtn.addEventListener('click', () => {
      closeModal();
      onCancel?.();
    });
    actions.appendChild(cancelBtn);

    if (mode === 'Warn' && onAllowAnyway) {
      const allowBtn = doc.createElement('button');
      allowBtn.className = 'ps-btn ps-btn-warn';
      allowBtn.textContent = 'Allow & Send Anyway';
      allowBtn.addEventListener('click', () => {
        closeModal();
        onAllowAnyway();
      });
      actions.appendChild(allowBtn);
    }

    if (onMaskAndSend) {
      const maskBtn = doc.createElement('button');
      maskBtn.className = onAttachRedacted ? 'ps-btn' : 'ps-btn ps-btn-primary';
      maskBtn.textContent = maskButtonLabel;
      maskBtn.addEventListener('click', () => {
        closeModal();
        onMaskAndSend();
      });
      actions.appendChild(maskBtn);
    }

    if (onAttachRedacted) {
      const redactBtn = doc.createElement('button');
      redactBtn.className = 'ps-btn ps-btn-primary';
      redactBtn.textContent = attachRedactedLabel;
      redactBtn.addEventListener('click', () => {
        closeModal();
        onAttachRedacted();
      });
      actions.appendChild(redactBtn);
    }

    card.appendChild(title);
    card.appendChild(desc);
    if ((analysis.detections || []).length > 0) {
      card.appendChild(list);
    }
    card.appendChild(actions);
    backdrop.appendChild(card);
    doc.body.appendChild(backdrop);
  }

  function logEvent(payload) {
    safeSendMessage(chromeApi, { type: 'PS_LOG_EVENT', payload });
  }

  function mergeMapping(newMapping) {
    sessionMapping = { ...sessionMapping, ...newMapping };
    safeSendMessage(chromeApi, { type: 'PS_MERGE_TAB_MAPPING', mapping: newMapping });
  }

  /**
   * Masks detected values, verifies the editor DOM now contains the sanitized text
   * without any unmasked original values, saves mapping in browser memory, and submits.
   */
  function applyMaskAndSubmit(editorEl, rawText, analysis, { autoSubmit = true } = {}) {
    const { sanitizedText, mapping, replacedCount } = maskPrompt(rawText, analysis.detections, sessionMapping);
    adapter.writePromptText(editorEl, sanitizedText, doc, win);

    // Strict verification: ensure editor actually updated and no masked raw values remain
    const normalizeWs = (str) => String(str || '').replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();
    const editorAfterMask = adapter.readPromptText(editorEl);
    const leakedOriginal = analysis.detections.some(
      (d) => d.value && d.value.length >= 2 && editorAfterMask.includes(d.value)
    );
    if (!editorAfterMask || leakedOriginal || normalizeWs(editorAfterMask) !== normalizeWs(sanitizedText)) {
      showSentinelModal({
        mode: 'Error',
        analysis,
        customError:
          'PROMPT SENTINEL aborted submission because the editor could not be verified as masked. Please edit or clear sensitive values manually.'
      });
      return { ok: false, sanitizedText: editorAfterMask };
    }

    mergeMapping(mapping);

    logEvent({
      platform: adapter.name,
      inputType: 'Prompt',
      riskLevel: analysis.riskLevel,
      riskScore: analysis.riskScore,
      action: PRIVACY_ACTIONS.MASK,
      entityCount: analysis.detections.length,
      categories: analysis.categories,
      summary: `Masked ${replacedCount} sensitive value(s) before sending to ${adapter.name}`,
      maskedPreviews: analysis.detections.slice(0, 5).map((d) => ({
        category: d.category,
        preview: redactForDisplay(d.value)
      }))
    });

    showToast(`Masked ${replacedCount} sensitive item(s) locally before sending.`);
    if (autoSubmit) {
      setTimeout(() => triggerPlatformSubmit(editorEl), 60);
    }
    return { ok: true, sanitizedText, mapping };
  }

  function clearComposerRawAttachments(editorEl) {
    const scope = editorEl?.closest?.('form') || editorEl?.parentElement?.parentElement || doc;
    if (!scope?.querySelectorAll) return 0;
    const removeBtns = Array.from(
      scope.querySelectorAll(
        'button[aria-label*="Remove" i], button[aria-label*="Delete" i], button[data-testid*="remove" i]'
      )
    );
    let clicked = 0;
    for (const btn of removeBtns) {
      if (btn.closest?.('#ps-modal-backdrop, #ps-floating-pill, #ps-toast')) continue;
      const sendBtn = adapter.getSendButton(doc);
      if (sendBtn && (btn === sendBtn || btn.contains(sendBtn))) continue;
      btn.click?.();
      clicked += 1;
    }
    return clicked;
  }

  function applyCombinedMaskAndSubmit({
    editorEl,
    rawText,
    textAnalysis,
    attachments,
    autoSubmit = true,
    preferTextForFiles = false
  }) {
    let workingMapping = { ...sessionMapping };
    let nextEditorText = rawText;
    let totalReplaced = 0;

    if (rawText && textAnalysis?.detections?.length > 0) {
      const maskedTextRes = maskPrompt(rawText, textAnalysis.detections, workingMapping);
      nextEditorText = maskedTextRes.sanitizedText;
      workingMapping = maskedTextRes.mapping;
      totalReplaced += maskedTextRes.replacedCount;
    }

    const FileCtor = win.File || (typeof File !== 'undefined' ? File : null);
    const scrubbedFilesToAttach = [];
    const maskedFileTextSections = [];
    let hasSensitiveAttachments = false;

    for (const att of attachments || []) {
      const res = att.result;
      if (!res?.ok || !res.analysis?.detections?.length) continue;
      hasSensitiveAttachments = true;

      const fileMask = maskPrompt(res.extractedText || '', res.analysis.detections, workingMapping);
      workingMapping = fileMask.mapping;
      totalReplaced += fileMask.replacedCount;

      const redactedBytes =
        res.redactedBytes instanceof Uint8Array
          ? res.redactedBytes
          : Array.isArray(res.redactedBytes) && res.redactedBytes.length > 0
            ? new Uint8Array(res.redactedBytes)
            : res.redactedBytesBase64
              ? base64ToUint8(res.redactedBytesBase64)
              : null;

      if (!preferTextForFiles && redactedBytes && redactedBytes.length > 0 && FileCtor) {
        const scrubbedFile = new FileCtor(
          [redactedBytes],
          res.redactedName || `redacted-${att.file.name}`,
          { type: res.redactedMimeType || att.file.type || 'application/octet-stream' }
        );
        scrubbedFilesToAttach.push({ scrubbedFile, context: att.context });
      } else if (fileMask.sanitizedText) {
        maskedFileTextSections.push(`[Sanitized content from ${att.file.name}]:\n${fileMask.sanitizedText}`);
      }
    }

    if (maskedFileTextSections.length > 0) {
      const prefix = nextEditorText ? `${nextEditorText}\n\n` : '';
      nextEditorText = `${prefix}${maskedFileTextSections.join('\n\n')}`;
    }

    if (hasSensitiveAttachments) {
      clearComposerRawAttachments(editorEl);
    }

    if (nextEditorText !== rawText) {
      adapter.writePromptText(editorEl, nextEditorText, doc, win);
      const normalizeWs = (str) => String(str || '').replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();
      const editorAfterMask = adapter.readPromptText(editorEl);
      const leakedText = (textAnalysis?.detections || []).some(
        (d) => d.value && d.value.length >= 2 && editorAfterMask.includes(d.value)
      );
      if (!editorAfterMask || leakedText || normalizeWs(editorAfterMask) !== normalizeWs(nextEditorText)) {
        showSentinelModal({
          mode: 'Error',
          analysis: textAnalysis || { detections: [] },
          customError:
            'PROMPT SENTINEL aborted submission because the editor could not be verified as masked. Please edit or clear sensitive values manually.'
        });
        return { ok: false, sanitizedText: editorAfterMask };
      }
    }

    for (const item of scrubbedFilesToAttach) {
      reattachFileToPlatform(item.scrubbedFile, item.context);
    }

    mergeMapping(workingMapping);
    pendingAttachments = [];

    const allDetections = [
      ...(textAnalysis?.detections || []),
      ...attachments.flatMap((a) => a.result?.analysis?.detections || [])
    ];
    const allCategories = [...new Set(allDetections.map((d) => d.category))];
    const highestRisk = allDetections.some((d) => d.risk === RISK_LEVELS.HIGH)
      ? RISK_LEVELS.HIGH
      : allDetections.some((d) => d.risk === RISK_LEVELS.MEDIUM)
        ? RISK_LEVELS.MEDIUM
        : RISK_LEVELS.LOW;

    logEvent({
      platform: adapter.name,
      inputType: hasSensitiveAttachments ? 'Prompt + Attachment' : 'Prompt',
      riskLevel: highestRisk,
      riskScore: textAnalysis?.riskScore || 50,
      action: PRIVACY_ACTIONS.MASK,
      entityCount: allDetections.length,
      categories: allCategories,
      summary: `Masked ${totalReplaced} sensitive value(s) before sending to ${adapter.name}`,
      maskedPreviews: allDetections.slice(0, 5).map((d) => ({
        category: d.category,
        preview: redactForDisplay(d.value)
      }))
    });

    showToast(`Masked ${totalReplaced} sensitive item(s) locally before sending.`);
    if (autoSubmit) {
      if (scrubbedFilesToAttach.length > 0) {
        // Wait for ChatGPT/Gemini to finish attaching the redacted file and re-enable Send
        let waited = 0;
        const waitForReadySend = () => {
          const btn = adapter.getSendButton(doc);
          if ((btn && !btn.disabled) || waited >= 4000) {
            triggerPlatformSubmit(editorEl);
            return;
          }
          waited += 150;
          setTimeout(waitForReadySend, 150);
        };
        setTimeout(waitForReadySend, 250);
      } else {
        setTimeout(() => triggerPlatformSubmit(editorEl), 60);
      }
    }
    return { ok: true, sanitizedText: nextEditorText, mapping: workingMapping };
  }

  function handleSubmissionAttempt(event, { autoSubmitAfterMask = true } = {}) {
    if (bypassNextSubmit || modalOpen || !isProtectionActive()) return { action: 'Skipped' };

    const editorEl = adapter.getPromptInput(doc);
    if (!editorEl) return { action: 'NoEditor' };

    const rawText = adapter.readPromptText(editorEl).trim();
    const attachments = [...pendingAttachments];
    if (!rawText && attachments.length === 0) return { action: 'Empty' };

    let textAnalysis;
    try {
      textAnalysis = rawText
        ? analyzeText(rawText, currentSettings)
        : {
            detections: [],
            riskLevel: RISK_LEVELS.NONE,
            riskScore: 0,
            recommendedAction: PRIVACY_ACTIONS.ALLOW,
            contextSignals: [],
            riskReasons: [],
            categories: []
          };
    } catch (err) {
      console.error('[PROMPT SENTINEL] Detection error:', err);
      return { action: 'Error', error: String(err) };
    }

    // Fast synchronous path when no files are attached
    if (attachments.length === 0) {
      updateFloatingPill(textAnalysis);

      if (textAnalysis.detections.length === 0 && textAnalysis.riskLevel === RISK_LEVELS.NONE) {
        logEvent({
          platform: adapter.name,
          inputType: 'Prompt',
          riskLevel: RISK_LEVELS.NONE,
          riskScore: 0,
          action: PRIVACY_ACTIONS.ALLOW,
          entityCount: 0,
          categories: [],
          summary: `No sensitive data detected on ${adapter.name}; allowed`
        });
        return { action: PRIVACY_ACTIONS.ALLOW, analysis: textAnalysis };
      }

      const action = textAnalysis.recommendedAction;
      if (action === PRIVACY_ACTIONS.ALLOW) {
        logEvent({
          platform: adapter.name,
          inputType: 'Prompt',
          riskLevel: textAnalysis.riskLevel,
          riskScore: textAnalysis.riskScore,
          action: PRIVACY_ACTIONS.ALLOW,
          entityCount: textAnalysis.detections.length,
          categories: textAnalysis.categories,
          summary: `Allowed prompt (${textAnalysis.riskLevel} risk per policy)`
        });
        return { action: PRIVACY_ACTIONS.ALLOW, analysis: textAnalysis };
      }

      event?.preventDefault?.();
      event?.stopImmediatePropagation?.();

      if (action === PRIVACY_ACTIONS.MASK) {
        if (currentSettings?.confirmBeforeMask !== false) {
          showSentinelModal({
            mode: 'Warn',
            analysis: textAnalysis,
            maskButtonLabel: 'Mask & Send Safely',
            onMaskAndSend: () => applyMaskAndSubmit(editorEl, rawText, textAnalysis, { autoSubmit: autoSubmitAfterMask }),
            onAllowAnyway: () => {
              logEvent({
                platform: adapter.name,
                inputType: 'Prompt',
                riskLevel: textAnalysis.riskLevel,
                riskScore: textAnalysis.riskScore,
                action: PRIVACY_ACTIONS.ALLOW,
                entityCount: textAnalysis.detections.length,
                categories: textAnalysis.categories,
                summary: `User chose to send unmasked on ${adapter.name}`
              });
              if (autoSubmitAfterMask) {
                triggerPlatformSubmit(editorEl);
              }
            }
          });
          return { action: PRIVACY_ACTIONS.WARN, promptAction: PRIVACY_ACTIONS.MASK, analysis: textAnalysis };
        }
        const res = applyMaskAndSubmit(editorEl, rawText, textAnalysis, { autoSubmit: autoSubmitAfterMask });
        return { action: PRIVACY_ACTIONS.MASK, analysis: textAnalysis, ...res };
      }

      if (action === PRIVACY_ACTIONS.BLOCK) {
        logEvent({
          platform: adapter.name,
          inputType: 'Prompt',
          riskLevel: textAnalysis.riskLevel,
          riskScore: textAnalysis.riskScore,
          action: PRIVACY_ACTIONS.BLOCK,
          entityCount: textAnalysis.detections.length,
          categories: textAnalysis.categories,
          summary: `Blocked ${adapter.name} submission (${textAnalysis.riskLevel} risk)`
        });
        showSentinelModal({
          mode: 'Block',
          analysis: textAnalysis,
          onMaskAndSend: () => applyMaskAndSubmit(editorEl, rawText, textAnalysis, { autoSubmit: autoSubmitAfterMask })
        });
        return { action: PRIVACY_ACTIONS.BLOCK, analysis: textAnalysis };
      }

      if (action === PRIVACY_ACTIONS.WARN) {
        showSentinelModal({
          mode: 'Warn',
          analysis: textAnalysis,
          onMaskAndSend: () => applyMaskAndSubmit(editorEl, rawText, textAnalysis, { autoSubmit: autoSubmitAfterMask }),
          onAllowAnyway: () => {
            logEvent({
              platform: adapter.name,
              inputType: 'Prompt',
              riskLevel: textAnalysis.riskLevel,
              riskScore: textAnalysis.riskScore,
              action: PRIVACY_ACTIONS.WARN,
              entityCount: textAnalysis.detections.length,
              categories: textAnalysis.categories,
              summary: `User confirmed warning on ${adapter.name} and proceeded`
            });
            if (autoSubmitAfterMask) {
              triggerPlatformSubmit(editorEl);
            }
          }
        });
        return { action: PRIVACY_ACTIONS.WARN, analysis: textAnalysis };
      }

      return { action, analysis: textAnalysis };
    }

    // Attachments exist: check if all pre-screens are already done and clean
    const allDone = attachments.every((a) => a.status === 'done');
    const allClean =
      allDone &&
      textAnalysis.detections.length === 0 &&
      textAnalysis.riskLevel === RISK_LEVELS.NONE &&
      attachments.every((a) => a.result?.ok && (a.result.analysis?.detections?.length || 0) === 0);

    if (allClean) {
      pendingAttachments = [];
      logEvent({
        platform: adapter.name,
        inputType: 'Prompt + Attachment',
        riskLevel: RISK_LEVELS.NONE,
        riskScore: 0,
        action: PRIVACY_ACTIONS.ALLOW,
        entityCount: 0,
        categories: [],
        summary: `No sensitive data found in prompt or ${attachments.length} attachment(s); allowed`
      });
      return { action: PRIVACY_ACTIONS.ALLOW, analysis: textAnalysis };
    }

    // Intercept Send/Next while finishing file screening or confirming masking
    event?.preventDefault?.();
    event?.stopImmediatePropagation?.();

    if (!allDone) {
      showToast('Screening attached file(s) before sending...');
    }

    const asyncFlow = (async () => {
      await Promise.all(attachments.map((a) => a.promise));

      const failedAtt = attachments.find((a) => !a.result?.ok && !a.result?.skipped);
      if (failedAtt) {
        const msg =
          failedAtt.result?.warning ||
          failedAtt.result?.error ||
          `Unable to screen attached file "${failedAtt.file.name}".`;
        showSentinelModal({
          mode: 'Block',
          inputType: `File "${failedAtt.file.name}"`,
          analysis: { detections: [], riskLevel: RISK_LEVELS.HIGH, riskScore: 80 },
          customError: msg
        });
        return { action: PRIVACY_ACTIONS.BLOCK, warning: msg };
      }

      const combinedDetections = [
        ...textAnalysis.detections,
        ...attachments.flatMap((a) =>
          (a.result?.analysis?.detections || []).map((d) => ({
            ...d,
            source: `${d.source} (${a.file.name})`
          }))
        )
      ];

      if (combinedDetections.length === 0 && textAnalysis.riskLevel === RISK_LEVELS.NONE) {
        pendingAttachments = [];
        updateFloatingPill(textAnalysis);
        if (autoSubmitAfterMask) {
          triggerPlatformSubmit(editorEl);
        }
        return { action: PRIVACY_ACTIONS.ALLOW, analysis: textAnalysis };
      }

      const rank = { None: 0, Low: 1, Medium: 2, High: 3 };
      let maxRisk = textAnalysis.riskLevel;
      let maxScore = textAnalysis.riskScore;
      for (const a of attachments) {
        const aRisk = a.result?.analysis?.riskLevel || 'None';
        if ((rank[aRisk] || 0) > (rank[maxRisk] || 0)) maxRisk = aRisk;
        maxScore = Math.max(maxScore, a.result?.analysis?.riskScore || 0);
      }

      const combinedAnalysis = {
        detections: combinedDetections,
        riskLevel: maxRisk,
        riskScore: maxScore,
        recommendedAction:
          currentSettings?.riskPolicies?.[maxRisk] ||
          textAnalysis.recommendedAction ||
          PRIVACY_ACTIONS.MASK,
        categories: [...new Set(combinedDetections.map((d) => d.category))]
      };
      updateFloatingPill(combinedAnalysis);

      const effectiveAction = combinedAnalysis.recommendedAction;
      if (effectiveAction === PRIVACY_ACTIONS.ALLOW) {
        pendingAttachments = [];
        if (autoSubmitAfterMask) {
          triggerPlatformSubmit(editorEl);
        }
        return { action: PRIVACY_ACTIONS.ALLOW, analysis: combinedAnalysis };
      }

      if (effectiveAction === PRIVACY_ACTIONS.MASK && currentSettings?.confirmBeforeMask === false) {
        const res = applyCombinedMaskAndSubmit({
          editorEl,
          rawText,
          textAnalysis,
          attachments,
          autoSubmit: autoSubmitAfterMask
        });
        return { action: PRIVACY_ACTIONS.MASK, analysis: combinedAnalysis, ...res };
      }

      const hasAnyBinaryRedaction = attachments.some((a) =>
        Boolean(
          (a.result?.redactedBytes && a.result.redactedBytes.length > 0) ||
            a.result?.redactedBytesBase64
        )
      );

      showSentinelModal({
        mode: effectiveAction === PRIVACY_ACTIONS.BLOCK ? 'Block' : 'Warn',
        inputType: 'Prompt & Attachment(s)',
        analysis: combinedAnalysis,
        maskButtonLabel: hasAnyBinaryRedaction ? 'Insert Masked Text & Send' : 'Mask & Send Safely',
        onMaskAndSend: () =>
          applyCombinedMaskAndSubmit({
            editorEl,
            rawText,
            textAnalysis,
            attachments,
            autoSubmit: autoSubmitAfterMask,
            preferTextForFiles: true
          }),
        onAttachRedacted: hasAnyBinaryRedaction
          ? () =>
              applyCombinedMaskAndSubmit({
                editorEl,
                rawText,
                textAnalysis,
                attachments,
                autoSubmit: autoSubmitAfterMask,
                preferTextForFiles: false
              })
          : null,
        attachRedactedLabel: 'Mask File & Send Safely',
        onAllowAnyway:
          effectiveAction !== PRIVACY_ACTIONS.BLOCK
            ? () => {
                pendingAttachments = [];
                logEvent({
                  platform: adapter.name,
                  inputType: 'Prompt + Attachment',
                  riskLevel: combinedAnalysis.riskLevel,
                  riskScore: combinedAnalysis.riskScore,
                  action: PRIVACY_ACTIONS.ALLOW,
                  entityCount: combinedDetections.length,
                  categories: combinedAnalysis.categories,
                  summary: `User chose to send unmasked prompt/attachments on ${adapter.name}`
                });
                if (autoSubmitAfterMask) {
                  triggerPlatformSubmit(editorEl);
                }
              }
            : null
      });

      return {
        action: effectiveAction === PRIVACY_ACTIONS.BLOCK ? PRIVACY_ACTIONS.BLOCK : PRIVACY_ACTIONS.WARN,
        analysis: combinedAnalysis
      };
    })();

    return { action: 'PendingScreening', promise: asyncFlow };
  }

  function findMatchingFileInput(fileObj) {
    const inputs = doc.querySelectorAll ? Array.from(doc.querySelectorAll('input[type="file"]')) : [];
    const ext = `.${String(fileObj?.name || '').split('.').pop().toLowerCase()}`;
    const mime = String(fileObj?.type || '').toLowerCase();

    for (const input of inputs) {
      if (input.isConnected === false) continue;
      const accept = String(input.getAttribute?.('accept') || input.accept || '').trim().toLowerCase();
      if (!accept) return input;
      const tokens = accept.split(',').map((t) => t.trim()).filter(Boolean);
      const matches = tokens.some((tok) => {
        if (tok === '*/*') return true;
        if (tok.endsWith('/*')) return mime.startsWith(tok.slice(0, -1));
        if (tok.startsWith('.')) return tok === ext;
        return tok === mime;
      });
      if (matches) return input;
    }
    return null;
  }

  function reattachFileToPlatform(fileObj, context = {}) {
    if (!fileObj) return false;
    const DataTransferCtor = win.DataTransfer || (typeof DataTransfer !== 'undefined' ? DataTransfer : null);
    if (!DataTransferCtor) return false;

    const dt = new DataTransferCtor();
    dt.items.add(fileObj);

    const dispatchInputChange = (inputEl) => {
      inputEl.files = dt.files;
      try {
        inputEl._valueTracker?.setValue?.('');
      } catch {
        // Ignore React tracker access errors
      }
      const EvtCtor = win.Event || Event;
      if (typeof inputEl.dispatchEvent === 'function') {
        inputEl.dispatchEvent(new EvtCtor('input', { bubbles: true }));
        inputEl.dispatchEvent(new EvtCtor('change', { bubbles: true }));
      }
      return true;
    };

    const dispatchDropOnTarget = (target) => {
      if (!target || typeof target.dispatchEvent !== 'function') return false;
      bypassNextFileEvent = true;
      try {
        const DragEvtCtor = win.DragEvent || win.Event || Event;
        for (const evtName of ['dragenter', 'dragover', 'drop']) {
          const evt = new DragEvtCtor(evtName, {
            bubbles: true,
            cancelable: true,
            dataTransfer: dt
          });
          if (!evt.dataTransfer) {
            try {
              Object.defineProperty(evt, 'dataTransfer', { value: dt });
            } catch {
              // Ignore read-only dataTransfer in restricted environments
            }
          }
          target.dispatchEvent(evt);
        }
        return true;
      } finally {
        setTimeout(() => {
          bypassNextFileEvent = false;
        }, 250);
      }
    };

    bypassNextFileEvent = true;
    try {
      const editorTarget = adapter.getPromptInput(doc) || context.targetEl || doc.body;
      const composerForm = editorTarget?.closest?.('form') || editorTarget;
      const attachmentScope = editorTarget?.closest?.('form') || editorTarget?.parentElement?.parentElement || editorTarget;

      if (context.source === 'input') {
        const connectedInput =
          context.inputEl && context.inputEl.tagName === 'INPUT' && context.inputEl.isConnected !== false
            ? context.inputEl
            : findMatchingFileInput(fileObj);
        if (connectedInput) {
          dispatchInputChange(connectedInput);
          // If React ignores synthetic input.change (e.g., isolated-world _valueTracker), fall back to composer drop
          setTimeout(() => {
            const attached = Boolean((attachmentScope?.textContent || '').includes(fileObj.name));
            if (!attached) {
              try {
                connectedInput.value = '';
              } catch {
                // Ignore read-only input value reset
              }
              dispatchDropOnTarget(composerForm || editorTarget);
            }
          }, 150);
          return true;
        }
        // Fallback when ChatGPT unmounts its popover file input after menu close
        return dispatchDropOnTarget(composerForm || editorTarget);
      }

      if (context.source === 'paste' && editorTarget && typeof editorTarget.dispatchEvent === 'function') {
        const ClipboardEvtCtor = win.ClipboardEvent || (typeof ClipboardEvent !== 'undefined' ? ClipboardEvent : null);
        if (ClipboardEvtCtor) {
          const pasteEvt = new ClipboardEvtCtor('paste', {
            bubbles: true,
            cancelable: true,
            clipboardData: dt
          });
          editorTarget.dispatchEvent(pasteEvt);
          return true;
        }
      }

      if ((context.source === 'drop' || context.source === 'paste') && editorTarget) {
        return dispatchDropOnTarget(editorTarget);
      }

      const fallbackInput = findMatchingFileInput(fileObj);
      if (fallbackInput) {
        return dispatchInputChange(fallbackInput);
      }
      return dispatchDropOnTarget(editorTarget);
    } finally {
      setTimeout(() => {
        bypassNextFileEvent = false;
      }, 250);
    }
  }

  async function processFileLocallyOrOffscreen(file) {
    const kind = classifyFile(file.name, file.type);
    if (kind === 'unsupported') {
      return { ok: false, kind, name: file.name, skipped: true };
    }
    if (kind === 'legacy-doc') {
      return {
        ok: false,
        kind,
        name: file.name,
        warning: `Legacy binary .doc files ("${file.name}") cannot be parsed safely in-browser. Convert to .docx or .pdf, or paste the text directly.`
      };
    }

    if (fileProcessor) {
      const buffer = typeof file.arrayBuffer === 'function' ? await file.arrayBuffer() : new ArrayBuffer(0);
      return await fileProcessor(
        { name: file.name, type: file.type, size: file.size ?? buffer.byteLength, buffer },
        currentSettings,
        sessionMapping
      );
    }

    // Plain-text files can be screened directly in content script without offscreen overhead
    if (kind === 'text') {
      if (file.size > MAX_TEXT_FILE_BYTES) {
        return {
          ok: false,
          kind,
          name: file.name,
          warning: `File "${file.name}" exceeds the 2 MB text screening limit.`
        };
      }
      const content = await file.text();
      const analysis = analyzeText(content, currentSettings);
      if (analysis.detections.length === 0) {
        return { ok: true, kind, name: file.name, extractedText: content, analysis, sanitizedText: content, mapping: { ...sessionMapping }, replacedCount: 0 };
      }
      const { sanitizedText, mapping, replacedCount } = maskPrompt(content, analysis.detections, sessionMapping);
      return { ok: true, kind, name: file.name, extractedText: content, analysis, sanitizedText, mapping, replacedCount };
    }

    // Binary PDF, DOCX, and images run inside the MV3 offscreen document via service worker
    const buffer = await file.arrayBuffer();
    const res = await sendMessageAsync(chromeApi, {
      type: 'PS_PROCESS_FILE',
      payload: {
        file: {
          name: file.name,
          type: file.type || '',
          size: file.size || buffer.byteLength,
          bytesBase64: uint8ToBase64(new Uint8Array(buffer))
        },
        settings: currentSettings
      }
    });
    if (!res) {
      return {
        ok: false,
        kind,
        name: file.name,
        warning: `Unable to screen "${file.name}" because the local offscreen processor is unavailable. Upload blocked for safety.`
      };
    }
    if (res.redactedBytesBase64 && !res.redactedBytes) {
      res.redactedBytes = base64ToUint8(res.redactedBytesBase64);
    }
    return res;
  }

  async function screenUploadedFile(file, context = {}) {
    if (!file || !isProtectionActive()) return { action: 'Skipped' };
    try {
      const kind = classifyFile(file.name, file.type);
      if (kind === 'unsupported') return { action: 'Unsupported' };

      if (kind !== 'text') {
        showToast(`Screening "${file.name}" locally...`);
      }

      const result = await processFileLocallyOrOffscreen(file);
      if (result.skipped) return { action: 'Unsupported' };

      if (!result.ok) {
        const msg = result.warning || result.error || `Blocked unscreened file "${file.name}".`;
        showToast(`Blocked "${file.name}": screening failed.`);
        logEvent({
          platform: adapter.name,
          inputType: `File (${file.name})`,
          riskLevel: RISK_LEVELS.HIGH,
          riskScore: 80,
          action: PRIVACY_ACTIONS.BLOCK,
          entityCount: 0,
          categories: [],
          summary: msg
        });
        showSentinelModal({
          mode: 'Block',
          inputType: `File "${file.name}"`,
          analysis: { detections: [], riskLevel: RISK_LEVELS.HIGH, riskScore: 80 },
          customError: msg
        });
        return { action: PRIVACY_ACTIONS.BLOCK, warning: msg };
      }

      const analysis = result.analysis;
      if (!analysis || analysis.detections.length === 0) {
        logEvent({
          platform: adapter.name,
          inputType: `File (${file.name})`,
          riskLevel: RISK_LEVELS.NONE,
          riskScore: 0,
          action: PRIVACY_ACTIONS.ALLOW,
          entityCount: 0,
          categories: [],
          summary: `Screened file ${file.name} — no sensitive data found`
        });
        showToast(`File "${file.name}" screened: Safe`);
        if (context.intercepted) {
          reattachFileToPlatform(file, context);
        }
        return { action: PRIVACY_ACTIONS.ALLOW, analysis };
      }

      const action = analysis.recommendedAction || PRIVACY_ACTIONS.WARN;
      logEvent({
        platform: adapter.name,
        inputType: `File (${file.name})`,
        riskLevel: analysis.riskLevel,
        riskScore: analysis.riskScore,
        action,
        entityCount: analysis.detections.length,
        categories: analysis.categories,
        summary: `Screened file ${file.name}: ${analysis.detections.length} sensitive item(s) detected (${action})`,
        maskedPreviews: analysis.detections.slice(0, 5).map((d) => ({
          category: d.category,
          preview: redactForDisplay(d.value)
        }))
      });

      const redactedBytes =
        result.redactedBytes instanceof Uint8Array
          ? result.redactedBytes
          : Array.isArray(result.redactedBytes) && result.redactedBytes.length > 0
            ? new Uint8Array(result.redactedBytes)
            : result.redactedBytesBase64
              ? base64ToUint8(result.redactedBytesBase64)
              : null;
      const hasRedactedFile = Boolean(redactedBytes && redactedBytes.length > 0);
      const FileCtor = win.File || (typeof File !== 'undefined' ? File : null);

      const attachRedactedBinary = () => {
        if (!hasRedactedFile || !FileCtor) return;
        mergeMapping(result.mapping || {});
        const scrubbedFile = new FileCtor(
          [redactedBytes],
          result.redactedName || `redacted-${file.name}`,
          { type: result.redactedMimeType || file.type || 'application/octet-stream' }
        );
        reattachFileToPlatform(scrubbedFile, context);
        showToast(`Masked sensitive data in "${file.name}" and attached "${scrubbedFile.name}".`);
      };

      // If silent auto-mask is enabled and we produced a scrubbed image/PDF, attach it directly
      if (action === PRIVACY_ACTIONS.MASK && currentSettings?.confirmBeforeMask === false && hasRedactedFile && FileCtor) {
        attachRedactedBinary();
        return { action: PRIVACY_ACTIONS.MASK, analysis, result, autoAttachedRedacted: true };
      }

      showSentinelModal({
        mode: action === PRIVACY_ACTIONS.BLOCK ? 'Block' : 'Warn',
        inputType: `File "${file.name}"`,
        analysis,
        maskButtonLabel: hasRedactedFile
          ? `Attach Masked ${kind === 'docx' ? 'DOCX' : 'Image'}`
          : 'Insert Masked Text',
        onMaskAndSend: () => {
          mergeMapping(result.mapping || {});
          const editorEl = adapter.getPromptInput(doc);
          if (editorEl) {
            const existing = adapter.readPromptText(editorEl);
            const prefix = existing ? `${existing}\n\n` : '';
            adapter.writePromptText(
              editorEl,
              `${prefix}[Sanitized content from ${file.name}]:\n${result.sanitizedText}`,
              doc,
              win
            );
          }
          showToast(`Inserted sanitized text from "${file.name}" into prompt.`);
        },
        onAttachRedacted: hasRedactedFile && FileCtor ? attachRedactedBinary : null,
        attachRedactedLabel:
          kind === 'docx'
            ? 'Attach Redacted DOCX'
            : 'Attach Redacted Image',
        onAllowAnyway:
          action !== PRIVACY_ACTIONS.BLOCK && context.intercepted
            ? () => {
                reattachFileToPlatform(file, context);
                showToast(`Attached original "${file.name}" per user confirmation.`);
              }
            : null
      });

      return { action, analysis, result };
    } catch (err) {
      console.error('[PROMPT SENTINEL] File screening error:', err);
      return { action: 'Error', error: String(err) };
    }
  }

  /**
   * Lets uploaded files attach directly to the ChatGPT/Gemini composer without blocking,
   * while queuing background screening so clicking Send/Next masks sensitive contents.
   */
  function interceptFileUploadEvent(_e, filesList, context) {
    if (bypassNextFileEvent || !isProtectionActive() || !filesList?.length) return false;
    const files = Array.from(filesList);
    const screenable = files.filter((f) => classifyFile(f.name, f.type) !== 'unsupported');
    if (screenable.length === 0) return false;

    for (const file of screenable) {
      const entry = {
        file,
        context: { ...context, intercepted: true },
        status: 'pending',
        result: null,
        promise: null
      };
      entry.promise = processFileLocallyOrOffscreen(file)
        .then((res) => {
          entry.status = 'done';
          entry.result = res;
          if (res?.ok && res.analysis?.detections?.length > 0) {
            updateFloatingPill(res.analysis);
          }
          return res;
        })
        .catch((err) => {
          entry.status = 'done';
          entry.result = { ok: false, error: String(err?.message || err) };
          return entry.result;
        });
      pendingAttachments.push(entry);
    }
    return true;
  }

  function isEditableOrUiNode(node) {
    const el = node.nodeType === 1 ? node : node.parentElement;
    if (!el || typeof el.closest !== 'function') return true;
    if (el.closest('#ps-modal-backdrop, #ps-floating-pill, #ps-toast')) return true;
    if (el.closest('textarea, input, [contenteditable="true"], [role="textbox"]')) return true;
    return false;
  }

  function restoreResponseTree(root) {
    if (!isProtectionActive() || !currentSettings?.autoRestore) return 0;
    if (!root || Object.keys(sessionMapping).length === 0) return 0;

    let totalRestored = 0;
    try {
      const showTextFilter = win.NodeFilter?.SHOW_TEXT ?? 4;
      const filterAccept = win.NodeFilter?.FILTER_ACCEPT ?? 1;
      const filterReject = win.NodeFilter?.FILTER_REJECT ?? 2;

      const walker = doc.createTreeWalker(root, showTextFilter, {
        acceptNode(node) {
          if (!node.nodeValue || !node.nodeValue.includes('[')) return filterReject;
          if (isEditableOrUiNode(node)) return filterReject;
          return filterAccept;
        }
      });

      const nodesToUpdate = [];
      let current;
      while ((current = walker.nextNode())) {
        nodesToUpdate.push(current);
      }

      for (const textNode of nodesToUpdate) {
        const { restoredText, restoredCount } = restoreText(textNode.nodeValue, sessionMapping);
        if (restoredCount > 0 && restoredText !== textNode.nodeValue) {
          textNode.nodeValue = restoredText;
          if (textNode.parentElement) {
            textNode.parentElement.setAttribute('data-ps-restored', 'true');
            textNode.parentElement.title = 'Original sensitive values restored locally by PROMPT SENTINEL';
          }
          totalRestored += restoredCount;
        }
      }

      if (totalRestored > 0) {
        showToast(`Restored ${totalRestored} protected value(s) locally in ${adapter.name} response.`);
      }
    } catch (err) {
      console.error('[PROMPT SENTINEL] Response restoration error:', err);
    }
    return totalRestored;
  }

  function setupEventListeners() {
    const eventTarget = typeof win?.addEventListener === 'function' ? win : doc;

    eventTarget.addEventListener(
      'input',
      (e) => {
        if (!isProtectionActive() || !currentSettings?.realTimeScreening) return;
        const editorEl = adapter.getPromptInput(doc);
        if (!editorEl) return;
        if (e.target !== editorEl && !editorEl.contains(e.target)) return;

        clearTimeout(liveScanTimer);
        liveScanTimer = setTimeout(() => {
          const text = adapter.readPromptText(editorEl);
          const analysis = analyzeText(text, currentSettings);
          updateFloatingPill(analysis);
        }, 220);
      },
      true
    );

    eventTarget.addEventListener(
      'keydown',
      (e) => {
        if (e.key !== 'Enter' || e.shiftKey || e.isComposing) return;
        const editorEl = adapter.getPromptInput(doc);
        if (!editorEl) return;
        if (e.target === editorEl || editorEl.contains(e.target)) {
          handleSubmissionAttempt(e);
        }
      },
      true
    );

    eventTarget.addEventListener(
      'click',
      (e) => {
        const sendBtn = adapter.getSendButton(doc);
        if (sendBtn && (e.target === sendBtn || sendBtn.contains(e.target))) {
          handleSubmissionAttempt(e);
          return;
        }
        const clickedBtn = e.target?.closest?.('button');
        const editorEl = adapter.getPromptInput(doc);
        const editorForm = editorEl?.closest?.('form');
        if (clickedBtn && editorForm && editorForm.contains(clickedBtn)) {
          const aria = String(clickedBtn.getAttribute?.('aria-label') || '').toLowerCase();
          if (aria.includes('remove') || aria.includes('delete')) {
            // Drop stale pending attachments if the user removes an uploaded chip before sending
            setTimeout(() => {
              const formText = editorForm.textContent || '';
              pendingAttachments = pendingAttachments.filter((a) => formText.includes(a.file.name));
            }, 50);
            return;
          }
          if (clickedBtn.type === 'submit') {
            handleSubmissionAttempt(e);
          }
        }
      },
      true
    );

    eventTarget.addEventListener(
      'submit',
      (e) => {
        const editorEl = adapter.getPromptInput(doc);
        if (!editorEl) return;
        if (e.target?.contains?.(editorEl)) {
          handleSubmissionAttempt(e);
        }
      },
      true
    );

    eventTarget.addEventListener(
      'change',
      (e) => {
        const target = e.target;
        if (target && target.tagName === 'INPUT' && target.type === 'file' && target.files?.length) {
          interceptFileUploadEvent(e, target.files, { source: 'input', inputEl: target });
        }
      },
      true
    );

    eventTarget.addEventListener(
      'drop',
      (e) => {
        if (e.dataTransfer?.files?.length) {
          interceptFileUploadEvent(e, e.dataTransfer.files, { source: 'drop', targetEl: e.target });
        }
      },
      true
    );

    eventTarget.addEventListener(
      'paste',
      (e) => {
        const dtFiles = e.clipboardData?.files?.length ? Array.from(e.clipboardData.files) : [];
        const itemFiles = e.clipboardData?.items?.length
          ? Array.from(e.clipboardData.items)
              .filter((item) => item.kind === 'file')
              .map((item) => item.getAsFile?.())
              .filter(Boolean)
          : [];
        const files = dtFiles.length > 0 ? dtFiles : itemFiles;
        if (files.length > 0) {
          interceptFileUploadEvent(e, files, { source: 'paste', targetEl: e.target });
        }
      },
      true
    );

    const ObserverCtor = win.MutationObserver || (typeof MutationObserver !== 'undefined' ? MutationObserver : null);
    if (ObserverCtor && doc.body) {
      observer = new ObserverCtor((mutations) => {
        if (!isProtectionActive() || !currentSettings?.autoRestore) return;
        if (Object.keys(sessionMapping).length === 0) return;

        for (const mutation of mutations) {
          if (mutation.type === 'characterData' && mutation.target) {
            restoreResponseTree(mutation.target.parentElement || mutation.target);
          } else if (mutation.addedNodes?.length) {
            for (const node of mutation.addedNodes) {
              if (node.nodeType === 1) {
                restoreResponseTree(node);
              } else if (node.nodeType === 3 && node.parentElement) {
                restoreResponseTree(node.parentElement);
              }
            }
          }
        }
      });

      observer.observe(doc.body, {
        childList: true,
        subtree: true,
        characterData: true
      });
    }
  }

  async function init() {
    ensureFloatingUI();
    updateFloatingPill(null);
    setupEventListeners();

    currentSettings = await getSettings();
    const editorEl = adapter.getPromptInput(doc);
    if (editorEl) {
      updateFloatingPill(analyzeText(adapter.readPromptText(editorEl), currentSettings));
    }

    safeSendMessage(chromeApi, { type: 'PS_GET_TAB_MAPPING' }, (res) => {
      if (res?.ok && res.mapping) {
        sessionMapping = res.mapping;
        for (const root of adapter.getResponseRoots(doc)) {
          restoreResponseTree(root);
        }
      }
    });

    subscribeStorageChanges(async () => {
      currentSettings = await getSettings();
      const activeEditor = adapter.getPromptInput(doc);
      if (activeEditor) {
        updateFloatingPill(analyzeText(adapter.readPromptText(activeEditor), currentSettings));
      } else {
        updateFloatingPill(null);
      }
    });
  }

  return {
    init,
    setSettings,
    getSessionMapping,
    getPendingAttachments: () => [...pendingAttachments],
    handleSubmissionAttempt,
    restoreResponseTree,
    screenUploadedFile,
    interceptFileUploadEvent
  };
}

export function startSentinelForPlatform(adapter) {
  const controller = createSentinelController({ adapter });
  controller.init();
  return controller;
}
