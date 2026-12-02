import { geminiAdapter } from './platforms/gemini.js';
import { startSentinelForPlatform } from './sentinel-runner.js';

// Dedicated Manifest V3 entry script for Google Gemini
startSentinelForPlatform(geminiAdapter);
