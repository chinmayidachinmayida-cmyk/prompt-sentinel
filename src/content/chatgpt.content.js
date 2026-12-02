import { chatgptAdapter } from './platforms/chatgpt.js';
import { startSentinelForPlatform } from './sentinel-runner.js';

// Dedicated Manifest V3 entry script for OpenAI ChatGPT
startSentinelForPlatform(chatgptAdapter);
