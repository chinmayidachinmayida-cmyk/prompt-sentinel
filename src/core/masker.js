import { ENTITY_CATEGORIES } from './config.js';

/**
 * Replaces detected sensitive spans in `text` with deterministic placeholders
 * like [PERSON_1], [EMAIL_1], [AMOUNT_1] and returns the sanitized prompt
 * alongside a reversible placeholder->original mapping.
 */
export function maskPrompt(text, detections, existingMapping = {}, options = {}) {
  if (!text || !detections || detections.length === 0) {
    return {
      sanitizedText: text,
      mapping: { ...existingMapping },
      replacedCount: 0
    };
  }

  const padLength = options.padding || (options.useThreeDigitPadding ? 3 : 1);
  const mapping = { ...existingMapping };
  const valueToPlaceholder = new Map();
  const categoryCounters = {};

  // Seed reverse map and counters from existing session mappings
  for (const [placeholder, original] of Object.entries(mapping)) {
    valueToPlaceholder.set(original, placeholder);
    const match = /^\[([A-Z_]+)_(\d+)\]$/.exec(placeholder);
    if (match) {
      const [, prefix, numStr] = match;
      categoryCounters[prefix] = Math.max(categoryCounters[prefix] || 0, Number(numStr));
    }
  }

  // Sort detections by start offset ascending
  const sorted = [...detections].sort((a, b) => a.start - b.start);

  let result = '';
  let cursor = 0;
  let replacedCount = 0;

  for (const det of sorted) {
    if (det.start < cursor) continue; // skip overlapping span if any
    const rawValue = text.slice(det.start, det.end);
    if (!rawValue) continue;

    let placeholder = valueToPlaceholder.get(rawValue);
    if (!placeholder) {
      const meta = ENTITY_CATEGORIES[det.category] || { placeholderPrefix: det.category || 'DATA' };
      const prefix = meta.placeholderPrefix;
      categoryCounters[prefix] = (categoryCounters[prefix] || 0) + 1;
      const numStr = padLength > 1 ? String(categoryCounters[prefix]).padStart(padLength, '0') : String(categoryCounters[prefix]);
      placeholder = `[${prefix}_${numStr}]`;
      mapping[placeholder] = rawValue;
      valueToPlaceholder.set(rawValue, placeholder);
    }

    result += text.slice(cursor, det.start) + placeholder;
    cursor = det.end;
    replacedCount += 1;
  }

  result += text.slice(cursor);

  return {
    sanitizedText: result,
    mapping,
    replacedCount
  };
}

/**
 * Restores placeholders in an AI-generated response using the local browser mapping.
 */
export function restoreText(text, mapping) {
  if (!text || !mapping || Object.keys(mapping).length === 0) {
    return { restoredText: text, restoredCount: 0 };
  }

  let restoredText = text;
  let restoredCount = 0;

  for (const [placeholder, originalValue] of Object.entries(mapping)) {
    if (restoredText.includes(placeholder)) {
      const escaped = placeholder.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const regex = new RegExp(escaped, 'g');
      const matches = restoredText.match(regex);
      if (matches) {
        restoredCount += matches.length;
        restoredText = restoredText.replace(regex, () => originalValue);
      }
    }
  }

  return { restoredText, restoredCount };
}

/**
 * Produces a redacted preview string (e.g., "a***@gmail.com") for safe display in logs.
 */
export function redactForDisplay(value) {
  if (!value) return '';
  if (value.length <= 4) return '*'.repeat(value.length);
  if (value.length <= 8) return `${value[0]}${'*'.repeat(value.length - 2)}${value[value.length - 1]}`;
  return `${value.slice(0, 2)}${'*'.repeat(Math.min(8, value.length - 4))}${value.slice(-2)}`;
}
