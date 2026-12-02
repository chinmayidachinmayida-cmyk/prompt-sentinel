import { build as viteBuild } from 'vite';
import { build as esbuild } from 'esbuild';
import { cpSync, existsSync, mkdirSync } from 'fs';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';
import { ensureIcons } from './generate-icons.mjs';
import { ensureVendorAssets } from './sync-vendor.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = resolve(__dirname, '..');
const distDir = resolve(rootDir, 'dist');

async function main() {
  ensureIcons(resolve(rootDir, 'public', 'icons'));
  ensureVendorAssets(resolve(rootDir, 'public', 'vendor'));

  console.log('1. Building React popup & dashboard with Vite...');
  await viteBuild({ configFile: resolve(rootDir, 'vite.config.js') });

  console.log('2. Bundling MV3 background service worker...');
  await esbuild({
    entryPoints: [resolve(rootDir, 'src/background/service-worker.js')],
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: 'chrome120',
    outfile: resolve(distDir, 'background.js'),
    minify: false,
    sourcemap: false
  });

  console.log('3. Bundling dedicated MV3 content scripts (ChatGPT & Gemini)...');
  await esbuild({
    entryPoints: [resolve(rootDir, 'src/content/chatgpt.content.js')],
    bundle: true,
    format: 'iife',
    platform: 'browser',
    target: 'chrome120',
    outfile: resolve(distDir, 'chatgpt-content.js'),
    minify: false,
    sourcemap: false
  });

  await esbuild({
    entryPoints: [resolve(rootDir, 'src/content/gemini.content.js')],
    bundle: true,
    format: 'iife',
    platform: 'browser',
    target: 'chrome120',
    outfile: resolve(distDir, 'gemini-content.js'),
    minify: false,
    sourcemap: false
  });

  console.log('4. Copying content styles...');
  const contentCssSrc = resolve(rootDir, 'src/content/content.css');
  if (existsSync(contentCssSrc)) {
    mkdirSync(distDir, { recursive: true });
    cpSync(contentCssSrc, resolve(distDir, 'content.css'));
  }

  console.log('Build complete! Load dist/ in chrome://extensions (Developer Mode).');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
