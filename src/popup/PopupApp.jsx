import React, { useEffect, useState } from 'react';
import { ExternalLink, KeyRound, Power, Shield, ShieldAlert } from 'lucide-react';
import { DEFAULT_SETTINGS, PRIVACY_ACTIONS } from '../core/config.js';
import { getSettings, getStats, saveSettings, subscribeStorageChanges } from '../core/storage.js';

/**
 * Browser extension popup providing instant protection controls,
 * active tab status, separate ChatGPT / Gemini toggles, risk policies,
 * and direct navigation to the full Privacy Dashboard.
 */
export default function PopupApp() {
  const [settings, setSettings] = useState(DEFAULT_SETTINGS);
  const [stats, setStats] = useState({ totalScreened: 0, totalEntitiesDetected: 0, actions: { Mask: 0, Block: 0 } });
  const [activeTabInfo, setActiveTabInfo] = useState({ id: null, platformLabel: 'Any Web Tab' });
  const [vaultClearedMsg, setVaultClearedMsg] = useState('');

  useEffect(() => {
    const load = async () => {
      const [s, st] = await Promise.all([getSettings(), getStats()]);
      setSettings(s);
      setStats(st);
    };
    load();

    if (typeof chrome !== 'undefined' && chrome.tabs?.query) {
      try {
        chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
          if (chrome.runtime?.lastError || !tabs?.[0]) return;
          const tab = tabs[0];
          const url = tab.url || '';
          let label = 'Non-AI Page';
          if (url.includes('chatgpt.com') || url.includes('chat.openai.com')) {
            label = 'ChatGPT Active Tab';
          } else if (url.includes('gemini.google.com')) {
            label = 'Google Gemini Active Tab';
          }
          setActiveTabInfo({ id: tab.id ?? null, platformLabel: label });
        });
      } catch {
        // Ignore if tabs API is unavailable outside extension context
      }
    }

    return subscribeStorageChanges(load);
  }, []);

  const toggleEnabled = async () => {
    const next = { ...settings, enabled: !settings.enabled };
    setSettings(next);
    await saveSettings(next);
  };

  const togglePlatform = async (platformKey) => {
    const next = {
      ...settings,
      platforms: {
        ...settings.platforms,
        [platformKey]: !settings.platforms?.[platformKey]
      }
    };
    setSettings(next);
    await saveSettings(next);
  };

  const updatePolicy = async (riskLevel, action) => {
    const next = {
      ...settings,
      riskPolicies: {
        ...settings.riskPolicies,
        [riskLevel]: action
      }
    };
    setSettings(next);
    await saveSettings(next);
  };

  const openDashboard = () => {
    if (typeof chrome !== 'undefined' && chrome.runtime?.sendMessage) {
      chrome.runtime.sendMessage({ type: 'PS_OPEN_DASHBOARD' }, (res) => {
        if (chrome.runtime.lastError || !res?.ok) {
          if (chrome.tabs?.create && chrome.runtime?.getURL) {
            chrome.tabs.create({ url: chrome.runtime.getURL('dashboard.html') });
          }
        }
      });
    } else {
      window.open('dashboard.html', '_blank');
    }
  };

  const clearActiveTabVault = () => {
    if (typeof chrome !== 'undefined' && chrome.runtime?.sendMessage && activeTabInfo.id != null) {
      chrome.runtime.sendMessage({ type: 'PS_CLEAR_TAB_MAPPING', tabId: activeTabInfo.id }, () => {
        setVaultClearedMsg('Cleared session vault for current tab');
        setTimeout(() => setVaultClearedMsg(''), 2500);
      });
    }
  };

  return (
    <div className="popup-shell">
      <div className="popup-header">
        <div className="brand">
          <div className="brand-icon">
            {settings.enabled ? <Shield size={18} /> : <ShieldAlert size={18} />}
          </div>
          <div>
            <h1>PROMPT SENTINEL</h1>
            <p>{activeTabInfo.platformLabel}</p>
          </div>
        </div>
        <button
          type="button"
          className={`toggle-btn ${settings.enabled ? 'active' : 'paused'}`}
          onClick={toggleEnabled}
        >
          <Power size={12} />
          {settings.enabled ? 'Active' : 'Paused'}
        </button>
      </div>

      <div className="popup-stats">
        <div className="mini-stat">
          <div className="val">{stats.totalScreened}</div>
          <div className="lbl">Screened</div>
        </div>
        <div className="mini-stat">
          <div className="val">{stats.totalEntitiesDetected}</div>
          <div className="lbl">Protected</div>
        </div>
        <div className="mini-stat">
          <div className="val">{(stats.actions?.Mask || 0) + (stats.actions?.Block || 0)}</div>
          <div className="lbl">Intercepted</div>
        </div>
      </div>

      <div className="card" style={{ marginBottom: 10 }}>
        <div style={{ fontSize: 12, fontWeight: 700, marginBottom: 6, color: '#cbd5e1' }}>
          Protected AI Platforms
        </div>
        <div className="policy-row">
          <span>ChatGPT (chatgpt.com)</span>
          <input
            type="checkbox"
            checked={settings.platforms?.chatgpt !== false}
            onChange={() => togglePlatform('chatgpt')}
          />
        </div>
        <div className="policy-row">
          <span>Google Gemini (gemini.google.com)</span>
          <input
            type="checkbox"
            checked={settings.platforms?.gemini !== false}
            onChange={() => togglePlatform('gemini')}
          />
        </div>
        <div className="policy-row">
          <span>Ask before masking text</span>
          <input
            type="checkbox"
            checked={settings.confirmBeforeMask !== false}
            onChange={async () => {
              const next = { ...settings, confirmBeforeMask: settings.confirmBeforeMask === false };
              setSettings(next);
              await saveSettings(next);
            }}
          />
        </div>
      </div>

      <div className="card">
        <div style={{ fontSize: 12, fontWeight: 700, marginBottom: 6, color: '#cbd5e1' }}>
          Quick Risk Policies
        </div>
        {['Low', 'Medium', 'High'].map((level) => (
          <div key={level} className="policy-row">
            <span className={`badge badge-${level}`}>{level} Risk</span>
            <select
              className="select-input"
              value={settings.riskPolicies[level]}
              onChange={(e) => updatePolicy(level, e.target.value)}
            >
              {Object.values(PRIVACY_ACTIONS).map((act) => (
                <option key={act} value={act}>
                  {act}
                </option>
              ))}
            </select>
          </div>
        ))}
      </div>

      {activeTabInfo.id != null && (
        <button
          type="button"
          className="btn-secondary"
          style={{ width: '100%', justifyContent: 'center', marginTop: 10 }}
          onClick={clearActiveTabVault}
        >
          <KeyRound size={13} />
          {vaultClearedMsg || 'Clear Tab Memory Vault'}
        </button>
      )}

      <button type="button" className="btn-primary" onClick={openDashboard}>
        <ExternalLink size={15} />
        Open Privacy Dashboard &amp; Scanner
      </button>
    </div>
  );
}
