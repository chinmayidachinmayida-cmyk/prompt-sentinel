import { DEFAULT_SETTINGS } from './config.js';

const STORAGE_KEYS = {
  SETTINGS: 'ps_settings',
  LOGS: 'ps_activity_logs',
  STATS: 'ps_stats'
};

const DEFAULT_STATS = {
  totalScreened: 0,
  totalEntitiesDetected: 0,
  actions: {
    Allow: 0,
    Warn: 0,
    Mask: 0,
    Block: 0
  },
  riskCounts: {
    None: 0,
    Low: 0,
    Medium: 0,
    High: 0
  },
  platformCounts: {},
  categoryCounts: {}
};

function hasChromeStorage() {
  return typeof chrome !== 'undefined' && Boolean(chrome?.storage?.local);
}

async function storageGet(key, fallback) {
  if (hasChromeStorage()) {
    const res = await chrome.storage.local.get(key);
    return res[key] !== undefined ? res[key] : fallback;
  }
  try {
    const raw = globalThis.localStorage?.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}

async function storageSet(key, value) {
  if (hasChromeStorage()) {
    await chrome.storage.local.set({ [key]: value });
    return;
  }
  try {
    globalThis.localStorage?.setItem(key, JSON.stringify(value));
  } catch {
    // Ignore storage quota errors in non-extension fallback environments
  }
}

export async function getSettings() {
  const saved = await storageGet(STORAGE_KEYS.SETTINGS, null);
  if (!saved) return structuredClone(DEFAULT_SETTINGS);
  return {
    ...DEFAULT_SETTINGS,
    ...saved,
    platforms: { ...DEFAULT_SETTINGS.platforms, ...(saved.platforms || {}) },
    riskPolicies: { ...DEFAULT_SETTINGS.riskPolicies, ...(saved.riskPolicies || {}) },
    detectors: { ...DEFAULT_SETTINGS.detectors, ...(saved.detectors || {}) },
    customKeywords: Array.isArray(saved.customKeywords) ? saved.customKeywords : []
  };
}

export async function saveSettings(settings) {
  await storageSet(STORAGE_KEYS.SETTINGS, settings);
  return settings;
}

export async function getStats() {
  const saved = await storageGet(STORAGE_KEYS.STATS, null);
  if (!saved) return structuredClone(DEFAULT_STATS);
  return {
    ...DEFAULT_STATS,
    ...saved,
    actions: { ...DEFAULT_STATS.actions, ...(saved.actions || {}) },
    riskCounts: { ...DEFAULT_STATS.riskCounts, ...(saved.riskCounts || {}) },
    platformCounts: { ...(saved.platformCounts || {}) },
    categoryCounts: { ...(saved.categoryCounts || {}) }
  };
}

export async function getActivityLogs() {
  const logs = await storageGet(STORAGE_KEYS.LOGS, []);
  return Array.isArray(logs) ? logs : [];
}

/**
 * Records a screening event and updates aggregate statistics.
 * Note: Raw sensitive values are never stored in logs; only redacted previews
 * and metadata are retained.
 */
export async function recordProtectionEvent(event) {
  const [stats, logs] = await Promise.all([getStats(), getActivityLogs()]);

  stats.totalScreened += 1;
  stats.totalEntitiesDetected += event.entityCount || 0;

  if (event.action && stats.actions[event.action] !== undefined) {
    stats.actions[event.action] += 1;
  }
  if (event.riskLevel && stats.riskCounts[event.riskLevel] !== undefined) {
    stats.riskCounts[event.riskLevel] += 1;
  }
  if (event.platform) {
    stats.platformCounts[event.platform] = (stats.platformCounts[event.platform] || 0) + 1;
  }
  for (const cat of event.categories || []) {
    stats.categoryCounts[cat] = (stats.categoryCounts[cat] || 0) + 1;
  }

  const entry = {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    timestamp: new Date().toISOString(),
    platform: event.platform || 'Unknown',
    inputType: event.inputType || 'Prompt',
    riskLevel: event.riskLevel || 'None',
    riskScore: event.riskScore ?? 0,
    action: event.action || 'Allow',
    entityCount: event.entityCount || 0,
    categories: event.categories || [],
    summary: event.summary || '',
    maskedPreviews: event.maskedPreviews || []
  };

  const nextLogs = [entry, ...logs].slice(0, 150);
  await Promise.all([
    storageSet(STORAGE_KEYS.STATS, stats),
    storageSet(STORAGE_KEYS.LOGS, nextLogs)
  ]);

  return { stats, logs: nextLogs, entry };
}

export async function clearDashboardData() {
  await Promise.all([
    storageSet(STORAGE_KEYS.STATS, structuredClone(DEFAULT_STATS)),
    storageSet(STORAGE_KEYS.LOGS, [])
  ]);
  return { stats: structuredClone(DEFAULT_STATS), logs: [] };
}

export function subscribeStorageChanges(callback) {
  if (hasChromeStorage() && chrome.storage.onChanged) {
    const listener = (changes, area) => {
      if (area === 'local') callback(changes);
    };
    chrome.storage.onChanged.addListener(listener);
    return () => chrome.storage.onChanged.removeListener(listener);
  }
  if (typeof globalThis.addEventListener === 'function') {
    const listener = () => callback({});
    globalThis.addEventListener('storage', listener);
    return () => globalThis.removeEventListener('storage', listener);
  }
  return () => {};
}
