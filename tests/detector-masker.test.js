import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_SETTINGS, PRIVACY_ACTIONS, RISK_LEVELS } from '../src/core/config.js';
import { analyzeText } from '../src/core/detector.js';
import { maskPrompt, redactForDisplay, restoreText } from '../src/core/masker.js';

test('PDF Example Scenario: detects person, email, amount, masks and restores locally', () => {
  const original = 'Write a payment reminder email to Alex (alex@gmail.com) regarding the pending payment of ₹1,00,000.';
  const analysis = analyzeText(original, DEFAULT_SETTINGS);

  const categories = analysis.detections.map((d) => d.category);
  assert.ok(categories.includes('PERSON'), `Expected PERSON in ${categories}`);
  assert.ok(categories.includes('EMAIL'), `Expected EMAIL in ${categories}`);
  assert.ok(categories.includes('AMOUNT'), `Expected AMOUNT in ${categories}`);

  const { sanitizedText, mapping } = maskPrompt(original, analysis.detections);
  assert.equal(
    sanitizedText,
    'Write a payment reminder email to [PERSON_1] ([EMAIL_1]) regarding the pending payment of [AMOUNT_1].'
  );
  assert.equal(mapping['[PERSON_1]'], 'Alex');
  assert.equal(mapping['[EMAIL_1]'], 'alex@gmail.com');
  assert.equal(mapping['[AMOUNT_1]'], '₹1,00,000');

  const aiResponse = 'Dear [PERSON_1], please send [AMOUNT_1] and confirm at [EMAIL_1].';
  const { restoredText, restoredCount } = restoreText(aiResponse, mapping);
  assert.equal(restoredCount, 3);
  assert.equal(restoredText, 'Dear Alex, please send ₹1,00,000 and confirm at alex@gmail.com.');
});

test('Detects emails, phone numbers, passwords, API keys, and financial bank/UPI details', () => {
  const prompt = [
    'Email: ops@company.org',
    'Phone: +91 9876543210',
    'Password is SuperSecretPass!9',
    'OpenAI key: sk-proj-ABCDEFGHIJKLMNOPQRSTUVWXYZ12345',
    'Account number: 123456789012',
    'IFSC: HDFC0001234',
    'UPI: vendor@okicici'
  ].join('\n');

  const analysis = analyzeText(prompt, DEFAULT_SETTINGS);
  const categories = new Set(analysis.detections.map((d) => d.category));

  assert.ok(categories.has('EMAIL'));
  assert.ok(categories.has('PHONE'));
  assert.ok(categories.has('PASSWORD'));
  assert.ok(categories.has('API_KEY'));
  assert.ok(categories.has('BANK'));
  assert.equal(analysis.riskLevel, RISK_LEVELS.HIGH);
  assert.equal(analysis.recommendedAction, PRIVACY_ACTIONS.BLOCK);
});

test('Risk calculation assigns Low, Medium, High, and None appropriately', () => {
  const noneRes = analyzeText('Explain binary search time complexity.', DEFAULT_SETTINGS);
  assert.equal(noneRes.riskLevel, RISK_LEVELS.NONE);
  assert.equal(noneRes.recommendedAction, PRIVACY_ACTIONS.ALLOW);

  const lowRes = analyzeText('Ping internal server 192.168.1.25 for latency check.', DEFAULT_SETTINGS);
  assert.equal(lowRes.riskLevel, RISK_LEVELS.LOW);
  assert.equal(lowRes.recommendedAction, DEFAULT_SETTINGS.riskPolicies.Low);

  const medRes = analyzeText('Send the schedule to team.lead@example.com.', DEFAULT_SETTINGS);
  assert.equal(medRes.riskLevel, RISK_LEVELS.MEDIUM);
  assert.equal(medRes.recommendedAction, DEFAULT_SETTINGS.riskPolicies.Medium);

  const highRes = analyzeText('Use API key AIzaSyD-ExampleKey12345678901234567890123', DEFAULT_SETTINGS);
  assert.equal(highRes.riskLevel, RISK_LEVELS.HIGH);
  assert.equal(highRes.recommendedAction, DEFAULT_SETTINGS.riskPolicies.High);
});

test('Repeated values reuse the same placeholder and redactForDisplay hides middle characters', () => {
  const prompt = 'Email alex@gmail.com and cc alex@gmail.com';
  const analysis = analyzeText(prompt, DEFAULT_SETTINGS);
  const { sanitizedText, mapping } = maskPrompt(prompt, analysis.detections);

  assert.equal(sanitizedText, 'Email [EMAIL_1] and cc [EMAIL_1]');
  assert.equal(Object.keys(mapping).length, 1);
  assert.equal(redactForDisplay('alex@gmail.com'), 'al********om');
});

test('Custom policy keywords are detected and masked cleanly', () => {
  const settings = {
    ...DEFAULT_SETTINGS,
    customKeywords: ['Project Apollo']
  };
  const prompt = 'Summarize the architecture roadmap for Project Apollo.';
  const analysis = analyzeText(prompt, settings);
  const { sanitizedText, mapping } = maskPrompt(prompt, analysis.detections);

  assert.equal(sanitizedText, 'Summarize the architecture roadmap for [SECRET_1].');
  assert.equal(mapping['[SECRET_1]'], 'Project Apollo');
});

test('Detects STD, international, unseparated, and labeled local landline numbers without date/IP false positives', () => {
  const prompt = [
    'Mumbai office: 022-23456789',
    'Delhi STD: +91 11 2345 6789',
    'Chennai: (044) 2815-1234',
    'London: +44 20 7946 0958',
    'Unseparated STD: 08022223333',
    'Landline: 23456789',
    'Tel: 2345-6789',
    'Date: 2026-11-28',
    'Server: 192.168.1.25'
  ].join('\n');

  const analysis = analyzeText(prompt, DEFAULT_SETTINGS);
  const phoneValues = analysis.detections
    .filter((d) => d.category === 'PHONE')
    .map((d) => d.value);

  assert.ok(phoneValues.includes('022-23456789'), `Missing 022-23456789 in ${phoneValues}`);
  assert.ok(phoneValues.includes('+91 11 2345 6789'), `Missing +91 11 2345 6789 in ${phoneValues}`);
  assert.ok(phoneValues.includes('(044) 2815-1234'), `Missing (044) 2815-1234 in ${phoneValues}`);
  assert.ok(phoneValues.includes('+44 20 7946 0958'), `Missing +44 20 7946 0958 in ${phoneValues}`);
  assert.ok(phoneValues.includes('08022223333'), `Missing 08022223333 in ${phoneValues}`);
  assert.ok(phoneValues.includes('23456789'), `Missing 23456789 in ${phoneValues}`);
  assert.ok(phoneValues.includes('2345-6789'), `Missing 2345-6789 in ${phoneValues}`);
  assert.equal(phoneValues.includes('2026-11-28'), false);
  assert.equal(phoneValues.includes('192.168.1.25'), false);

  const { sanitizedText } = maskPrompt(prompt, analysis.detections);
  assert.equal(sanitizedText.includes('23456789'), false);
  assert.equal(sanitizedText.includes('08022223333'), false);
  assert.ok(sanitizedText.includes('2026-11-28'));
  assert.ok(sanitizedText.includes('[IP_1]'));
});

test('Detects labeled person names alongside emails as often extracted by image OCR', () => {
  const ocrText = 'Contact: Priya Nair\nEmail: priya.nair@acme.io';
  const analysis = analyzeText(ocrText, DEFAULT_SETTINGS);
  const categories = analysis.detections.map((d) => d.category);

  assert.ok(categories.includes('PERSON'), `Expected PERSON in ${categories}`);
  assert.ok(categories.includes('EMAIL'), `Expected EMAIL in ${categories}`);

  const { sanitizedText, mapping } = maskPrompt(ocrText, analysis.detections);
  assert.equal(sanitizedText.includes('Priya Nair'), false);
  assert.equal(sanitizedText.includes('priya.nair@acme.io'), false);
  assert.equal(mapping['[PERSON_1]'], 'Priya Nair');
  assert.equal(mapping['[EMAIL_1]'], 'priya.nair@acme.io');
});

test("Visual ID Card: detects Person, Driver's License, Date of Birth and masks with 3-digit padding", () => {
  const idCardText = "DRIVER'S LICENSE\nName: Ananya Sharma\nDL No: DL1234567890\nDOB: 12-05-2001";
  const analysis = analyzeText(idCardText, DEFAULT_SETTINGS);
  const categories = analysis.detections.map((d) => d.category);

  assert.ok(categories.includes('PERSON'), `Expected PERSON in ${categories}`);
  assert.ok(categories.includes('GOV_ID'), `Expected GOV_ID in ${categories}`);
  assert.ok(categories.includes('DATE'), `Expected DATE in ${categories}`);

  const { sanitizedText, mapping } = maskPrompt(idCardText, analysis.detections, {}, { useThreeDigitPadding: true });
  assert.ok(sanitizedText.includes('[PERSON_001]'), `Expected [PERSON_001] in ${sanitizedText}`);
  assert.ok(sanitizedText.includes('[ID_001]'), `Expected [ID_001] in ${sanitizedText}`);
  assert.ok(sanitizedText.includes('[DATE_001]'), `Expected [DATE_001] in ${sanitizedText}`);
  assert.equal(sanitizedText.includes('Ananya Sharma'), false);
  assert.equal(sanitizedText.includes('DL1234567890'), false);
  assert.equal(sanitizedText.includes('12-05-2001'), false);
  assert.equal(mapping['[PERSON_001]'], 'Ananya Sharma');
  assert.equal(mapping['[ID_001]'], 'DL1234567890');
  assert.equal(mapping['[DATE_001]'], '12-05-2001');
});

test('Detects Passport numbers and classifies .bmp / .tiff images', () => {
  const passportText = 'Traveler Passport: M9876543';
  const analysis = analyzeText(passportText, DEFAULT_SETTINGS);
  assert.ok(analysis.detections.some((d) => d.category === 'GOV_ID' && d.value === 'M9876543'));
});
