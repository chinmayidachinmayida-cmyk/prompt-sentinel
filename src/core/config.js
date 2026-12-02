/**
 * Central configuration constants and default privacy policy settings
 * for PROMPT SENTINEL.
 */

export const RISK_LEVELS = {
  NONE: 'None',
  LOW: 'Low',
  MEDIUM: 'Medium',
  HIGH: 'High'
};

export const PRIVACY_ACTIONS = {
  ALLOW: 'Allow',
  WARN: 'Warn',
  MASK: 'Mask',
  BLOCK: 'Block'
};

export const ENTITY_CATEGORIES = {
  API_KEY: { label: 'API Key / Secret Token', placeholderPrefix: 'API_KEY', defaultRisk: 'High' },
  PASSWORD: { label: 'Password / Credential', placeholderPrefix: 'PASSWORD', defaultRisk: 'High' },
  CARD: { label: 'Payment Card', placeholderPrefix: 'CARD', defaultRisk: 'High' },
  GOV_ID: { label: 'Government ID (PAN/Aadhaar/SSN/DL/Passport)', placeholderPrefix: 'ID', defaultRisk: 'High' },
  DATE: { label: 'Date of Birth (DOB)', placeholderPrefix: 'DATE', defaultRisk: 'Medium' },
  FACE: { label: 'Human Face / Photo ID', placeholderPrefix: 'FACE', defaultRisk: 'High' },
  BANK: { label: 'Bank / UPI / Routing Detail', placeholderPrefix: 'BANK', defaultRisk: 'High' },
  EMAIL: { label: 'Email Address', placeholderPrefix: 'EMAIL', defaultRisk: 'Medium' },
  PHONE: { label: 'Phone Number', placeholderPrefix: 'PHONE', defaultRisk: 'Medium' },
  AMOUNT: { label: 'Financial Amount', placeholderPrefix: 'AMOUNT', defaultRisk: 'Medium' },
  IP_ADDRESS: { label: 'IP Address / Internal Host', placeholderPrefix: 'IP', defaultRisk: 'Low' },
  PERSON: { label: 'Person Name (NER)', placeholderPrefix: 'PERSON', defaultRisk: 'Low' },
  ORG: { label: 'Organization (NER)', placeholderPrefix: 'ORG', defaultRisk: 'Low' },
  LOCATION: { label: 'Location (NER)', placeholderPrefix: 'LOCATION', defaultRisk: 'Low' },
  CUSTOM: { label: 'Custom Sensitive Term', placeholderPrefix: 'SECRET', defaultRisk: 'Medium' }
};

export const SUPPORTED_TEXT_FILE_EXTENSIONS = [
  '.txt', '.csv', '.json', '.md', '.env', '.js', '.ts', '.jsx', '.tsx', '.py', '.java', '.log', '.yaml', '.yml', '.xml', '.sql'
];

export const SUPPORTED_DOCUMENT_EXTENSIONS = [
  '.pdf', '.docx'
];

export const SUPPORTED_IMAGE_EXTENSIONS = [
  '.png', '.jpg', '.jpeg', '.webp', '.bmp', '.tiff', '.tif'
];

export const UNSUPPORTED_LEGACY_EXTENSIONS = [
  '.doc'
];

export const SUPPORTED_FILE_EXTENSIONS = [
  ...SUPPORTED_TEXT_FILE_EXTENSIONS,
  ...SUPPORTED_DOCUMENT_EXTENSIONS,
  ...SUPPORTED_IMAGE_EXTENSIONS
];

export const MAX_TEXT_FILE_BYTES = 2 * 1024 * 1024;
export const MAX_BINARY_FILE_BYTES = 10 * 1024 * 1024;

export function getFileExtension(name = '') {
  const lower = String(name).toLowerCase().trim();
  const dot = lower.lastIndexOf('.');
  return dot >= 0 ? lower.slice(dot) : '';
}

export function classifyFile(name = '', mimeType = '') {
  const ext = getFileExtension(name);
  const mime = String(mimeType || '').toLowerCase();

  if (UNSUPPORTED_LEGACY_EXTENSIONS.includes(ext) || mime === 'application/msword') {
    return 'legacy-doc';
  }
  if (ext === '.pdf' || mime === 'application/pdf') {
    return 'pdf';
  }
  if (
    ext === '.docx' ||
    mime === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
  ) {
    return 'docx';
  }
  if (
    SUPPORTED_IMAGE_EXTENSIONS.includes(ext) ||
    ['image/png', 'image/jpeg', 'image/jpg', 'image/webp', 'image/bmp', 'image/tiff', 'image/x-ms-bmp'].includes(mime)
  ) {
    return 'image';
  }
  if (SUPPORTED_TEXT_FILE_EXTENSIONS.includes(ext) || mime.startsWith('text/')) {
    return 'text';
  }
  if (SUPPORTED_DOCUMENT_EXTENSIONS.includes(ext)) {
    return ext.slice(1);
  }
  return 'unsupported';
}

export const PLATFORMS = {
  CHATGPT: 'ChatGPT',
  GEMINI: 'Google Gemini',
  PLAYGROUND: 'Privacy Dashboard'
};

export const DEFAULT_SETTINGS = {
  enabled: true,
  autoRestore: true,
  realTimeScreening: true,
  confirmBeforeMask: true,
  // Separate platform toggles for ChatGPT and Google Gemini
  platforms: {
    chatgpt: true,
    gemini: true
  },
  // Default action mapped to each calculated risk level
  riskPolicies: {
    Low: 'Mask',
    Medium: 'Mask',
    High: 'Block'
  },
  // Individual detector switches
  detectors: {
    apiKeys: true,
    passwords: true,
    financial: true,
    govIds: true,
    dates: true,
    faces: true,
    emails: true,
    phones: true,
    ipAddresses: true,
    nerPerson: true,
    nerOrg: true,
    nerLocation: false,
    contextualAnalysis: true
  },
  customKeywords: []
};
