import React, { useEffect, useMemo, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  ArrowRight,
  Ban,
  Check,
  CheckCircle2,
  Cpu,
  CreditCard,
  Download,
  Eye,
  EyeOff,
  FileCode,
  FileText,
  FlaskConical,
  Image as ImageIcon,
  KeyRound,
  Layers,
  Lock,
  Play,
  RotateCcw,
  Scan,
  Settings,
  Shield,
  ShieldAlert,
  Sparkles,
  Trash2,
  Upload,
  UserCheck
} from 'lucide-react';
import {
  DEFAULT_SETTINGS,
  ENTITY_CATEGORIES,
  PLATFORMS,
  PRIVACY_ACTIONS,
  SUPPORTED_FILE_EXTENSIONS
} from '../core/config.js';
import { analyzeText } from '../core/detector.js';
import { processUploadedFile } from '../core/file-processor.js';
import { maskPrompt, redactForDisplay, restoreText } from '../core/masker.js';
import {
  clearDashboardData,
  getActivityLogs,
  getSettings,
  getStats,
  recordProtectionEvent,
  saveSettings,
  subscribeStorageChanges
} from '../core/storage.js';

const PRESET_SCENARIOS = [
  {
    id: 'id-card-visual',
    title: "Image ID: Driver's License",
    prompt: "DRIVER'S LICENSE\nName: Ananya Sharma\nDL No: DL1234567890\nDOB: 12-05-2001"
  },
  {
    id: 'payment-reminder',
    title: 'PDF Example: Payment Reminder',
    prompt: 'Write a payment reminder email to Alex (alex@gmail.com) regarding the pending payment of ₹1,00,000.'
  },
  {
    id: 'developer-leak',
    title: 'Developer API Key & Password',
    prompt:
      'Debug this Node.js config for Acme Corp: const apiKey = "sk-proj-98aBcDeFgHiJkLmNoPqRsTuVwXyZ123456"; const password = "ProdDb#2026!"; contact devops@acme.io or +91 9876543210.'
  },
  {
    id: 'financial-bank',
    title: 'Bank & Card Details',
    prompt:
      'Verify account number 123456789012 with IFSC HDFC0001234 and UPI alex@okicici for invoice settlement.'
  },
  {
    id: 'safe-prompt',
    title: 'Safe Educational Prompt',
    prompt: 'Explain how Transformer self-attention works using a simple numerical example.'
  }
];

/**
 * Simulates an external AI response strictly using the sanitized prompt
 * (containing placeholders rather than raw sensitive values).
 */
function generateSimulatedAiResponse(sanitizedPrompt, targetPlatform) {
  if (
    sanitizedPrompt.includes('[ID_') ||
    sanitizedPrompt.includes('[DATE_') ||
    sanitizedPrompt.includes("DRIVER'S LICENSE")
  ) {
    const person = sanitizedPrompt.match(/\[PERSON_\d+\]/)?.[0] || 'the applicant';
    const id = sanitizedPrompt.match(/\[ID_\d+\]/)?.[0] || 'the provided ID';
    const dob = sanitizedPrompt.match(/\[DATE_\d+\]/)?.[0] || 'the provided DOB';
    return `[${targetPlatform} Response]\nVerified Document for ${person}:\n- ID Document: ${id}\n- Date of Birth: ${dob}\n- Visual Photo: Protected and blurred locally.\nStatus: Identity verified safely without exposing raw credentials.`;
  }
  if (
    sanitizedPrompt.includes('[EMAIL_') ||
    sanitizedPrompt.includes('[AMOUNT_') ||
    sanitizedPrompt.includes('[PERSON_')
  ) {
    const person = sanitizedPrompt.match(/\[PERSON_\d+\]/)?.[0] || 'Customer';
    const email = sanitizedPrompt.match(/\[EMAIL_\d+\]/)?.[0] || 'recipient';
    const amount = sanitizedPrompt.match(/\[AMOUNT_\d+\]/)?.[0] || 'the pending amount';
    return `[${targetPlatform} Response]\nSubject: Friendly Payment Reminder (${amount})\n\nTo: ${email}\nDear ${person},\n\nThis is a gentle reminder regarding the pending payment of ${amount}. Please let us know once completed.\n\nBest regards,\nAccounts Team`;
  }
  return `[${targetPlatform} Response]\nProcessed your prompt safely:\n\n"${sanitizedPrompt}"`;
}

export default function DashboardApp() {
  const [activeTab, setActiveTab] = useState('sandbox');
  const [settings, setSettings] = useState(DEFAULT_SETTINGS);
  const [stats, setStats] = useState({
    totalScreened: 0,
    totalEntitiesDetected: 0,
    actions: { Allow: 0, Warn: 0, Mask: 0, Block: 0 },
    riskCounts: { None: 0, Low: 0, Medium: 0, High: 0 },
    platformCounts: {},
    categoryCounts: {}
  });
  const [logs, setLogs] = useState([]);

  // Prompt Scanner & Simulator state
  const [simPrompt, setSimPrompt] = useState(PRESET_SCENARIOS[0].prompt);
  const [targetPlatform, setTargetPlatform] = useState(PLATFORMS.CHATGPT);
  const [simResult, setSimResult] = useState(null);
  const [pendingWarn, setPendingWarn] = useState(null);
  const [revealVaultValues, setRevealVaultValues] = useState(false);
  const [fileStatus, setFileStatus] = useState('');
  const [fileWarning, setFileWarning] = useState('');
  const [uploadedFile, setUploadedFile] = useState(null);
  const [redactedArtifact, setRedactedArtifact] = useState(null);

  // Ephemeral in-memory vault (never persisted to disk/chrome.storage)
  const [memoryVault, setMemoryVault] = useState({});

  // Audit Log filters & Settings keyword input
  const [actionFilter, setActionFilter] = useState('All');
  const [riskFilter, setRiskFilter] = useState('All');
  const [newKeyword, setNewKeyword] = useState('');

  const refreshData = async () => {
    const [s, st, l] = await Promise.all([getSettings(), getStats(), getActivityLogs()]);
    setSettings(s);
    setStats(st);
    setLogs(l);
  };

  useEffect(() => {
    refreshData();
    return subscribeStorageChanges(refreshData);
  }, []);

  useEffect(() => {
    return () => {
      if (redactedArtifact?.previewUrl) {
        URL.revokeObjectURL(redactedArtifact.previewUrl);
      }
    };
  }, [redactedArtifact]);

  const liveAnalysis = useMemo(() => {
    const textAnalysis = analyzeText(simPrompt, settings);
    if (!uploadedFile?.result?.analysis?.detections?.length) {
      return textAnalysis;
    }
    const combinedDetections = [
      ...textAnalysis.detections,
      ...uploadedFile.result.analysis.detections.map((d) => ({
        ...d,
        source: `${d.source} (${uploadedFile.name})`
      }))
    ];
    const rank = { None: 0, Low: 1, Medium: 2, High: 3 };
    let maxRisk = textAnalysis.riskLevel;
    let maxScore = textAnalysis.riskScore;
    const fileRisk = uploadedFile.result.analysis.riskLevel || 'None';
    if ((rank[fileRisk] || 0) > (rank[maxRisk] || 0)) maxRisk = fileRisk;
    maxScore = Math.max(maxScore, uploadedFile.result.analysis.riskScore || 0);

    return {
      detections: combinedDetections,
      riskLevel: maxRisk,
      riskScore: maxScore,
      recommendedAction:
        settings?.riskPolicies?.[maxRisk] || textAnalysis.recommendedAction || PRIVACY_ACTIONS.MASK,
      categories: [...new Set(combinedDetections.map((d) => d.category))]
    };
  }, [simPrompt, settings, uploadedFile]);

  const handleSaveSettings = async (next) => {
    setSettings(next);
    await saveSettings(next);
  };

  const executeWorkflowAction = async (chosenAction, analysis) => {
    if (chosenAction === PRIVACY_ACTIONS.BLOCK) {
      await recordProtectionEvent({
        platform: targetPlatform,
        inputType: 'Prompt',
        riskLevel: analysis.riskLevel,
        riskScore: analysis.riskScore,
        action: PRIVACY_ACTIONS.BLOCK,
        entityCount: analysis.detections.length,
        categories: analysis.categories,
        summary: `Blocked submission on ${targetPlatform} (${analysis.riskLevel} risk)`
      });
      setSimResult({
        analysis,
        actionTaken: PRIVACY_ACTIONS.BLOCK,
        sanitizedText: null,
        mapping: {},
        aiResponseRaw: null,
        restoredResponse: null
      });
      refreshData();
      return;
    }

    let sanitizedText = simPrompt;
    let activeMapping = {};
    let nextVault = { ...memoryVault };

    if (chosenAction === PRIVACY_ACTIONS.MASK && analysis.detections.length > 0) {
      const masked = maskPrompt(simPrompt, analysis.detections, memoryVault);
      sanitizedText = masked.sanitizedText;
      activeMapping = masked.mapping;
      nextVault = masked.mapping;
      setMemoryVault(nextVault);
    }

    const aiResponseRaw = generateSimulatedAiResponse(sanitizedText, targetPlatform);
    const { restoredText } = restoreText(aiResponseRaw, nextVault);

    await recordProtectionEvent({
      platform: targetPlatform,
      inputType: 'Prompt',
      riskLevel: analysis.riskLevel,
      riskScore: analysis.riskScore,
      action: chosenAction,
      entityCount: analysis.detections.length,
      categories: analysis.categories,
      summary:
        chosenAction === PRIVACY_ACTIONS.MASK
          ? `Masked ${Object.keys(activeMapping).length} value(s) for ${targetPlatform} & restored locally`
          : `Executed ${chosenAction} on ${targetPlatform} prompt`,
      maskedPreviews: analysis.detections.slice(0, 5).map((d) => ({
        category: d.category,
        preview: redactForDisplay(d.value)
      }))
    });

    setSimResult({
      analysis,
      actionTaken: chosenAction,
      sanitizedText,
      mapping: activeMapping,
      aiResponseRaw,
      restoredResponse: restoredText
    });
    refreshData();
  };

  const handleActionTrigger = async (requestedAction = null) => {
    if (!simPrompt.trim()) return;
    const analysis = analyzeText(simPrompt, settings);
    const effectiveAction = requestedAction || analysis.recommendedAction;

    // Warn opens an interactive confirmation dialog instead of auto-sending
    if (effectiveAction === PRIVACY_ACTIONS.WARN) {
      setPendingWarn({ analysis });
      return;
    }

    await executeWorkflowAction(effectiveAction, analysis);
  };

  const clearRedactedArtifact = () => {
    setUploadedFile(null);
    setRedactedArtifact((prev) => {
      if (prev?.previewUrl) URL.revokeObjectURL(prev.previewUrl);
      return null;
    });
  };

  const handleSandboxFileUpload = async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setFileWarning('');
    clearRedactedArtifact();
    setSimResult(null);
    setFileStatus(`Extracting & scanning "${file.name}" locally...`);

    try {
      const buffer = await file.arrayBuffer();
      const result = await processUploadedFile(
        { name: file.name, type: file.type, size: file.size, buffer },
        settings,
        memoryVault
      );

      if (!result.ok) {
        setFileWarning(
          result.warning || result.error || `Unsupported file "${file.name}" cannot be screened.`
        );
        setFileStatus('');
        return;
      }

      // Plain-text and PDF files extract text into prompt for analysis & masking
      if (result.kind === 'text' || result.kind === 'pdf') {
        setSimPrompt(result.extractedText || '');
      } else if (!simPrompt.trim() || simPrompt === PRESET_SCENARIOS[0].prompt) {
        setSimPrompt(`Please analyze the attached ${result.kind.toUpperCase()} document.`);
      }

      setUploadedFile({
        name: file.name,
        kind: result.kind,
        size: file.size,
        type: file.type,
        result
      });

      if (result.redactedBytes && result.redactedBytes.length > 0) {
        const blob = new Blob([result.redactedBytes], {
          type: result.redactedMimeType || 'application/octet-stream'
        });
        const previewUrl = URL.createObjectURL(blob);
        setRedactedArtifact({
          name: result.redactedName || `redacted-${file.name}`,
          mimeType: result.redactedMimeType,
          kind: result.kind,
          byteLength: result.redactedBytes.length,
          previewUrl
        });
      }

      if (result.analysis?.detections?.length > 0) {
        setFileStatus(
          `Screened "${file.name}" (${result.kind.toUpperCase()}): ${result.analysis.detections.length} sensitive item(s) detected.`
        );
      } else {
        setFileStatus(`Screened "${file.name}" (${result.kind.toUpperCase()}): No sensitive data detected.`);
      }
    } catch (err) {
      setFileWarning(`Failed to screen "${file.name}": ${err?.message || err}`);
      setFileStatus('');
    } finally {
      e.target.value = '';
    }
  };

  const filteredLogs = useMemo(() => {
    return logs.filter((log) => {
      if (actionFilter !== 'All' && log.action !== actionFilter) return false;
      if (riskFilter !== 'All' && log.riskLevel !== riskFilter) return false;
      return true;
    });
  }, [logs, actionFilter, riskFilter]);

  const topCategories = Object.entries(stats.categoryCounts || {}).sort((a, b) => b[1] - a[1]);
  const maxCatCount = topCategories[0]?.[1] || 1;

  return (
    <div className="dash-layout">
      <aside className="dash-sidebar">
        <div className="brand" style={{ padding: '6px 8px 18px', borderBottom: '1px solid var(--border)', marginBottom: 8 }}>
          <div className="brand-icon">
            <Shield size={18} />
          </div>
          <div>
            <h1>PROMPT SENTINEL</h1>
            <p>Privacy Dashboard</p>
          </div>
        </div>

        <button
          type="button"
          className={`nav-item ${activeTab === 'sandbox' ? 'active' : ''}`}
          onClick={() => setActiveTab('sandbox')}
        >
          <FlaskConical size={16} /> Prompt Scanner &amp; Sandbox
        </button>
        <button
          type="button"
          className={`nav-item ${activeTab === 'visual' ? 'active' : ''}`}
          onClick={() => setActiveTab('visual')}
        >
          <Scan size={16} /> Visual &amp; Document Analysis
        </button>
        <button
          type="button"
          className={`nav-item ${activeTab === 'overview' ? 'active' : ''}`}
          onClick={() => setActiveTab('overview')}
        >
          <Activity size={16} /> Privacy Statistics
        </button>
        <button
          type="button"
          className={`nav-item ${activeTab === 'logs' ? 'active' : ''}`}
          onClick={() => setActiveTab('logs')}
        >
          <FileText size={16} /> Activity History
        </button>
        <button
          type="button"
          className={`nav-item ${activeTab === 'settings' ? 'active' : ''}`}
          onClick={() => setActiveTab('settings')}
        >
          <Settings size={16} /> Policies &amp; Detectors
        </button>

        <div style={{ marginTop: 'auto', padding: 12, borderRadius: 10, background: 'var(--surface)', border: '1px solid var(--border)', fontSize: 11.5, color: 'var(--muted)' }}>
          <div style={{ fontWeight: 700, color: 'var(--text)', marginBottom: 4 }}>Browser Memory Vault</div>
          <div>{Object.keys(memoryVault).length} placeholder(s) stored in RAM</div>
          {Object.keys(memoryVault).length > 0 && (
            <button
              type="button"
              className="btn-secondary"
              style={{ marginTop: 8, width: '100%', justifyContent: 'center' }}
              onClick={() => setMemoryVault({})}
            >
              Clear Memory Vault
            </button>
          )}
        </div>
      </aside>

      <main className="dash-main">
        <div className="dash-topbar">
          <div>
            <h2>
              {activeTab === 'sandbox' && 'Prompt Scanner, Masking & Local Restoration'}
              {activeTab === 'visual' && 'Visual & Document Analysis for Sensitive Content'}
              {activeTab === 'overview' && 'Privacy Activity Statistics'}
              {activeTab === 'logs' && 'Real-Time Screening History'}
              {activeTab === 'settings' && 'Privacy Policies, Platforms & NER Settings'}
            </h2>
            <p>
              {activeTab === 'visual'
                ? 'Detects and protects sensitive information in both text and images (PDF, DOCX, and image files)'
                : 'Pattern Matching (Regex) + Compromise.js NLP + Contextual Risk Analysis'}
            </p>
          </div>

          <button
            type="button"
            className={`toggle-btn ${settings.enabled ? 'active' : 'paused'}`}
            onClick={() => handleSaveSettings({ ...settings, enabled: !settings.enabled })}
          >
            {settings.enabled ? <CheckCircle2 size={14} /> : <ShieldAlert size={14} />}
            {settings.enabled ? 'Protection Enabled' : 'Protection Paused'}
          </button>
        </div>

        {activeTab === 'sandbox' && (
          <div style={{ display: 'grid', gap: 16 }}>
            <div className="card">
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginBottom: 12, alignItems: 'center' }}>
                <span style={{ fontSize: 12, color: 'var(--muted)', fontWeight: 600 }}>Presets:</span>
                {PRESET_SCENARIOS.map((preset) => (
                  <button
                    key={preset.id}
                    type="button"
                    className="btn-secondary"
                    onClick={() => {
                      setSimPrompt(preset.prompt);
                      setSimResult(null);
                      setFileStatus('');
                      setFileWarning('');
                      clearRedactedArtifact();
                    }}
                  >
                    {preset.title}
                  </button>
                ))}
                <label className="btn-secondary" style={{ marginLeft: 'auto' }}>
                  <Upload size={14} /> Screen File (PDF / DOCX / Image / Text)
                  <input
                    type="file"
                    accept={[...SUPPORTED_FILE_EXTENSIONS, '.doc'].join(',')}
                    style={{ display: 'none' }}
                    onChange={handleSandboxFileUpload}
                  />
                </label>
              </div>

              {fileStatus && (
                <div style={{ marginBottom: 10, padding: '8px 12px', borderRadius: 8, background: 'rgba(56, 189, 248, 0.12)', border: '1px solid rgba(56, 189, 248, 0.35)', fontSize: 12.5, color: '#bae6fd' }}>
                  {fileStatus}
                </div>
              )}

              {fileWarning && (
                <div style={{ marginBottom: 10, padding: '8px 12px', borderRadius: 8, background: 'rgba(248, 113, 113, 0.14)', border: '1px solid rgba(248, 113, 113, 0.45)', fontSize: 12.5, color: '#fecaca' }}>
                  {fileWarning}
                </div>
              )}

              {uploadedFile && (
                <div style={{ marginBottom: 10, padding: '8px 12px', background: 'var(--surface-2)', border: '1px solid var(--border)', borderRadius: 8, display: 'flex', alignItems: 'center', justifyContent: 'space-between', fontSize: 12.5 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    <FileText size={15} color="#38bdf8" />
                    <span>Attached Input File: <strong>{uploadedFile.name}</strong> ({uploadedFile.kind.toUpperCase()})</span>
                  </div>
                  <button type="button" className="btn-secondary" style={{ padding: '2px 8px', fontSize: 11 }} onClick={clearRedactedArtifact}>
                    Remove File
                  </button>
                </div>
              )}

              <textarea
                className="sim-textarea"
                value={simPrompt}
                onChange={(e) => setSimPrompt(e.target.value)}
                placeholder="Type or paste a prompt containing emails, phone numbers, passwords, API keys, names, or financial amounts..."
              />

              <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 12, marginTop: 12 }}>
                <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 10, fontSize: 13 }}>
                  <span>Calculated Risk:</span>
                  <span className={`badge badge-${liveAnalysis.riskLevel}`}>
                    {liveAnalysis.riskLevel} ({liveAnalysis.riskScore}/100)
                  </span>
                  <span style={{ color: 'var(--muted)' }}>
                    {liveAnalysis.detections.length} entity(s) • Policy: <strong>{liveAnalysis.recommendedAction}</strong>
                  </span>
                </div>

                <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                  <select
                    className="select-input"
                    value={targetPlatform}
                    onChange={(e) => setTargetPlatform(e.target.value)}
                    aria-label="Target AI Platform"
                  >
                    <option value={PLATFORMS.CHATGPT}>Target: ChatGPT</option>
                    <option value={PLATFORMS.GEMINI}>Target: Google Gemini</option>
                  </select>

                  <button type="button" className="btn-secondary" onClick={() => handleActionTrigger(PRIVACY_ACTIONS.ALLOW)}>
                    Allow
                  </button>
                  <button type="button" className="btn-secondary" onClick={() => handleActionTrigger(PRIVACY_ACTIONS.WARN)}>
                    <AlertTriangle size={13} color="#fbbf24" /> Warn
                  </button>
                  <button type="button" className="btn-secondary" onClick={() => handleActionTrigger(PRIVACY_ACTIONS.MASK)}>
                    <Lock size={13} color="#38bdf8" /> Mask
                  </button>
                  <button type="button" className="btn-secondary" onClick={() => handleActionTrigger(PRIVACY_ACTIONS.BLOCK)}>
                    <Ban size={13} color="#f87171" /> Block
                  </button>
                  <button
                    type="button"
                    className="btn-primary"
                    style={{ width: 'auto', marginTop: 0 }}
                    onClick={() => handleActionTrigger()}
                  >
                    <Play size={14} /> Run Auto ({liveAnalysis.recommendedAction})
                  </button>
                </div>
              </div>

              {liveAnalysis.riskReasons?.length > 0 && (
                <div style={{ marginTop: 10, fontSize: 12, color: 'var(--muted)' }}>
                  {liveAnalysis.riskReasons.join(' ')}
                </div>
              )}
            </div>

            <div className="card">
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10 }}>
                <h3 style={{ margin: 0, fontSize: 14 }}>
                  Detected Sensitive Information ({liveAnalysis.detections.length})
                </h3>
                <button
                  type="button"
                  className="btn-secondary"
                  onClick={() => setRevealVaultValues((prev) => !prev)}
                >
                  {revealVaultValues ? <EyeOff size={13} /> : <Eye size={13} />}
                  {revealVaultValues ? 'Hide Raw Values' : 'Show Raw Values'}
                </button>
              </div>
              {liveAnalysis.detections.length === 0 ? (
                <div style={{ fontSize: 13, color: 'var(--muted)' }}>
                  No sensitive information detected in the current prompt.
                </div>
              ) : (
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                  {liveAnalysis.detections.map((d, idx) => (
                    <div
                      key={`${d.start}-${idx}`}
                      style={{
                        padding: '8px 11px',
                        borderRadius: 8,
                        background: 'var(--surface-2)',
                        border: '1px solid var(--border)',
                        fontSize: 12
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                        <strong>{d.categoryLabel}</strong>
                        <span className={`badge badge-${d.risk}`}>{d.risk}</span>
                      </div>
                      <div style={{ marginTop: 4, color: '#cbd5e1' }}>
                        <code>{revealVaultValues ? d.value : redactForDisplay(d.value)}</code>{' '}
                        <span style={{ color: 'var(--muted)' }}>• {d.source}</span>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {redactedArtifact && (
              <div className="card">
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, marginBottom: 10, flexWrap: 'wrap' }}>
                  <div>
                    <h3 style={{ margin: 0, fontSize: 14 }}>
                      Redacted Binary Output ({redactedArtifact.name})
                    </h3>
                    <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 2 }}>
                      Sensitive regions scrubbed locally ({Math.max(1, Math.round(redactedArtifact.byteLength / 1024))} KB, {redactedArtifact.mimeType})
                    </div>
                  </div>
                  <a
                    href={redactedArtifact.previewUrl}
                    download={redactedArtifact.name}
                    className="btn-secondary"
                    style={{ textDecoration: 'none' }}
                  >
                    <Download size={14} /> Download Redacted {redactedArtifact.kind === 'pdf' ? 'PDF' : redactedArtifact.kind === 'docx' ? 'DOCX' : 'Image'}
                  </a>
                </div>
                {redactedArtifact.kind === 'image' && (
                  <img
                    src={redactedArtifact.previewUrl}
                    alt="Redacted preview"
                    style={{
                      maxWidth: '100%',
                      maxHeight: 320,
                      borderRadius: 10,
                      border: '1px solid var(--border)',
                      background: '#0b1220'
                    }}
                  />
                )}
                {redactedArtifact.kind === 'pdf' && (
                  <div className="sim-box" style={{ fontSize: 12.5, color: '#93c5fd' }}>
                    Flattened redacted PDF generated locally — pages with detected PII/secrets have been rasterized with opaque redaction boxes so zero raw text remains extractable.
                  </div>
                )}
                {redactedArtifact.kind === 'docx' && (
                  <div className="sim-box" style={{ fontSize: 12.5, color: '#93c5fd' }}>
                    Sanitized DOCX document generated locally — all detected sensitive values within document paragraphs, headers, and footers have been scrubbed and replaced with secure privacy tokens.
                  </div>
                )}
              </div>
            )}

            {simResult && (
              <div className="two-col">
                <div className="card">
                  <h3 style={{ margin: '0 0 8px', fontSize: 14 }}>
                    1. Outgoing Prompt to {targetPlatform} (Action: {simResult.actionTaken})
                  </h3>
                  {simResult.actionTaken === PRIVACY_ACTIONS.BLOCK ? (
                    <div className="sim-box" style={{ borderColor: 'rgba(248,113,113,0.6)', color: '#fca5a5' }}>
                      Submission BLOCKED. Nothing was sent to {targetPlatform}.
                    </div>
                  ) : (
                    <>
                      {redactedArtifact && (
                        <div style={{ marginBottom: 10, padding: '8px 12px', background: 'rgba(56,189,248,0.1)', border: '1px solid rgba(56,189,248,0.3)', borderRadius: 8, display: 'flex', alignItems: 'center', gap: 8, fontSize: 12.5, color: '#38bdf8' }}>
                          <FileText size={15} /> Attached Masked File: <strong>{redactedArtifact.name}</strong> ({redactedArtifact.kind.toUpperCase()})
                        </div>
                      )}
                      <div className="sim-box">{simResult.sanitizedText}</div>
                      {Object.keys(memoryVault).length > 0 && (
                        <div style={{ marginTop: 12 }}>
                          <div style={{ fontSize: 12, color: 'var(--muted)', marginBottom: 6, display: 'flex', alignItems: 'center', gap: 6 }}>
                            <KeyRound size={13} /> Browser Memory Vault (Temporary Local Mapping):
                          </div>
                          <div className="sim-box" style={{ fontSize: 12 }}>
                            {Object.entries(memoryVault)
                              .map(([k, v]) => `${k}  →  ${revealVaultValues ? v : redactForDisplay(v)}`)
                              .join('\n')}
                          </div>
                        </div>
                      )}
                    </>
                  )}
                </div>

                <div className="card">
                  <h3 style={{ margin: '0 0 8px', fontSize: 14 }}>2. AI Response → Local Value Restoration</h3>
                  {simResult.actionTaken === PRIVACY_ACTIONS.BLOCK ? (
                    <div className="sim-box" style={{ color: 'var(--muted)' }}>
                      No AI response because the prompt was blocked before submission.
                    </div>
                  ) : (
                    <>
                      <div style={{ fontSize: 12, color: 'var(--muted)', marginBottom: 4 }}>
                        Raw Response from {targetPlatform} (with placeholders):
                      </div>
                      <div className="sim-box" style={{ marginBottom: 12, color: '#cbd5e1' }}>
                        {simResult.aiResponseRaw}
                      </div>
                      <div style={{ fontSize: 12, color: '#34d399', fontWeight: 600, marginBottom: 4 }}>
                        Restored Locally in Browser for User:
                      </div>
                      <div className="sim-box" style={{ borderColor: 'rgba(52, 211, 153, 0.5)' }}>
                        {simResult.restoredResponse}
                      </div>
                    </>
                  )}
                </div>
              </div>
            )}
          </div>
        )}

        {activeTab === 'visual' && (
          <div style={{ display: 'grid', gap: 20 }}>
            {/* Visual Analysis Banner */}
            <div className="visual-header-card">
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 12 }}>
                <div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 4 }}>
                    <div className="brand-icon" style={{ width: 28, height: 28 }}>
                      <Shield size={16} />
                    </div>
                    <span style={{ fontSize: 13, fontWeight: 800, letterSpacing: '0.6px', color: '#38bdf8' }}>
                      PROMPT SENTINEL
                    </span>
                    <span style={{ color: 'var(--border)' }}>|</span>
                    <h2 style={{ fontSize: 18, margin: 0, fontWeight: 800, color: '#f8fafc' }}>
                      Visual &amp; Document Analysis for Sensitive Content
                    </h2>
                  </div>
                  <p style={{ margin: 0, fontSize: 13, color: '#94a3b8' }}>
                    Detects and protects sensitive information in both text and images (PDF, DOCX, and image files)
                  </p>
                </div>
                <label className="btn-primary" style={{ cursor: 'pointer', margin: 0 }}>
                  <Upload size={14} /> Screen ID / Document / Image
                  <input
                    type="file"
                    accept={[...SUPPORTED_FILE_EXTENSIONS, '.doc'].join(',')}
                    style={{ display: 'none' }}
                    onChange={handleSandboxFileUpload}
                  />
                </label>
              </div>

              {/* End-to-End File Screening & Protection Flow */}
              <div style={{ marginTop: 22 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13, fontWeight: 700, color: '#38bdf8', marginBottom: 6 }}>
                  <Layers size={15} /> End-to-End File Screening &amp; Protection Flow
                </div>
                <div className="visual-flow-grid">
                  <div className="visual-flow-step">
                    <div className="visual-step-num">1</div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontWeight: 700, fontSize: 12.5, color: '#f1f5f9', marginBottom: 4 }}>
                      <Upload size={14} color="#38bdf8" /> Upload File
                    </div>
                    <div style={{ fontSize: 11, color: '#94a3b8', lineHeight: 1.4 }}>
                      User selects a PDF, DOCX or image.
                    </div>
                  </div>

                  <div className="visual-flow-step">
                    <div className="visual-step-num">2</div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontWeight: 700, fontSize: 12.5, color: '#f1f5f9', marginBottom: 4 }}>
                      <Scan size={14} color="#38bdf8" /> Extract &amp; Analyze
                    </div>
                    <div style={{ fontSize: 11, color: '#94a3b8', lineHeight: 1.4 }}>
                      OCR + text extraction (PDF/DOCX) + image analysis (e.g., ID, card, face).
                    </div>
                  </div>

                  <div className="visual-flow-step">
                    <div className="visual-step-num">3</div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontWeight: 700, fontSize: 12.5, color: '#f1f5f9', marginBottom: 4 }}>
                      <Eye size={14} color="#38bdf8" /> Detect Sensitive
                    </div>
                    <div style={{ fontSize: 11, color: '#94a3b8', lineHeight: 1.4 }}>
                      Finds personal details, IDs, account numbers, addresses and other data.
                    </div>
                  </div>

                  <div className="visual-flow-step highlight">
                    <div className="visual-step-num">4</div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontWeight: 700, fontSize: 12.5, color: '#10b981', marginBottom: 4 }}>
                      <Lock size={14} color="#10b981" /> Mask / Redact
                    </div>
                    <div style={{ fontSize: 11, color: '#d1fae5', lineHeight: 1.4 }}>
                      Redacts sensitive regions in images (e.g. ID number, photo) and masks text with placeholders.
                    </div>
                  </div>

                  <div className="visual-flow-step">
                    <div className="visual-step-num">5</div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontWeight: 700, fontSize: 12.5, color: '#f1f5f9', marginBottom: 4 }}>
                      <Play size={14} color="#38bdf8" /> Send to AI
                    </div>
                    <div style={{ fontSize: 11, color: '#94a3b8', lineHeight: 1.4 }}>
                      Sends only sanitized (masked or redacted) file content to ChatGPT / Gemini.
                    </div>
                  </div>

                  <div className="visual-flow-step">
                    <div className="visual-step-num">6</div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontWeight: 700, fontSize: 12.5, color: '#f1f5f9', marginBottom: 4 }}>
                      <RotateCcw size={14} color="#38bdf8" /> Local Restore
                    </div>
                    <div style={{ fontSize: 11, color: '#94a3b8', lineHeight: 1.4 }}>
                      Restores only allowed text responses locally. Images remain redacted.
                    </div>
                  </div>
                </div>
              </div>
            </div>

            {/* Example: Image (ID Card) Protection Showcase */}
            <div className="card">
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 16, flexWrap: 'wrap', gap: 8 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <ImageIcon size={18} color="#38bdf8" />
                  <h3 style={{ margin: 0, fontSize: 15, fontWeight: 800 }}>
                    Example: Image (ID Card) Protection
                  </h3>
                </div>
                <button
                  type="button"
                  className="btn-secondary"
                  onClick={() => {
                    setSimPrompt("DRIVER'S LICENSE\nName: Ananya Sharma\nDL No: DL1234567890\nDOB: 12-05-2001");
                    setActiveTab('sandbox');
                  }}
                >
                  <FlaskConical size={13} /> Test this ID Scenario in Sandbox
                </button>
              </div>

              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))', gap: 20, alignItems: 'center' }}>
                {/* Original Image Card */}
                <div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 8, fontSize: 12, fontWeight: 700, color: '#f87171' }}>
                    <span style={{ width: 8, height: 8, borderRadius: '50%', background: '#ef4444' }} />
                    Original Image (Detected)
                  </div>
                  <div className="visual-id-card">
                    <div className="visual-id-card-header">
                      <span>DRIVER'S LICENSE</span>
                      <span style={{ fontSize: 10, opacity: 0.85 }}>OFFICIAL ID</span>
                    </div>
                    <div className="visual-id-card-body">
                      <div className="visual-id-photo">
                        <svg width="60" height="75" viewBox="0 0 60 75" fill="none">
                          <circle cx="30" cy="24" r="16" fill="#fcd34d" />
                          <path d="M12 60 C12 42, 48 42, 48 60 Z" fill="#3b82f6" />
                          <circle cx="25" cy="22" r="2.5" fill="#1e293b" />
                          <circle cx="35" cy="22" r="2.5" fill="#1e293b" />
                          <path d="M26 30 Q30 33 34 30" stroke="#b45309" strokeWidth="1.5" strokeLinecap="round" />
                          <path d="M16 18 Q30 8 44 18" stroke="#1e293b" strokeWidth="3" strokeLinecap="round" fill="#1e293b" />
                        </svg>
                      </div>
                      <div>
                        <div className="visual-id-field">
                          <strong>Name:</strong> Ananya Sharma
                        </div>
                        <div className="visual-id-field">
                          <strong>DL No:</strong> DL1234567890
                        </div>
                        <div className="visual-id-field">
                          <strong>DOB:</strong> 12-05-2001
                        </div>
                        <div style={{ marginTop: 6, display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                          <span style={{ fontFamily: 'cursive', fontSize: 12, color: '#334155' }}>Ananya</span>
                          <span style={{ fontFamily: 'monospace', fontSize: 9, letterSpacing: '2px', color: '#64748b' }}>|||||||||||||</span>
                        </div>
                      </div>
                    </div>
                  </div>
                </div>

                {/* Arrow */}
                <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 6, color: '#10b981' }}>
                  <ArrowRight size={24} />
                  <span style={{ fontSize: 11, fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.5px' }}>Redacted</span>
                </div>

                {/* Sanitized Image Card */}
                <div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 8, fontSize: 12, fontWeight: 700, color: '#34d399' }}>
                    <span style={{ width: 8, height: 8, borderRadius: '50%', background: '#10b981' }} />
                    Sanitized Image (Before sending to AI)
                  </div>
                  <div className="visual-id-card">
                    <div className="visual-id-card-header" style={{ background: '#0f766e' }}>
                      <span>DRIVER'S LICENSE</span>
                      <span style={{ fontSize: 10, opacity: 0.85 }}>REDACTED</span>
                    </div>
                    <div className="visual-id-card-body">
                      <div className="visual-id-photo blurred">
                        <svg width="60" height="75" viewBox="0 0 60 75" fill="none">
                          <circle cx="30" cy="24" r="16" fill="#fcd34d" />
                          <path d="M12 60 C12 42, 48 42, 48 60 Z" fill="#3b82f6" />
                        </svg>
                      </div>
                      <div>
                        <div className="visual-id-field">
                          <strong>Name:</strong> <span className="visual-masked-pill">[PERSON_001]</span>
                        </div>
                        <div className="visual-id-field">
                          <strong>DL No:</strong> <span className="visual-masked-pill">[ID_001]</span>
                        </div>
                        <div className="visual-id-field">
                          <strong>DOB:</strong> <span className="visual-masked-pill">[DATE_001]</span>
                        </div>
                        <div style={{ marginTop: 6, display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                          <span style={{ fontFamily: 'cursive', fontSize: 12, color: '#cbd5e1' }}>••••••••</span>
                          <span style={{ fontFamily: 'monospace', fontSize: 9, letterSpacing: '2px', color: '#64748b' }}>|||||||||||||</span>
                        </div>
                      </div>
                    </div>
                  </div>
                </div>

                {/* Detection Results Checklist */}
                <div style={{ background: '#0d1527', border: '1px solid rgba(56, 189, 248, 0.25)', borderRadius: 10, padding: '14px 16px' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13, fontWeight: 700, color: '#38bdf8', marginBottom: 10 }}>
                    <Scan size={14} /> Detection Result
                  </div>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 8, fontSize: 12 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, color: '#cbd5e1' }}>
                      <CheckCircle2 size={15} color="#34d399" />
                      <span>Person name — <strong>Detected &amp; Masked</strong></span>
                    </div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, color: '#cbd5e1' }}>
                      <CheckCircle2 size={15} color="#34d399" />
                      <span>ID number — <strong>Detected &amp; Masked</strong></span>
                    </div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, color: '#cbd5e1' }}>
                      <CheckCircle2 size={15} color="#34d399" />
                      <span>Date of birth — <strong>Detected &amp; Masked</strong></span>
                    </div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, color: '#cbd5e1' }}>
                      <CheckCircle2 size={15} color="#34d399" />
                      <span>Face — <strong>Detected &amp; Blurred</strong></span>
                    </div>
                  </div>
                </div>
              </div>
            </div>

            {/* 4 Feature Matrix Cards */}
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))', gap: 16 }}>
              {/* Supported File Types */}
              <div className="card">
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 14, fontWeight: 700, color: '#38bdf8', marginBottom: 12 }}>
                  <FileText size={16} /> Supported File Types
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 8, fontSize: 12.5 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    <span className="badge badge-High" style={{ padding: '2px 8px', fontSize: 11 }}>PDF</span>
                    <span><strong>.pdf</strong> — Multi-page documents &amp; forms</span>
                  </div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    <span className="badge badge-Medium" style={{ padding: '2px 8px', fontSize: 11 }}>DOCX</span>
                    <span><strong>.docx</strong> — Word paragraphs &amp; embedded media</span>
                  </div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    <span className="badge badge-Low" style={{ padding: '2px 8px', fontSize: 11 }}>IMAGES</span>
                    <span><strong>.png, .jpg, .jpeg, .webp, .bmp, .tiff</strong></span>
                  </div>
                </div>
                <div style={{ borderTop: '1px solid var(--border)', marginTop: 12, paddingTop: 10, fontSize: 11.5, color: '#94a3b8', display: 'flex', flexDirection: 'column', gap: 4 }}>
                  <div>✔ Extracts text (OCR) from images and PDF pages</div>
                  <div>✔ Analyzes both text and visual content</div>
                  <div>✔ Detects IDs, documents and personal information</div>
                  <div>✔ Masks/redacts sensitive data before submission</div>
                </div>
              </div>

              {/* What We Detect in Images */}
              <div className="card">
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 14, fontWeight: 700, color: '#38bdf8', marginBottom: 12 }}>
                  <ImageIcon size={16} /> What We Detect in Images
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 9, fontSize: 12 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    <UserCheck size={14} color="#38bdf8" />
                    <span><strong>ID documents:</strong> Aadhaar, PAN, Driver's License, Passport</span>
                  </div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    <CreditCard size={14} color="#38bdf8" />
                    <span><strong>Cards:</strong> Credit / Debit card numbers &amp; CVV</span>
                  </div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    <Eye size={14} color="#38bdf8" />
                    <span><strong>Faces:</strong> Photo IDs &amp; portraits (blurred or masked)</span>
                  </div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    <FileText size={14} color="#38bdf8" />
                    <span><strong>Sensitive text:</strong> Account numbers, addresses, signatures</span>
                  </div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    <Sparkles size={14} color="#38bdf8" />
                    <span><strong>Other visual data:</strong> Certificates, invoices, forms</span>
                  </div>
                </div>
              </div>

              {/* Technologies Used */}
              <div className="card">
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 14, fontWeight: 700, color: '#38bdf8', marginBottom: 12 }}>
                  <Cpu size={16} /> Technologies Used
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 12, fontSize: 12 }}>
                  <div>
                    <div style={{ fontWeight: 700, color: '#f1f5f9', display: 'flex', alignItems: 'center', gap: 6 }}>
                      <Scan size={13} color="#38bdf8" /> OCR (Text Extraction)
                    </div>
                    <div style={{ color: '#94a3b8', fontSize: 11.5 }}>
                      Extracts text locally from PDFs and images via Tesseract &amp; PDF.js.
                    </div>
                  </div>
                  <div>
                    <div style={{ fontWeight: 700, color: '#f1f5f9', display: 'flex', alignItems: 'center', gap: 6 }}>
                      <ImageIcon size={13} color="#38bdf8" /> Image Analysis
                    </div>
                    <div style={{ color: '#94a3b8', fontSize: 11.5 }}>
                      Identifies IDs, cards, faces and sensitive bounding box regions.
                    </div>
                  </div>
                  <div>
                    <div style={{ fontWeight: 700, color: '#f1f5f9', display: 'flex', alignItems: 'center', gap: 6 }}>
                      <FileCode size={13} color="#38bdf8" /> Pattern &amp; NLP Detection
                    </div>
                    <div style={{ color: '#94a3b8', fontSize: 11.5 }}>
                      Detects emails, phone numbers, IDs, account numbers, and NER entities.
                    </div>
                  </div>
                </div>
              </div>

              {/* Security Guarantees */}
              <div className="card">
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 14, fontWeight: 700, color: '#38bdf8', marginBottom: 12 }}>
                  <Shield size={16} color="#34d399" /> Security Guarantees
                </div>
                <div className="visual-guarantee-grid">
                  <div className="visual-guarantee-item">
                    <Ban size={16} color="#f87171" />
                    <span>No original file content sent to AI</span>
                  </div>
                  <div className="visual-guarantee-item">
                    <Lock size={16} color="#34d399" />
                    <span>All analysis &amp; masking happen locally</span>
                  </div>
                  <div className="visual-guarantee-item">
                    <Trash2 size={16} color="#fbbf24" />
                    <span>Original files not stored on disk</span>
                  </div>
                  <div className="visual-guarantee-item">
                    <CheckCircle2 size={16} color="#38bdf8" />
                    <span>Only sanitized content submitted</span>
                  </div>
                </div>
                <div style={{ marginTop: 10, fontSize: 11, color: '#64748b', textAlign: 'center' }}>
                  Temporary data auto-deleted after processing or tab close.
                </div>
              </div>
            </div>

            {/* Key Takeaway Banner */}
            <div className="visual-takeaway">
              <div style={{ width: 36, height: 36, borderRadius: '50%', background: 'rgba(56, 189, 248, 0.2)', display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
                <CheckCircle2 size={20} color="#38bdf8" />
              </div>
              <div>
                <div style={{ fontSize: 12, fontWeight: 800, textTransform: 'uppercase', letterSpacing: '0.8px', color: '#c084fc', marginBottom: 2 }}>
                  ★ Key Takeaway
                </div>
                <div style={{ fontSize: 13, color: '#f1f5f9', lineHeight: 1.5 }}>
                  <strong>PROMPT SENTINEL</strong> can analyze visual images in PDFs and DOCX files, detect sensitive information (e.g., ID cards, faces, account numbers), and mask or redact it before it ever reaches the AI.
                </div>
              </div>
            </div>
          </div>
        )}

        {activeTab === 'overview' && (
          <>
            <div className="kpi-grid">
              <div className="kpi-card">
                <div className="kpi-label">
                  Prompts &amp; Files Screened <Eye size={15} color="#38bdf8" />
                </div>
                <div className="kpi-value">{stats.totalScreened}</div>
              </div>
              <div className="kpi-card">
                <div className="kpi-label">
                  Sensitive Entities Protected <Lock size={15} color="#34d399" />
                </div>
                <div className="kpi-value">{stats.totalEntitiesDetected}</div>
              </div>
              <div className="kpi-card">
                <div className="kpi-label">
                  Masked Submissions <Shield size={15} color="#60a5fa" />
                </div>
                <div className="kpi-value">{stats.actions?.Mask || 0}</div>
              </div>
              <div className="kpi-card">
                <div className="kpi-label">
                  Blocked Submissions <AlertTriangle size={15} color="#f87171" />
                </div>
                <div className="kpi-value">{stats.actions?.Block || 0}</div>
              </div>
            </div>

            <div className="two-col">
              <div className="card">
                <h3 style={{ margin: '0 0 14px', fontSize: 15 }}>Detected Entity Breakdown</h3>
                {topCategories.length === 0 ? (
                  <p style={{ color: 'var(--muted)', fontSize: 13 }}>
                    No sensitive entities recorded yet. Run a prompt in the Scanner &amp; Sandbox or use ChatGPT / Gemini.
                  </p>
                ) : (
                  topCategories.map(([cat, count]) => (
                    <div key={cat} className="bar-row">
                      <span>{ENTITY_CATEGORIES[cat]?.label || cat}</span>
                      <div className="bar-track">
                        <div className="bar-fill" style={{ width: `${Math.round((count / maxCatCount) * 100)}%` }} />
                      </div>
                      <span style={{ textAlign: 'right', color: 'var(--muted)' }}>{count}</span>
                    </div>
                  ))
                )}
              </div>

              <div className="card">
                <h3 style={{ margin: '0 0 14px', fontSize: 15 }}>Risk Level &amp; Platform Breakdown</h3>
                {['High', 'Medium', 'Low', 'None'].map((level) => {
                  const val = stats.riskCounts?.[level] || 0;
                  const pct = stats.totalScreened ? Math.round((val / stats.totalScreened) * 100) : 0;
                  return (
                    <div key={level} className="bar-row">
                      <span className={`badge badge-${level}`}>{level}</span>
                      <div className="bar-track">
                        <div className="bar-fill" style={{ width: `${pct}%` }} />
                      </div>
                      <span style={{ textAlign: 'right', color: 'var(--muted)' }}>{val}</span>
                    </div>
                  );
                })}
                <div style={{ borderTop: '1px solid var(--border)', marginTop: 14, paddingTop: 12, fontSize: 12.5 }}>
                  <div style={{ fontWeight: 700, marginBottom: 6 }}>By AI Platform</div>
                  <div style={{ display: 'flex', gap: 14, flexWrap: 'wrap', color: 'var(--muted)' }}>
                    <span>ChatGPT: <strong style={{ color: 'var(--text)' }}>{stats.platformCounts?.[PLATFORMS.CHATGPT] || 0}</strong></span>
                    <span>Google Gemini: <strong style={{ color: 'var(--text)' }}>{stats.platformCounts?.[PLATFORMS.GEMINI] || 0}</strong></span>
                  </div>
                </div>
              </div>
            </div>
          </>
        )}

        {activeTab === 'logs' && (
          <div className="card">
            <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', alignItems: 'center', gap: 10, marginBottom: 14 }}>
              <h3 style={{ margin: 0, fontSize: 15 }}>Audit History ({filteredLogs.length} of {logs.length} events)</h3>
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                <select className="select-input" value={actionFilter} onChange={(e) => setActionFilter(e.target.value)}>
                  <option value="All">All Actions</option>
                  {Object.values(PRIVACY_ACTIONS).map((act) => (
                    <option key={act} value={act}>{act}</option>
                  ))}
                </select>
                <select className="select-input" value={riskFilter} onChange={(e) => setRiskFilter(e.target.value)}>
                  <option value="All">All Risks</option>
                  <option value="High">High</option>
                  <option value="Medium">Medium</option>
                  <option value="Low">Low</option>
                  <option value="None">None</option>
                </select>
                <button
                  type="button"
                  className="btn-secondary"
                  onClick={async () => {
                    await clearDashboardData();
                    refreshData();
                  }}
                >
                  <Trash2 size={14} /> Clear Logs
                </button>
              </div>
            </div>
            <div className="table-wrap">
              <table className="log-table">
                <thead>
                  <tr>
                    <th>Timestamp</th>
                    <th>Platform</th>
                    <th>Source</th>
                    <th>Risk</th>
                    <th>Score</th>
                    <th>Action</th>
                    <th>Categories</th>
                    <th>Details</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredLogs.map((log) => (
                    <tr key={log.id}>
                      <td>{new Date(log.timestamp).toLocaleString()}</td>
                      <td>{log.platform}</td>
                      <td>{log.inputType}</td>
                      <td><span className={`badge badge-${log.riskLevel}`}>{log.riskLevel}</span></td>
                      <td>{log.riskScore}</td>
                      <td><span className={`badge badge-${log.action}`}>{log.action}</span></td>
                      <td>{(log.categories || []).join(', ') || '—'}</td>
                      <td style={{ color: 'var(--muted)' }}>{log.summary}</td>
                    </tr>
                  ))}
                  {filteredLogs.length === 0 && (
                    <tr>
                      <td colSpan={8} style={{ textAlign: 'center', color: 'var(--muted)', padding: 24 }}>
                        No screening logs match the current filter.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {activeTab === 'settings' && (
          <div className="two-col">
            <div className="card">
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 }}>
                <h3 style={{ margin: 0, fontSize: 15 }}>Platform &amp; Risk Action Policies</h3>
                <button
                  type="button"
                  className="btn-secondary"
                  onClick={() => handleSaveSettings(structuredClone(DEFAULT_SETTINGS))}
                >
                  <RotateCcw size={13} /> Reset Defaults
                </button>
              </div>

              <div className="switch-row">
                <span>Protect ChatGPT (chatgpt.com / chat.openai.com)</span>
                <input
                  type="checkbox"
                  checked={settings.platforms?.chatgpt !== false}
                  onChange={(e) =>
                    handleSaveSettings({
                      ...settings,
                      platforms: { ...settings.platforms, chatgpt: e.target.checked }
                    })
                  }
                />
              </div>
              <div className="switch-row" style={{ marginBottom: 10 }}>
                <span>Protect Google Gemini (gemini.google.com)</span>
                <input
                  type="checkbox"
                  checked={settings.platforms?.gemini !== false}
                  onChange={(e) =>
                    handleSaveSettings({
                      ...settings,
                      platforms: { ...settings.platforms, gemini: e.target.checked }
                    })
                  }
                />
              </div>

              {['Low', 'Medium', 'High'].map((level) => (
                <div key={level} className="switch-row">
                  <div>
                    <span className={`badge badge-${level}`}>{level} Risk</span>
                    <div style={{ fontSize: 11.5, color: 'var(--muted)', marginTop: 4 }}>
                      Default action for {level.toLowerCase()}-risk prompts
                    </div>
                  </div>
                  <select
                    className="select-input"
                    value={settings.riskPolicies[level]}
                    onChange={(e) =>
                      handleSaveSettings({
                        ...settings,
                        riskPolicies: { ...settings.riskPolicies, [level]: e.target.value }
                      })
                    }
                  >
                    {Object.values(PRIVACY_ACTIONS).map((act) => (
                      <option key={act} value={act}>
                        {act}
                      </option>
                    ))}
                  </select>
                </div>
              ))}

              <div className="switch-row" style={{ marginTop: 8 }}>
                <span>Ask before masking sensitive prompts (Mask / Allow prompt)</span>
                <input
                  type="checkbox"
                  checked={settings.confirmBeforeMask !== false}
                  onChange={(e) => handleSaveSettings({ ...settings, confirmBeforeMask: e.target.checked })}
                />
              </div>
              <div className="switch-row">
                <span>Real-time screening while typing</span>
                <input
                  type="checkbox"
                  checked={settings.realTimeScreening}
                  onChange={(e) => handleSaveSettings({ ...settings, realTimeScreening: e.target.checked })}
                />
              </div>
              <div className="switch-row">
                <span>Local response restoration in AI output</span>
                <input
                  type="checkbox"
                  checked={settings.autoRestore}
                  onChange={(e) => handleSaveSettings({ ...settings, autoRestore: e.target.checked })}
                />
              </div>

              <div style={{ marginTop: 16 }}>
                <div style={{ fontSize: 13, fontWeight: 600, marginBottom: 6 }}>Custom Sensitive Keywords</div>
                <div style={{ display: 'flex', gap: 8 }}>
                  <input
                    className="select-input"
                    style={{ flex: 1, padding: '8px 10px' }}
                    value={newKeyword}
                    onChange={(e) => setNewKeyword(e.target.value)}
                    placeholder="e.g. Project Apollo, InternalCodename"
                  />
                  <button
                    type="button"
                    className="btn-secondary"
                    onClick={() => {
                      const trimmed = newKeyword.trim();
                      if (!trimmed) return;
                      if (!settings.customKeywords.includes(trimmed)) {
                        handleSaveSettings({
                          ...settings,
                          customKeywords: [...settings.customKeywords, trimmed]
                        });
                      }
                      setNewKeyword('');
                    }}
                  >
                    Add
                  </button>
                </div>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 10 }}>
                  {settings.customKeywords.map((kw) => (
                    <span
                      key={kw}
                      className="badge badge-Medium"
                      style={{ cursor: 'pointer', gap: 6 }}
                      onClick={() =>
                        handleSaveSettings({
                          ...settings,
                          customKeywords: settings.customKeywords.filter((k) => k !== kw)
                        })
                      }
                      title="Click to remove"
                    >
                      {kw} ×
                    </span>
                  ))}
                </div>
              </div>
            </div>

            <div className="card">
              <h3 style={{ margin: '0 0 12px', fontSize: 15 }}>Detectors (Regex + Compromise.js NER)</h3>
              {[
                ['apiKeys', 'API Keys & Secret Tokens (OpenAI, Gemini, GitHub, AWS, JWT)'],
                ['passwords', 'Passwords & Credentials'],
                ['financial', 'Financial Data (Currency Amounts, Cards + Luhn, Bank/UPI/IFSC)'],
                ['govIds', 'Government IDs (PAN, Aadhaar, SSN)'],
                ['emails', 'Email Addresses'],
                ['phones', 'Phone & Landline Numbers'],
                ['ipAddresses', 'IPv4 Addresses'],
                ['nerPerson', 'Person Names (Compromise.js NER)'],
                ['nerOrg', 'Organizations (Compromise.js NER)'],
                ['nerLocation', 'Locations (Compromise.js NER)'],
                ['contextualAnalysis', 'Contextual Risk Boost Analysis']
              ].map(([key, label]) => (
                <div key={key} className="switch-row">
                  <span>{label}</span>
                  <input
                    type="checkbox"
                    checked={Boolean(settings.detectors[key])}
                    onChange={(e) =>
                      handleSaveSettings({
                        ...settings,
                        detectors: { ...settings.detectors, [key]: e.target.checked }
                      })
                    }
                  />
                </div>
              ))}
            </div>
          </div>
        )}

        {pendingWarn && (
          <div className="modal-backdrop">
            <div className="modal-card">
              <h3 style={{ margin: '0 0 8px', display: 'flex', alignItems: 'center', gap: 8 }}>
                <AlertTriangle size={18} color="#fbbf24" />
                Privacy Warning ({targetPlatform})
              </h3>
              <p style={{ margin: '0 0 12px', color: 'var(--muted)', fontSize: 13 }}>
                Detected {pendingWarn.analysis.detections.length} sensitive item(s) (
                <strong>{pendingWarn.analysis.riskLevel} Risk</strong>, Score {pendingWarn.analysis.riskScore}/100).
                Choose how to proceed:
              </p>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6, maxHeight: 170, overflowY: 'auto', marginBottom: 16 }}>
                {pendingWarn.analysis.detections.map((d, i) => (
                  <div
                    key={`${d.start}-${i}`}
                    style={{
                      display: 'flex',
                      justifyContent: 'space-between',
                      padding: '8px 10px',
                      background: 'var(--surface-2)',
                      borderRadius: 8,
                      fontSize: 12
                    }}
                  >
                    <span>
                      <strong>{d.categoryLabel}</strong>: <code>{redactForDisplay(d.value)}</code>
                    </span>
                    <span className={`badge badge-${d.risk}`}>{d.risk}</span>
                  </div>
                ))}
              </div>
              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, flexWrap: 'wrap' }}>
                <button type="button" className="btn-secondary" onClick={() => setPendingWarn(null)}>
                  Cancel
                </button>
                <button
                  type="button"
                  className="btn-secondary"
                  style={{ borderColor: 'rgba(251, 191, 36, 0.6)', color: '#fde68a' }}
                  onClick={async () => {
                    const analysis = pendingWarn.analysis;
                    setPendingWarn(null);
                    await executeWorkflowAction(PRIVACY_ACTIONS.WARN, analysis);
                  }}
                >
                  Allow &amp; Send Unmasked
                </button>
                <button
                  type="button"
                  className="btn-primary"
                  style={{ width: 'auto', marginTop: 0 }}
                  onClick={async () => {
                    const analysis = pendingWarn.analysis;
                    setPendingWarn(null);
                    await executeWorkflowAction(PRIVACY_ACTIONS.MASK, analysis);
                  }}
                >
                  Mask &amp; Send Safely
                </button>
              </div>
            </div>
          </div>
        )}
      </main>
    </div>
  );
}
