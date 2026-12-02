import nlp from 'compromise';
import { DEFAULT_SETTINGS, ENTITY_CATEGORIES, PRIVACY_ACTIONS, RISK_LEVELS } from './config.js';

/**
 * Contextual keywords that indicate a prompt may involve confidential business,
 * financial, healthcare, or security-sensitive data.
 */
const CONTEXT_HIGH_SIGNALS = [
  'confidential',
  'internal only',
  'do not share',
  'proprietary',
  'secret',
  'private key',
  'credentials',
  'production',
  'prod env',
  'salary',
  'payroll',
  'patient',
  'diagnosis',
  'medical record',
  'bank account',
  'pending payment',
  'invoice',
  'wire transfer',
  'ssn',
  'tax id',
  "driver's license",
  'driving licence',
  'aadhaar',
  'pan card',
  'passport',
  'identity card',
  'id card'
];

/**
 * Common technology and AI platform names that Compromise.js may tag as entities
 * but should not be treated as personal data.
 */
const NER_STOPWORDS = new Set([
  'chatgpt',
  'openai',
  'gemini',
  'google',
  'claude',
  'anthropic',
  'microsoft',
  'copilot',
  'llama',
  'python',
  'javascript',
  'typescript',
  'react',
  'node',
  'chrome',
  'sentinel',
  'prompt',
  'json',
  'html',
  'css',
  'api',
  'sql',
  'http',
  'https'
]);

const RISK_RANK = {
  None: 0,
  Low: 1,
  Medium: 2,
  High: 3
};

/**
 * Validates payment card digit strings using the standard Luhn checksum
 * to prevent random long numbers from triggering false positives.
 */
function luhnCheck(digits) {
  let sum = 0;
  let shouldDouble = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let digit = Number(digits[i]);
    if (shouldDouble) {
      digit *= 2;
      if (digit > 9) digit -= 9;
    }
    sum += digit;
    shouldDouble = !shouldDouble;
  }
  return sum % 10 === 0;
}

/**
 * Helper to execute a global Regular Expression against `text` and push
 * normalized detection objects with exact character offsets.
 */
function addRegexMatches(text, regex, category, risk, source, detections, groupIndex = 0, validator = null) {
  regex.lastIndex = 0;
  let match;
  while ((match = regex.exec(text)) !== null) {
    const target = groupIndex > 0 && match[groupIndex] ? match[groupIndex] : match[0];
    if (!target) continue;

    let start = match.index;
    if (groupIndex > 0 && match[groupIndex]) {
      const subIdx = match[0].indexOf(match[groupIndex]);
      if (subIdx >= 0) start += subIdx;
    }
    const end = start + target.length;

    if (validator && !validator(target, text, start, end)) continue;

    detections.push({
      category,
      risk,
      source,
      value: target,
      start,
      end,
      priority: RISK_RANK[risk] * 10 + (groupIndex > 0 ? 5 : 2)
    });
  }
}

/**
 * Layer 1: Pattern-Based Detection using Regular Expressions.
 * Detects API keys, passwords, cards, bank/UPI details, amounts, IDs, emails, phones, and IPs.
 */
function detectPatterns(text, detectors) {
  const detections = [];

  if (detectors.apiKeys) {
    // OpenAI / Anthropic / Stripe secret keys
    addRegexMatches(text, /\bsk-(?:proj-|svcacct-|ant-[a-z0-9]+-)?[A-Za-z0-9_-]{20,}\b/g, 'API_KEY', RISK_LEVELS.HIGH, 'Pattern (API Secret Key)', detections);
    // Google / Gemini API keys
    addRegexMatches(text, /\bAIza[0-9A-Za-z\-_]{30,45}\b/g, 'API_KEY', RISK_LEVELS.HIGH, 'Pattern (Google API Key)', detections);
    // GitHub Personal Access Tokens
    addRegexMatches(text, /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g, 'API_KEY', RISK_LEVELS.HIGH, 'Pattern (GitHub Token)', detections);
    // AWS Access Key IDs
    addRegexMatches(text, /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, 'API_KEY', RISK_LEVELS.HIGH, 'Pattern (AWS Access Key)', detections);
    // Slack Tokens
    addRegexMatches(text, /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/g, 'API_KEY', RISK_LEVELS.HIGH, 'Pattern (Slack Token)', detections);
    // JSON Web Tokens (JWT)
    addRegexMatches(text, /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, 'API_KEY', RISK_LEVELS.HIGH, 'Pattern (JWT Token)', detections);
    // PEM Private Key Headers
    addRegexMatches(text, /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/g, 'API_KEY', RISK_LEVELS.HIGH, 'Pattern (Private Key Header)', detections);
    // Generic key=value / key: value assignments
    addRegexMatches(
      text,
      /\b(?:api[_-]?key|secret[_-]?key|access[_-]?token|auth[_-]?token|client[_-]?secret|bearer)\s*[:=]\s*["']?([A-Za-z0-9_\-./+=]{8,})["']?/gi,
      'API_KEY',
      RISK_LEVELS.HIGH,
      'Pattern (Secret Assignment)',
      detections,
      1
    );
  }

  if (detectors.passwords) {
    // Matches "password is xyz", "password: xyz", "pwd=xyz", "passcode is 1234"
    addRegexMatches(
      text,
      /\b(?:password|passwd|pwd|passcode|passphrase)\s*(?:is|:|=)\s*["']?([^\s"',;]{4,})["']?/gi,
      'PASSWORD',
      RISK_LEVELS.HIGH,
      'Pattern (Password/Credential)',
      detections,
      1,
      (val) => !/^\[PASSWORD_\d+\]$/.test(val)
    );
  }

  if (detectors.financial) {
    // Credit / Debit cards (13-19 digits, verified via Luhn checksum)
    addRegexMatches(
      text,
      /\b(?:\d[ -]?){12,18}\d\b/g,
      'CARD',
      RISK_LEVELS.HIGH,
      'Pattern (Payment Card + Luhn)',
      detections,
      0,
      (val) => {
        const digits = val.replace(/\D/g, '');
        return digits.length >= 13 && digits.length <= 19 && luhnCheck(digits);
      }
    );

    // Bank Account numbers labeled explicitly (9-18 digits)
    addRegexMatches(
      text,
      /\b(?:account(?:\s+number|\s+no\.?)?|acct(?:\s+no\.?)?|a\/c)\s*(?:is|:|=|#)?\s*(\d{9,18})\b/gi,
      'BANK',
      RISK_LEVELS.HIGH,
      'Pattern (Bank Account Number)',
      detections,
      1
    );

    // CVV / Security Code when explicitly labeled
    addRegexMatches(
      text,
      /\b(?:cvv|cvc)\s*(?:is|:|=)?\s*(\d{3,4})\b/gi,
      'CARD',
      RISK_LEVELS.HIGH,
      'Pattern (Card CVV)',
      detections,
      1
    );

    // UPI IDs (e.g., alex@okicici, merchant@ybl)
    addRegexMatches(
      text,
      /\b[a-zA-Z0-9._-]{2,}@(?:okaxis|okicici|okhdfcbank|oksbi|ybl|ibl|axl|paytm|upi|apl|icici|sbi|hdfcbank)\b/gi,
      'BANK',
      RISK_LEVELS.HIGH,
      'Pattern (UPI ID)',
      detections
    );

    // Indian IFSC Codes
    addRegexMatches(
      text,
      /\b[A-Z]{4}0[A-Z0-9]{6}\b/g,
      'BANK',
      RISK_LEVELS.HIGH,
      'Pattern (IFSC Code)',
      detections
    );

    // Currency amounts (₹1,00,000, $500, Rs. 2,500, INR 10000, EUR 450)
    addRegexMatches(
      text,
      /(?:₹|€|£|\$|Rs\.?|INR|USD|EUR|GBP)\s?\d[\d,]*(?:\.\d{1,2})?(?:\s?(?:k|K|M|B|lakhs?|crores?))?\b/g,
      'AMOUNT',
      RISK_LEVELS.MEDIUM,
      'Pattern (Financial Amount)',
      detections
    );
  }

  if (detectors.govIds) {
    // Indian PAN
    addRegexMatches(text, /\b[A-Z]{5}[0-9]{4}[A-Z]\b/g, 'GOV_ID', RISK_LEVELS.HIGH, 'Pattern (PAN Card)', detections);
    // Indian Aadhaar (12 digits separated by space or hyphen)
    addRegexMatches(text, /\b[2-9][0-9]{3}[\s-][0-9]{4}[\s-][0-9]{4}\b/g, 'GOV_ID', RISK_LEVELS.HIGH, 'Pattern (Aadhaar Number)', detections);
    // US SSN
    addRegexMatches(text, /\b\d{3}-\d{2}-\d{4}\b/g, 'GOV_ID', RISK_LEVELS.HIGH, 'Pattern (SSN)', detections);
    // Driver's License (labeled DL No / DLN or standard formats like DL1234567890 / DL-SSYYYYNNNNNNN)
    addRegexMatches(
      text,
      /\b(?:DL\s*(?:No\.?|Number)?\s*[:#-]?\s*|DLN\s*[:#-]?\s*|(?:driving|driver'?s)\s*licen[sc]e\s*(?:no\.?|number)?\s*[:#-]?\s*)([A-Z]{2}[0-9]{2}[0-9A-Z]{7,12}|DL[0-9]{8,14}|[A-Z][0-9]{7,12})\b/gi,
      'GOV_ID',
      RISK_LEVELS.HIGH,
      "Pattern (Driver's License)",
      detections,
      1
    );
    addRegexMatches(
      text,
      /\bDL[0-9]{8,14}\b|\b[A-Z]{2}[0-9]{2}[\s-][0-9]{11}\b/g,
      'GOV_ID',
      RISK_LEVELS.HIGH,
      "Pattern (Driver's License)",
      detections
    );
    // Passport numbers (labeled or Indian standard format)
    addRegexMatches(
      text,
      /\b(?:passport\s*(?:no\.?|number)?\s*[:#-]?\s*)([A-PR-WYa-pr-wy][0-9]{7,8})\b/gi,
      'GOV_ID',
      RISK_LEVELS.HIGH,
      'Pattern (Passport Number)',
      detections,
      1
    );
    addRegexMatches(
      text,
      /\b[A-PR-WYa-pr-wy][1-9]\d\s?\d{4}[1-9]\b/g,
      'GOV_ID',
      RISK_LEVELS.HIGH,
      'Pattern (Passport Number)',
      detections
    );
  }

  if (detectors.dates !== false) {
    // Explicitly labeled Date of Birth (e.g. DOB: 12-05-2001, Date of Birth: 1995/10/24)
    addRegexMatches(
      text,
      /\b(?:DOB|Date\s*of\s*Birth|Birth\s*Date)\s*[:#-]?\s*(\d{1,2}[-/.]\d{1,2}[-/.]\d{2,4}|(?:19|20)\d{2}[-/.]\d{1,2}[-/.]\d{1,2})\b/gi,
      'DATE',
      RISK_LEVELS.MEDIUM,
      'Pattern (Date of Birth)',
      detections,
      1
    );
  }

  if (detectors.emails) {
    addRegexMatches(
      text,
      /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g,
      'EMAIL',
      RISK_LEVELS.MEDIUM,
      'Pattern (Email)',
      detections
    );
  }

  if (detectors.phones) {
    const isDateOrIp = (val) =>
      /^\d{1,3}(?:\.\d{1,3}){3}$/.test(val) ||
      /^(?:19|20)\d{2}[-./]\d{1,2}[-./]\d{1,2}$/.test(val) ||
      /^\d{1,2}[-./]\d{1,2}[-./](?:19|20)\d{2}$/.test(val);

    // Explicitly labeled landline / telephone / fax numbers (supports 6-13 digits including local 7/8-digit landlines)
    addRegexMatches(
      text,
      /\b(?:landline|telephone|tel|fax|(?:office|desk|home|work)\s*(?:no\.?|number|phone)|phone(?:\s+no\.?|\s+number)?)\s*(?:is|:|=|#)?\s*(\+?\d[\d\s().-]{5,18}\d)\b/gi,
      'PHONE',
      RISK_LEVELS.MEDIUM,
      'Pattern (Landline / Phone Number)',
      detections,
      1,
      (val, fullText, start, end) => {
        if (isDateOrIp(val.trim())) return false;
        const digits = val.replace(/\D/g, '');
        if (digits.length < 6 || digits.length > 13) return false;
        const charBefore = start > 0 ? fullText[start - 1] : '';
        const charAfter = end < fullText.length ? fullText[end] : '';
        if (charBefore === '₹' || charBefore === '$' || /\d/.test(charBefore) || /\d/.test(charAfter)) return false;
        return true;
      }
    );

    // STD / Area-code landlines (e.g., 022-23456789, +91 22 2345 6789, (044) 2815-1234, +44 20 7946 0958, 1-800-555-0199)
    // and mobile numbers (+91 9876543210, 9876543210, 02223456789)
    addRegexMatches(
      text,
      /(?:\+\d{1,3}[\s.-]?|1[\s.-])?(?:\(\d{1,5}\)[\s.-]?|\d{1,5}[\s.-])\d{3,8}(?:[\s.-]\d{3,5})?(?!\w)|(?:\+91[\s-]?)?[6-9]\d{9}\b|\b0[1-9]\d{9}\b/g,
      'PHONE',
      RISK_LEVELS.MEDIUM,
      'Pattern (Phone / Landline Number)',
      detections,
      0,
      (val, fullText, start, end) => {
        if (isDateOrIp(val.trim())) return false;
        const digits = val.replace(/\D/g, '');
        if (digits.length < 10 || digits.length > 13) return false;
        const charBefore = start > 0 ? fullText[start - 1] : '';
        const charAfter = end < fullText.length ? fullText[end] : '';
        if (charBefore === '₹' || charBefore === '$' || /\d/.test(charBefore) || /\d/.test(charAfter)) return false;
        return true;
      }
    );
  }

  if (detectors.ipAddresses) {
    addRegexMatches(
      text,
      /\b(?:(?:25[0-5]|2[0-4]\d|1?\d\d?)\.){3}(?:25[0-5]|2[0-4]\d|1?\d\d?)\b/g,
      'IP_ADDRESS',
      RISK_LEVELS.LOW,
      'Pattern (IPv4 Address)',
      detections
    );
  }

  return detections;
}

/**
 * Normalizes Compromise.js NER offset results and strips trailing punctuation
 * or false positives such as existing placeholders and tech keywords.
 */
function extractNlpOffsets(matches, category, risk, source, detections, text) {
  for (const item of matches) {
    const start = item?.offset?.start;
    const length = item?.offset?.length;
    if (typeof start !== 'number' || typeof length !== 'number' || length <= 1) continue;

    const raw = text.slice(start, start + length);
    const trimmed = raw.replace(/[.,;:!?)\]]+$/, '');
    const adjustedEnd = start + trimmed.length;
    const clean = trimmed.trim();
    if (clean.length < 2) continue;

    if (/^\[[A-Z_]+_\d+\]$/.test(clean)) continue;
    if (NER_STOPWORDS.has(clean.toLowerCase())) continue;

    const prevChar = start > 0 ? text[start - 1] : ' ';
    const nextChar = adjustedEnd < text.length ? text[adjustedEnd] : ' ';
    if (prevChar === '@' || nextChar === '@') continue;

    detections.push({
      category,
      risk,
      source,
      value: clean,
      start: start + (trimmed.length - trimmed.trimStart().length),
      end: adjustedEnd,
      priority: RISK_RANK[risk] * 10 + 1
    });
  }
}

/**
 * Layer 2: Basic Natural Language Processing / Named Entity Recognition via Compromise.js.
 * Identifies person names, organizations, and locations.
 */
function detectNerEntities(text, detectors) {
  const detections = [];
  if (!detectors.nerPerson && !detectors.nerOrg && !detectors.nerLocation) {
    return detections;
  }

  const doc = nlp(text);

  if (detectors.nerPerson) {
    const people = doc.people().json({ offset: true });
    extractNlpOffsets(people, 'PERSON', RISK_LEVELS.LOW, 'NER (Compromise.js)', detections, text);

    // Also catch explicitly labeled names (e.g., "Name: Priya Nair", "Contact: Chinmay") common in screenshots/forms/OCR
    const NON_NAME_WORDS = new Set([
      'none', 'null', 'na', 'n/a', 'unknown', 'anonymous', 'admin', 'user',
      'customer', 'employee', 'patient', 'email', 'phone', 'address', 'true', 'false'
    ]);
    addRegexMatches(
      text,
      /\b(?:full\s*name|first\s*name|last\s*name|customer\s*name|employee\s*name|patient\s*name|contact\s*name|sender|recipient|name|contact)\s*(?:is|:|=)\s*([A-Za-z][A-Za-z.'-]{1,24}(?:\s+[A-Za-z][A-Za-z.'-]{1,24}){0,3})(?=$|[\r\n,;()|])/gim,
      'PERSON',
      RISK_LEVELS.LOW,
      'Pattern (Labeled Person Name)',
      detections,
      1,
      (val) => {
        const clean = val.trim();
        if (clean.length < 2) return false;
        const lower = clean.toLowerCase();
        if (NON_NAME_WORDS.has(lower) || NER_STOPWORDS.has(lower)) return false;
        return true;
      }
    );
  }

  if (detectors.nerOrg) {
    const orgs = doc.organizations().json({ offset: true });
    extractNlpOffsets(orgs, 'ORG', RISK_LEVELS.LOW, 'NER (Compromise.js)', detections, text);
  }

  if (detectors.nerLocation) {
    const places = doc.places().json({ offset: true });
    extractNlpOffsets(places, 'LOCATION', RISK_LEVELS.LOW, 'NER (Compromise.js)', detections, text);
  }

  return detections;
}

/**
 * Layer 3a: Custom user-defined keyword detection.
 */
function detectCustomKeywords(text, customKeywords = []) {
  const detections = [];
  for (const kw of customKeywords) {
    const term = String(kw || '').trim();
    if (!term) continue;
    const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const regex = new RegExp(`\\b${escaped}\\b`, 'gi');
    addRegexMatches(text, regex, 'CUSTOM', RISK_LEVELS.MEDIUM, 'Custom Policy Keyword', detections);
  }
  return detections;
}

/**
 * Ensures overlapping detections resolve cleanly by keeping the highest-priority
 * (and longest) match so replacements never corrupt string indices.
 */
function resolveOverlaps(detections) {
  const sorted = [...detections].sort((a, b) => {
    if (b.priority !== a.priority) return b.priority - a.priority;
    const lenDiff = (b.end - b.start) - (a.end - a.start);
    if (lenDiff !== 0) return lenDiff;
    return a.start - b.start;
  });

  const accepted = [];
  for (const cand of sorted) {
    const overlaps = accepted.some((acc) => cand.start < acc.end && cand.end > acc.start);
    if (!overlaps) {
      accepted.push(cand);
    }
  }

  return accepted.sort((a, b) => a.start - b.start);
}

/**
 * Layer 3b: Contextual Analysis & Risk Calculation (None / Low / Medium / High).
 * Combines entity severity, diversity of sensitive categories, and contextual phrases.
 */
function assessContextAndRisk(text, detections, detectors) {
  const lower = text.toLowerCase();
  const matchedContextSignals = detectors.contextualAnalysis
    ? CONTEXT_HIGH_SIGNALS.filter((sig) => lower.includes(sig))
    : [];

  if (detections.length === 0 && matchedContextSignals.length === 0) {
    return {
      riskLevel: RISK_LEVELS.NONE,
      riskScore: 0,
      contextSignals: [],
      riskReasons: ['No sensitive patterns or contextual risk signals found.']
    };
  }

  let maxRiskRank = 0;
  let score = 0;
  const riskReasons = [];

  for (const det of detections) {
    const rank = RISK_RANK[det.risk] || 1;
    maxRiskRank = Math.max(maxRiskRank, rank);
    score += rank === 3 ? 40 : rank === 2 ? 22 : 12;
  }

  if (detections.length > 0) {
    riskReasons.push(`Detected ${detections.length} sensitive item(s) across ${new Set(detections.map((d) => d.category)).size} category(ies).`);
  }

  const distinctCategories = new Set(detections.map((d) => d.category)).size;
  if (distinctCategories >= 3) {
    score += 15;
    maxRiskRank = Math.max(maxRiskRank, RISK_RANK[RISK_LEVELS.MEDIUM]);
    riskReasons.push('Combined multiple PII/financial categories in a single prompt.');
  }

  if (matchedContextSignals.length > 0) {
    score += matchedContextSignals.length * 12;
    riskReasons.push(`Contextual sensitivity terms detected: ${matchedContextSignals.join(', ')}.`);
    if (detections.length > 0 && maxRiskRank === RISK_RANK[RISK_LEVELS.LOW]) {
      maxRiskRank = RISK_RANK[RISK_LEVELS.MEDIUM];
    } else if (detections.length >= 2 && score >= 70 && maxRiskRank >= RISK_RANK[RISK_LEVELS.MEDIUM]) {
      maxRiskRank = RISK_RANK[RISK_LEVELS.HIGH];
    }
  }

  score = Math.min(100, score);
  const riskLevel =
    maxRiskRank >= 3
      ? RISK_LEVELS.HIGH
      : maxRiskRank === 2
        ? RISK_LEVELS.MEDIUM
        : maxRiskRank === 1 || matchedContextSignals.length > 0
          ? RISK_LEVELS.LOW
          : RISK_LEVELS.NONE;

  return {
    riskLevel,
    riskScore: score,
    contextSignals: matchedContextSignals,
    riskReasons
  };
}

/**
 * Main entry point for prompt/file screening.
 * Returns detections, calculated risk level (None/Low/Medium/High), score,
 * risk explanations, and the recommended privacy action (Allow/Warn/Mask/Block).
 */
export function analyzeText(text, settings = DEFAULT_SETTINGS) {
  if (!text || typeof text !== 'string' || !text.trim()) {
    return {
      detections: [],
      riskLevel: RISK_LEVELS.NONE,
      riskScore: 0,
      recommendedAction: PRIVACY_ACTIONS.ALLOW,
      contextSignals: [],
      riskReasons: ['Empty input.'],
      categories: []
    };
  }

  const detectors = { ...DEFAULT_SETTINGS.detectors, ...(settings.detectors || {}) };

  const patternHits = detectPatterns(text, detectors);
  const nerHits = detectNerEntities(text, detectors);
  const customHits = detectCustomKeywords(text, settings.customKeywords || []);

  const detections = resolveOverlaps([...patternHits, ...nerHits, ...customHits]);
  const { riskLevel, riskScore, contextSignals, riskReasons } = assessContextAndRisk(text, detections, detectors);

  const policies = { ...DEFAULT_SETTINGS.riskPolicies, ...(settings.riskPolicies || {}) };
  let recommendedAction = PRIVACY_ACTIONS.ALLOW;
  if (detections.length > 0) {
    recommendedAction = policies[riskLevel] || PRIVACY_ACTIONS.MASK;
  } else if (riskLevel !== RISK_LEVELS.NONE && contextSignals.length > 0) {
    recommendedAction = PRIVACY_ACTIONS.WARN;
  }

  const categories = [...new Set(detections.map((d) => d.category))];

  return {
    detections: detections.map((d) => ({
      ...d,
      categoryLabel: ENTITY_CATEGORIES[d.category]?.label || d.category
    })),
    riskLevel,
    riskScore,
    recommendedAction,
    contextSignals,
    riskReasons,
    categories
  };
}
