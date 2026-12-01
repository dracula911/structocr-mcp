import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import StructOCR from 'structocr';
import {
  DOCUMENT_CATALOG,
  PRICING_SUMMARY,
  SCAN_DOCUMENT_TYPES,
  SCAN_METHOD_MAP,
} from '../src/catalog.js';
import { resolveFileInput } from '../src/input.js';
import { createStructOcrMcpServer, SERVER_NAME, SERVER_VERSION } from '../src/server.js';

const FAKE_JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
const FAKE_HEIC = Buffer.concat([
  Buffer.from([0x00, 0x00, 0x00, 0x18]),
  Buffer.from('ftypheic', 'ascii'),
  Buffer.alloc(12),
]);
const FAKE_PDF = Buffer.from('%PDF-1.7\n1 0 obj\n<<>>\nendobj\n%%EOF\n', 'ascii');

async function createConnectedTestPair(mockClient) {
  const server = createStructOcrMcpServer({ client: mockClient });
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return {
    client,
    close: async () => {
      await Promise.all([client.close(), server.close()]);
    },
  };
}

test('catalog covers all 22 document endpoints and exact 7 zero-retention endpoints', () => {
  assert.equal(DOCUMENT_CATALOG.length, 22);
  assert.equal(SCAN_DOCUMENT_TYPES.length, 19);
  assert.equal(Object.keys(SCAN_METHOD_MAP).length, 19);

  const zeroRetentionIds = DOCUMENT_CATALOG.filter((d) => d.zero_retention)
    .map((d) => d.id)
    .sort();
  assert.deepEqual(zeroRetentionIds, [
    'driver_license_pdf417',
    'driver_license_verify',
    'health_card',
    'image_to_excel',
    'pdf_extract',
    'proof_of_address',
    'visa',
  ]);

  assert.equal(PRICING_SUMMARY.free_credits_on_signup, 200);
  assert.equal(PRICING_SUMMARY.credits_expire, false);
  assert.equal(PRICING_SUMMARY.monthly_subscription_required, false);
});

test('resolveFileInput handles local files, data URLs, raw base64, and rejects bad paths', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'structocr-mcp-test-'));
  const filePath = path.join(tmpDir, 'sample.jpg');
  fs.writeFileSync(filePath, FAKE_JPEG);

  try {
    assert.equal(resolveFileInput(filePath), filePath);

    const fromDataUrl = resolveFileInput(`data:image/jpeg;base64,${FAKE_JPEG.toString('base64')}`);
    assert.ok(Buffer.isBuffer(fromDataUrl));
    assert.deepEqual(fromDataUrl, FAKE_JPEG);

    const fromRawB64 = resolveFileInput(FAKE_HEIC.toString('base64'));
    assert.ok(Buffer.isBuffer(fromRawB64));
    assert.deepEqual(fromRawB64, FAKE_HEIC);

    assert.throws(() => resolveFileInput(path.join(tmpDir, 'does-not-exist.jpg')), /not found/i);
    assert.throws(() => resolveFileInput(tmpDir), /not a regular file/i);
    assert.throws(() => resolveFileInput('   '), /non-empty/i);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('MCP server exposes all 6 tools', async () => {
  const pair = await createConnectedTestPair({});
  try {
    const { tools } = await pair.client.listTools();
    const names = tools.map((t) => t.name).sort();
    assert.deepEqual(names, [
      'extract_pdf',
      'get_account_balance',
      'image_to_excel',
      'list_supported_documents',
      'scan_document',
      'verify_driver_license',
    ]);
  } finally {
    await pair.close();
  }
});

test('list_supported_documents works without API key and supports filtering', async () => {
  const prevKey = process.env.STRUCTOCR_API_KEY;
  delete process.env.STRUCTOCR_API_KEY;

  const server = createStructOcrMcpServer();
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

  try {
    const allRes = await client.callTool({ name: 'list_supported_documents', arguments: {} });
    assert.ok(!allRes.isError);
    const allData = JSON.parse(allRes.content[0].text);
    assert.equal(allData.total_endpoints, 22);
    assert.equal(allData.pricing.free_credits_on_signup, 200);

    const zrRes = await client.callTool({
      name: 'list_supported_documents',
      arguments: { zero_retention_only: true },
    });
    const zrData = JSON.parse(zrRes.content[0].text);
    assert.equal(zrData.total_endpoints, 7);

    const balRes = await client.callTool({ name: 'get_account_balance', arguments: {} });
    assert.equal(balRes.isError, true);
    const balErr = JSON.parse(balRes.content[0].text);
    assert.match(balErr.error, /STRUCTOCR_API_KEY is not set/);
  } finally {
    await Promise.all([client.close(), server.close()]);
    if (prevKey !== undefined) process.env.STRUCTOCR_API_KEY = prevKey;
  }
});

test('verify_driver_license forwards front, back, minAge and propagates HTTP 422 details', async () => {
  const calls = [];
  const mockClient = {
    async verifyDriverLicense(front, back, opts) {
      calls.push({ front, back, opts });
      if (opts?.minAge === 99) {
        throw new StructOCR.StructOCRError('Back barcode unreadable', {
          status: 422,
          code: 'BARCODE_UNREADABLE',
          retryable: false,
          details: { failed_side: 'back', capture_issue: 'glare' },
        });
      }
      return {
        success: true,
        data: {
          verification: { overall_status: 'verified', dd_dcf_match: true, meets_min_age: true },
        },
      };
    },
  };

  const pair = await createConnectedTestPair(mockClient);
  try {
    const okRes = await pair.client.callTool({
      name: 'verify_driver_license',
      arguments: {
        front_file: `data:image/jpeg;base64,${FAKE_JPEG.toString('base64')}`,
        back_file: `data:image/heic;base64,${FAKE_HEIC.toString('base64')}`,
        min_age: 21,
      },
    });
    assert.ok(!okRes.isError);
    const parsed = JSON.parse(okRes.content[0].text);
    assert.equal(parsed.data.verification.overall_status, 'verified');
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].opts, { minAge: 21 });
    assert.ok(Buffer.isBuffer(calls[0].front));
    assert.ok(Buffer.isBuffer(calls[0].back));

    const errRes = await pair.client.callTool({
      name: 'verify_driver_license',
      arguments: {
        front_file: `data:image/jpeg;base64,${FAKE_JPEG.toString('base64')}`,
        back_file: `data:image/heic;base64,${FAKE_HEIC.toString('base64')}`,
        min_age: 99,
      },
    });
    assert.equal(errRes.isError, true);
    const errBody = JSON.parse(errRes.content[0].text);
    assert.equal(errBody.status, 422);
    assert.equal(errBody.code, 'BARCODE_UNREADABLE');
    assert.deepEqual(errBody.details, { failed_side: 'back', capture_issue: 'glare' });
  } finally {
    await pair.close();
  }
});

test('extract_pdf and image_to_excel pass options cleanly to SDK', async () => {
  const calls = [];
  const mockClient = {
    async extractPdf(file, opts) {
      calls.push({ method: 'extractPdf', file, opts });
      return { success: true, document: { tables: [{ headers: ['A'], rows: [['1']] }] } };
    },
    async imageToExcel(file, opts) {
      calls.push({ method: 'imageToExcel', file, opts });
      return { success: true, document: { tables: [{ headers: ['Item', 'Price'], rows: [['Widget', '10']] }] } };
    },
  };

  const pair = await createConnectedTestPair(mockClient);
  try {
    const pdfRes = await pair.client.callTool({
      name: 'extract_pdf',
      arguments: {
        file: `data:application/pdf;base64,${FAKE_PDF.toString('base64')}`,
        mode: 'tables',
        pages: '1-5',
        stitch_tables: true,
        schema: { invoice_number: 'string' },
      },
    });
    assert.ok(!pdfRes.isError);
    assert.equal(calls[0].method, 'extractPdf');
    assert.deepEqual(calls[0].opts, {
      mode: 'tables',
      pages: '1-5',
      stitchTables: true,
      schema: { invoice_number: 'string' },
    });

    const imgRes = await pair.client.callTool({
      name: 'image_to_excel',
      arguments: {
        file: `data:image/jpeg;base64,${FAKE_JPEG.toString('base64')}`,
      },
    });
    assert.ok(!imgRes.isError);
    assert.equal(calls[1].method, 'imageToExcel');
    assert.deepEqual(calls[1].opts, {});
  } finally {
    await pair.close();
  }
});

test('scan_document dispatches all 19 document types and receipt options accurately', async () => {
  const dispatched = [];
  const mockClient = {};
  for (const methodName of Object.values(SCAN_METHOD_MAP)) {
    mockClient[methodName] = async (file, opts) => {
      dispatched.push({ methodName, isBuffer: Buffer.isBuffer(file), opts });
      return { success: true, method: methodName };
    };
  }
  mockClient.getAccountBalance = async () => ({ success: true, credits: 200 });

  const pair = await createConnectedTestPair(mockClient);
  try {
    for (const docType of SCAN_DOCUMENT_TYPES) {
      const args = {
        document_type: docType,
        file: `data:image/jpeg;base64,${FAKE_JPEG.toString('base64')}`,
      };
      if (docType === 'receipt') {
        args.accuracy = 'enhanced';
        args.response_version = 'v2';
      }
      const res = await pair.client.callTool({ name: 'scan_document', arguments: args });
      assert.ok(!res.isError, `Expected success for ${docType}`);
      const body = JSON.parse(res.content[0].text);
      assert.equal(body.method, SCAN_METHOD_MAP[docType]);
    }

    assert.equal(dispatched.length, 19);
    const receiptCall = dispatched.find((c) => c.methodName === 'scanReceipt');
    assert.deepEqual(receiptCall.opts, { accuracy: 'enhanced', responseVersion: 'v2' });

    const balRes = await pair.client.callTool({ name: 'get_account_balance', arguments: {} });
    assert.ok(!balRes.isError);
    assert.equal(JSON.parse(balRes.content[0].text).credits, 200);
  } finally {
    await pair.close();
  }
});

test('CLI supports --version and --help flags', () => {
  const binPath = fileURLToPath(new URL('../bin/structocr-mcp.js', import.meta.url));
  const versionOut = execFileSync(process.execPath, [binPath, '--version'], { encoding: 'utf8' });
  assert.equal(versionOut.trim(), `${SERVER_NAME} ${SERVER_VERSION}`);

  const helpOut = execFileSync(process.execPath, [binPath, '--help'], { encoding: 'utf8' });
  assert.match(helpOut, /STRUCTOCR_API_KEY/);
  assert.match(helpOut, /npx -y structocr-mcp/);
});

test('stdio binary completes full MCP handshake and tool call', async () => {
  const binPath = fileURLToPath(new URL('../bin/structocr-mcp.js', import.meta.url));
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [binPath],
  });
  const client = new Client({ name: 'stdio-test-client', version: '1.0.0' });

  try {
    await client.connect(transport);
    const { tools } = await client.listTools();
    assert.equal(tools.length, 6);

    const res = await client.callTool({
      name: 'list_supported_documents',
      arguments: { category: 'finance' },
    });
    assert.ok(!res.isError);
    const parsed = JSON.parse(res.content[0].text);
    assert.equal(parsed.total_endpoints, 2);
    assert.deepEqual(
      parsed.documents.map((d) => d.id),
      ['invoice', 'receipt'],
    );
  } finally {
    await client.close();
  }
});

test('server.json matches package.json version, mcpName, and MCP Registry schema limits', () => {
  const pkgPath = fileURLToPath(new URL('../package.json', import.meta.url));
  const serverPath = fileURLToPath(new URL('../server.json', import.meta.url));
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  const serverManifest = JSON.parse(fs.readFileSync(serverPath, 'utf8'));

  assert.equal(serverManifest.name, pkg.mcpName);
  assert.equal(serverManifest.version, pkg.version);
  assert.equal(serverManifest.packages[0].identifier, pkg.name);
  assert.equal(serverManifest.packages[0].version, pkg.version);
  assert.ok(serverManifest.description.length >= 1 && serverManifest.description.length <= 100);
  assert.equal(serverManifest.packages[0].transport.type, 'stdio');
});
