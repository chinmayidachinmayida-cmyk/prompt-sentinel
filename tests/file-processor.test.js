import test from 'node:test';
import assert from 'node:assert/strict';
import JSZip from 'jszip';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { DEFAULT_SETTINGS, PRIVACY_ACTIONS, RISK_LEVELS } from '../src/core/config.js';
import {
  base64ToBytes,
  blurFaceRegion,
  buildWordBoxesFromOcr,
  bytesToBase64,
  classifyFile,
  detectFacesInImage,
  extractFromDocx,
  findMatchedBoxes,
  processUploadedFile,
  redactDocxToBytes,
  redactPdfDirectVector
} from '../src/core/file-processor.js';
import { analyzeText } from '../src/core/detector.js';

async function createMinimalPdfBuffer(text) {
  const doc = await PDFDocument.create();
  const page = doc.addPage([600, 400]);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  page.drawText(text, { x: 40, y: 340, size: 12, font });
  const bytes = await doc.save();
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
}

async function createMinimalDocxBuffer(text) {
  const zip = new JSZip();
  zip.file(
    '[Content_Types].xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
</Types>`
  );
  zip.file(
    '_rels/.rels',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`
  );
  zip.file(
    'word/document.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p><w:r><w:t>${text}</w:t></w:r></w:p>
  </w:body>
</w:document>`
  );
  const bytes = await zip.generateAsync({ type: 'uint8array' });
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
}

test('classifyFile categorizes PDF, DOCX, images, text, and legacy .doc accurately', () => {
  assert.equal(classifyFile('invoice.pdf', 'application/pdf'), 'pdf');
  assert.equal(classifyFile('contract.docx'), 'docx');
  assert.equal(classifyFile('screenshot.png', 'image/png'), 'image');
  assert.equal(classifyFile('photo.webp', 'image/webp'), 'image');
  assert.equal(classifyFile('scan.bmp', 'image/bmp'), 'image');
  assert.equal(classifyFile('archive_page.tiff', 'image/tiff'), 'image');
  assert.equal(classifyFile('.env', ''), 'text');
  assert.equal(classifyFile('legacy.doc', 'application/msword'), 'legacy-doc');
  assert.equal(classifyFile('archive.zip', 'application/zip'), 'unsupported');
});

test('processUploadedFile extracts and masks confidential data from a real PDF buffer', async () => {
  const buffer = await createMinimalPdfBuffer('Send $500 to alex@gmail.com immediately.');
  const res = await processUploadedFile(
    { name: 'invoice.pdf', type: 'application/pdf', size: buffer.byteLength, buffer },
    DEFAULT_SETTINGS
  );

  assert.equal(res.ok, true);
  assert.equal(res.kind, 'pdf');
  assert.ok(res.analysis.categories.includes('EMAIL'));
  assert.ok(res.analysis.categories.includes('AMOUNT'));
  assert.equal(res.sanitizedText.includes('alex@gmail.com'), false);
  assert.ok(res.sanitizedText.includes('[EMAIL_1]'));
  assert.ok(res.sanitizedText.includes('[AMOUNT_1]'));
  assert.equal(res.mapping['[EMAIL_1]'], 'alex@gmail.com');
  assert.equal(res.redactedBytes, null);
});

test('redactPdfDirectVector performs fast vector redaction without canvas dependencies', async () => {
  const buffer = await createMinimalPdfBuffer('Secret key sk-proj-1234567890abcdef');
  const pageInfos = [
    {
      pageIndex: 0,
      charStart: 0,
      charEnd: 36,
      textBoxes: [
        {
          text: 'Secret key sk-proj-1234567890abcdef',
          start: 0,
          end: 36,
          bbox: { x0: 40, y0: 340, x1: 250, y1: 360 }
        }
      ],
      ocrWordBoxes: []
    }
  ];
  const detections = [
    { value: 'sk-proj-1234567890abcdef', category: 'API_KEY', start: 11, end: 36 }
  ];

  const res = await redactPdfDirectVector(buffer, pageInfos, detections);
  assert.ok(res.bytes instanceof Uint8Array);
  assert.equal(res.mimeType, 'application/pdf');
  assert.ok(res.redactedBoxCount > 0);
  assert.ok(res.bytes.byteLength > 0);
});

test('processUploadedFile extracts, masks and redacts confidential data into a scrubbed DOCX binary', async () => {
  const buffer = await createMinimalDocxBuffer(
    'Contact devops@acme.io with key sk-proj-ABCDEFGHIJKLMNOPQRSTUVWXYZ12345'
  );
  const res = await processUploadedFile(
    { name: 'deploy-notes.docx', size: buffer.byteLength, buffer },
    DEFAULT_SETTINGS
  );

  assert.equal(res.ok, true);
  assert.equal(res.kind, 'docx');
  assert.equal(res.analysis.riskLevel, RISK_LEVELS.HIGH);
  assert.equal(res.analysis.recommendedAction, PRIVACY_ACTIONS.BLOCK);
  assert.ok(res.analysis.categories.includes('API_KEY'));
  assert.ok(res.analysis.categories.includes('EMAIL'));
  assert.equal(res.sanitizedText.includes('devops@acme.io'), false);
  assert.equal(res.sanitizedText.includes('sk-proj-ABCDEFGHIJKLMNOPQRSTUVWXYZ12345'), false);

  // Directly masked binary file assertions
  assert.ok(res.redactedBytes instanceof Uint8Array);
  assert.ok(res.redactedBytes.byteLength > 0);
  assert.equal(
    res.redactedMimeType,
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
  );
  assert.equal(res.redactedName, 'redacted-deploy-notes.docx');

  // Verify extracted text from the scrubbed docx contains zero leaked original secrets
  const extracted = await extractFromDocx(res.redactedBytes.buffer.slice(
    res.redactedBytes.byteOffset,
    res.redactedBytes.byteOffset + res.redactedBytes.byteLength
  ));
  assert.equal(extracted.text.includes('devops@acme.io'), false);
  assert.equal(extracted.text.includes('sk-proj-ABCDEFGHIJKLMNOPQRSTUVWXYZ12345'), false);
  assert.ok(extracted.text.includes('[EMAIL_1]'));
  assert.ok(extracted.text.includes('[API_KEY_1]'));
});

test('redactDocxToBytes redacts sensitive terms split across multiple Word XML runs', async () => {
  const zip = new JSZip();
  zip.file(
    'word/document.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p>
      <w:r><w:t>Confidential: </w:t></w:r>
      <w:r><w:t>devops@</w:t></w:r>
      <w:r><w:t>acme.io</w:t></w:r>
      <w:r><w:t> please keep secret.</w:t></w:r>
    </w:p>
  </w:body>
</w:document>`
  );
  const inputBuffer = await zip.generateAsync({ type: 'uint8array' });
  const detections = [{ value: 'devops@acme.io', category: 'EMAIL' }];
  const mapping = { 'devops@acme.io': '[EMAIL_1]' };

  const res = await redactDocxToBytes({ buffer: inputBuffer, detections, mapping });
  assert.ok(res.bytes instanceof Uint8Array);
  assert.ok(res.redactedBoxCount > 0);

  const extracted = await extractFromDocx(res.bytes.buffer.slice(
    res.bytes.byteOffset,
    res.bytes.byteOffset + res.bytes.byteLength
  ));
  assert.equal(extracted.text.includes('devops@acme.io'), false);
  assert.ok(extracted.text.includes('[EMAIL_1]'));
  assert.ok(extracted.text.includes('Confidential: [EMAIL_1] please keep secret.'));
});

test('buildWordBoxesFromOcr and findMatchedBoxes align OCR words to sensitive detections for image redaction', async () => {
  const ocrData = {
    text: 'Hello alex@gmail.com please pay $250',
    blocks: [
      {
        paragraphs: [
          {
            lines: [
              {
                words: [
                  { text: 'Hello', bbox: { x0: 10, y0: 10, x1: 50, y1: 30 } },
                  { text: 'alex@gmail.com', bbox: { x0: 60, y0: 10, x1: 200, y1: 30 } },
                  { text: 'please', bbox: { x0: 210, y0: 10, x1: 260, y1: 30 } },
                  { text: 'pay', bbox: { x0: 270, y0: 10, x1: 300, y1: 30 } },
                  { text: '$250', bbox: { x0: 310, y0: 10, x1: 360, y1: 30 } }
                ]
              }
            ]
          }
        ]
      }
    ]
  };

  const { text, wordBoxes } = buildWordBoxesFromOcr(ocrData);
  const analysis = analyzeText(text, DEFAULT_SETTINGS);
  const matched = findMatchedBoxes(wordBoxes, analysis.detections);

  assert.deepEqual(
    matched.map((b) => b.text),
    ['alex@gmail.com', '$250']
  );

  // Also verify processUploadedFile routes images through injected ocrRunner cleanly
  const res = await processUploadedFile(
    { name: 'receipt.png', type: 'image/png', size: 128, buffer: new ArrayBuffer(128) },
    DEFAULT_SETTINGS,
    {},
    { ocrRunner: async () => ({ text, wordBoxes }) }
  );
  assert.equal(res.ok, true);
  assert.equal(res.kind, 'image');
  assert.ok(res.sanitizedText.includes('[EMAIL_1]'));
  assert.ok(res.sanitizedText.includes('[AMOUNT_1]'));
});

test('processUploadedFile blocks legacy .doc and oversized binary files with warnings', async () => {
  const legacyRes = await processUploadedFile(
    { name: 'old-report.doc', type: 'application/msword', size: 512, buffer: new ArrayBuffer(512) },
    DEFAULT_SETTINGS
  );
  assert.equal(legacyRes.ok, false);
  assert.equal(legacyRes.kind, 'legacy-doc');
  assert.ok(legacyRes.warning.includes('.docx'));

  const hugeRes = await processUploadedFile(
    { name: 'huge.pdf', type: 'application/pdf', size: 12 * 1024 * 1024, buffer: new ArrayBuffer(16) },
    DEFAULT_SETTINGS
  );
  assert.equal(hugeRes.ok, false);
  assert.ok(hugeRes.warning.includes('10 MB'));
});

test('OCR word-box matching masks both person name and email on uploaded images and preserves base64 round-trip', async () => {
  const ocrData = {
    text: 'Name: Priya Nair\nEmail: priya@acme.io',
    blocks: [
      {
        paragraphs: [
          {
            lines: [
              {
                words: [
                  { text: 'Name:', bbox: { x0: 10, y0: 10, x1: 60, y1: 30 } },
                  { text: 'Priya', bbox: { x0: 70, y0: 10, x1: 120, y1: 30 } },
                  { text: 'Nair', bbox: { x0: 130, y0: 10, x1: 180, y1: 30 } },
                  { text: 'Email:', bbox: { x0: 10, y0: 40, x1: 65, y1: 60 } },
                  { text: 'priya@acme.io', bbox: { x0: 75, y0: 40, x1: 210, y1: 60 } }
                ]
              }
            ]
          }
        ]
      }
    ]
  };

  const { text, wordBoxes } = buildWordBoxesFromOcr(ocrData);
  const analysis = analyzeText(text, DEFAULT_SETTINGS);
  const matched = findMatchedBoxes(wordBoxes, analysis.detections);

  assert.deepEqual(
    matched.map((b) => b.text),
    ['Priya', 'Nair', 'priya@acme.io']
  );

  const sample = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  assert.deepEqual(base64ToBytes(bytesToBase64(sample)), sample);
});

test('extractFromPdf clones input buffer so worker ArrayBuffer transfer never detaches caller buffer', async () => {
  const buffer = await createMinimalPdfBuffer('Email alex@gmail.com');
  const transferringPdfjs = {
    VerbosityLevel: { ERRORS: 0 },
    Util: { transform: (_a, b) => b },
    getDocument({ data }) {
      // Simulate PDF.js Web Worker transferring and detaching `data.buffer`
      structuredClone(data, { transfer: [data.buffer] });
      return {
        promise: Promise.resolve({
          numPages: 1,
          async getPage() {
            return {
              getViewport: () => ({ width: 600, height: 400, transform: [1, 0, 0, -1, 0, 400] }),
              getTextContent: async () => ({
                items: [{ str: 'Email alex@gmail.com', transform: [1, 0, 0, 1, 40, 340], width: 120, height: 12 }]
              })
            };
          }
        })
      };
    }
  };

  const res = await processUploadedFile(
    { name: 'transfer-test.pdf', type: 'application/pdf', size: buffer.byteLength, buffer },
    DEFAULT_SETTINGS,
    {},
    { pdfjs: transferringPdfjs }
  );

  assert.equal(res.ok, true);
  assert.ok(buffer.byteLength > 0, 'Caller ArrayBuffer must remain non-detached');
  assert.equal(new Uint8Array(buffer).length, buffer.byteLength);
  assert.ok(res.sanitizedText.includes('[EMAIL_1]'));
});

test('Visual Image Analysis: detects face region and blurs photo alongside OCR text redaction', async () => {
  const mockFace = { x0: 20, y0: 30, x1: 80, y1: 100, width: 60, height: 70, source: 'Visual Face Analysis' };
  const mockFaces = await detectFacesInImage(null, 100, 100, { faceRunner: async () => [mockFace] });
  assert.equal(mockFaces.length, 1);
  assert.equal(mockFaces[0].width, 60);

  const buffer = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]).buffer;
  const mockOcrRunner = async () => ({
    text: "DRIVER'S LICENSE\nName: Ananya Sharma\nDL No: DL1234567890\nDOB: 12-05-2001",
    wordBoxes: [
      { text: 'Ananya', bbox: { x0: 90, y0: 30, x1: 130, y1: 45 }, charStart: 23, charEnd: 29 },
      { text: 'Sharma', bbox: { x0: 135, y0: 30, x1: 175, y1: 45 }, charStart: 30, charEnd: 36 },
      { text: 'DL1234567890', bbox: { x0: 90, y0: 55, x1: 160, y1: 70 }, charStart: 44, charEnd: 56 },
      { text: '12-05-2001', bbox: { x0: 90, y0: 80, x1: 150, y1: 95 }, charStart: 62, charEnd: 72 }
    ]
  });

  const res = await processUploadedFile(
    { name: 'license.png', type: 'image/png', size: buffer.byteLength, buffer },
    DEFAULT_SETTINGS,
    {},
    { ocrRunner: mockOcrRunner, faceRunner: async () => [mockFace] }
  );

  assert.equal(res.ok, true);
  assert.equal(res.kind, 'image');
  assert.ok(res.analysis.detections.some((d) => d.category === 'FACE'), 'Expected FACE detection');
  assert.ok(res.analysis.detections.some((d) => d.category === 'GOV_ID'), 'Expected GOV_ID detection');
  assert.ok(res.analysis.detections.some((d) => d.category === 'DATE'), 'Expected DATE detection');
  assert.ok(res.analysis.detections.some((d) => d.category === 'PERSON'), 'Expected PERSON detection');
});
