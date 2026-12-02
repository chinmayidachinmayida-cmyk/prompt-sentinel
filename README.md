# PROMPT SENTINEL

**An Intelligent Privacy Protection System for Generative AI Interactions** (Chrome Extension Manifest V3 + React Privacy Dashboard)

PROMPT SENTINEL acts as a local privacy security layer between users and Generative AI platforms (**ChatGPT** and **Google Gemini**).

## Project Folder Structure

```text
prompt-sentinel/
├── public/
│   ├── manifest.json              # Chrome Extension Manifest V3 configuration
│   └── icons/                     # Generated extension icons (16, 48, 128 px)
├── scripts/
│   ├── build.mjs                  # Vite + esbuild production bundler for extension
│   └── generate-icons.mjs         # PNG icon generator
├── src/
│   ├── core/
│   │   ├── config.js              # Risk levels, actions, default policies, categories
│   │   ├── detector.js            # Regex + Compromise.js NER + Contextual risk analysis
│   │   ├── masker.js              # Placeholder masking & local response restoration
│   │   └── storage.js             # Chrome Storage API wrapper with localStorage fallback
│   ├── content/
│   │   ├── platforms/
│   │   │   ├── chatgpt.js         # Dedicated ChatGPT DOM adapter
│   │   │   └── gemini.js          # Dedicated Google Gemini DOM adapter
│   │   ├── sentinel-runner.js     # Shared interception, file screening & DOM restoration
│   │   ├── chatgpt.content.js     # ChatGPT MV3 content script entry
│   │   ├── gemini.content.js      # Gemini MV3 content script entry
│   │   └── content.css            # Floating shield pill & warning/block modal styles
│   ├── background/
│   │   └── service-worker.js      # Ephemeral per-tab memory vault & audit event logger
│   ├── popup/
│   │   ├── main.jsx
│   │   └── PopupApp.jsx           # Extension popup UI
│   ├── dashboard/
│   │   ├── main.jsx
│   │   └── DashboardApp.jsx       # React Privacy Dashboard, Scanner, Logs & Settings
│   └── styles/
│       └── app.css
├── tests/
│   ├── detector-masker.test.js    # Unit tests for scanning, risk scoring, masking & restoration
│   └── workflow-storage.test.js   # Tests for storage, stats, history & ChatGPT/Gemini adapters
├── popup.html
├── dashboard.html
├── vite.config.js
└── package.json
```

## How to Run Locally

### 1. Install Dependencies
```bash
npm install
```

### 2. Run Automated Tests
```bash
npm test
```

### 3. Run the React Dashboard Locally (Dev Server)
```bash
npm run dev
```
Then open `http://localhost:5173/dashboard.html` in your browser to use the **Prompt Scanner & Sandbox**, **Privacy Statistics**, **Activity History**, and **Policies & Detectors** settings.

### 4. Build and Load the Chrome Extension (Manifest V3)
```bash
npm run build
```
1. Open `chrome://extensions/` in Google Chrome.
2. Enable **Developer mode** (top-right toggle).
3. Click **Load unpacked** and select the generated `dist/` folder.
4. Visit `https://chatgpt.com` or `https://gemini.google.com`, or click the **PROMPT SENTINEL** toolbar icon.
