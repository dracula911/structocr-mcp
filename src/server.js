import { createRequire } from 'node:module';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import StructOCR from 'structocr';
import { z } from 'zod';
import {
  DOCUMENT_CATALOG,
  PRICING_SUMMARY,
  SCAN_DOCUMENT_TYPES,
  SCAN_METHOD_MAP,
} from './catalog.js';
import { resolveFileInput } from './input.js';

const require = createRequire(import.meta.url);
const pkg = require('../package.json');

export const SERVER_NAME = 'structocr-mcp';
export const SERVER_VERSION = pkg.version;

function formatJsonResult(payload, isError = false) {
  return {
    ...(isError ? { isError: true } : {}),
    content: [
      {
        type: 'text',
        text: JSON.stringify(payload, null, 2),
      },
    ],
  };
}

function formatError(err) {
  const payload = {
    error: err instanceof Error ? err.message : String(err),
  };

  if (err && typeof err === 'object') {
    if (typeof err.status === 'number') payload.status = err.status;
    if (typeof err.code === 'string') payload.code = err.code;
    if (typeof err.retryable === 'boolean') payload.retryable = err.retryable;
    if (err.details !== undefined) payload.details = err.details;
  }

  return formatJsonResult(payload, true);
}

function buildDefaultClient() {
  const apiKey = process.env.STRUCTOCR_API_KEY?.trim();
  if (!apiKey) {
    throw new Error(
      'STRUCTOCR_API_KEY is not set. Create a free account (200 permanent free credits, no credit card required) at https://structocr.com/register?utm_source=npm&utm_medium=readme&utm_campaign=mcp and set STRUCTOCR_API_KEY in your MCP server env.',
    );
  }

  const baseUrl = process.env.STRUCTOCR_BASE_URL?.trim() || 'https://api.structocr.com/v1';
  const rawTimeout = process.env.STRUCTOCR_TIMEOUT_MS?.trim();
  const timeout = rawTimeout ? Number(rawTimeout) : 60000;

  if (!Number.isFinite(timeout) || timeout <= 0) {
    throw new Error(`Invalid STRUCTOCR_TIMEOUT_MS: "${rawTimeout}". Expected a positive number of milliseconds.`);
  }

  return new StructOCR(apiKey, baseUrl, timeout);
}

export function createStructOcrMcpServer(options = {}) {
  const server = new McpServer({
    name: SERVER_NAME,
    version: SERVER_VERSION,
  });

  let cachedClient = options.client || null;
  const getClient = () => {
    if (cachedClient) return cachedClient;
    cachedClient = options.createClient ? options.createClient() : buildDefaultClient();
    return cachedClient;
  };

  server.registerTool(
    'verify_driver_license',
    {
      title: 'Verify US/Canada Driver License (Front OCR + Back PDF417)',
      description:
        'Single-call US & Canadian driver license verification (POST /v1/driver-license-verify, 4 credits, strict Zero Data Retention). Runs back AAMVA PDF417 barcode decode first, then front OCR cross-check, Document Discriminator (DD vs. DCF), expiry, and optional minimum age check. Unreadable back barcodes return HTTP 422 with failed_side/capture_issue and automatically refund all 4 credits. Card-level consistency check only (does not query DMV registries). Supports JPG, PNG, WebP, and HEIC up to 4.5 MB each.',
      inputSchema: {
        front_file: z
          .string()
          .min(1)
          .describe('Local file path, base64 string, or data URL of the front of the driver license (JPG/PNG/WebP/HEIC, max 4.5 MB).'),
        back_file: z
          .string()
          .min(1)
          .describe('Local file path, base64 string, or data URL of the back of the driver license showing the PDF417 barcode (JPG/PNG/WebP/HEIC, max 4.5 MB).'),
        min_age: z
          .number()
          .int()
          .min(1)
          .max(120)
          .optional()
          .describe('Optional minimum age threshold to verify (1-120, e.g. 18 or 21).'),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ front_file, back_file, min_age }) => {
      try {
        const front = resolveFileInput(front_file, 'front_file');
        const back = resolveFileInput(back_file, 'back_file');
        const client = getClient();
        const opts = min_age !== undefined ? { minAge: min_age } : undefined;
        const result = await client.verifyDriverLicense(front, back, opts);
        return formatJsonResult(result);
      } catch (err) {
        return formatError(err);
      }
    },
  );

  server.registerTool(
    'extract_pdf',
    {
      title: 'Extract Tables, Key-Values & Custom JSON from PDF',
      description:
        'Zero-retention general-purpose PDF and scanned document extraction (POST /v1/pdf-extract, 2 credits per succeeded page, failed pages automatically refunded). Supports PDF, JPG, PNG, and WebP up to 10 MB / 20 pages with multi-page table stitching and optional custom JSON schema.',
      inputSchema: {
        file: z
          .string()
          .min(1)
          .describe('Local file path, base64 string, or data URL of the PDF or document image (PDF/JPG/PNG/WebP, max 10 MB).'),
        mode: z
          .enum(['auto', 'tables', 'json'])
          .optional()
          .describe('Extraction mode: "auto" (tables + key-values, default), "tables" (spreadsheet tables), or "json" (key-value/schema extraction).'),
        pages: z
          .string()
          .min(1)
          .optional()
          .describe('Optional 1-based page range, e.g. "1-5" or "1,3,5-8".'),
        schema: z
          .record(z.any())
          .optional()
          .describe('Optional custom JSON schema object to guide structured extraction.'),
        stitch_tables: z
          .boolean()
          .optional()
          .describe('Whether to stitch tables that continue across consecutive pages.'),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ file, mode, pages, schema, stitch_tables }) => {
      try {
        const resolved = resolveFileInput(file, 'file');
        const client = getClient();
        const opts = {};
        if (mode !== undefined) opts.mode = mode;
        if (pages !== undefined) opts.pages = pages;
        if (schema !== undefined) opts.schema = schema;
        if (stitch_tables !== undefined) opts.stitchTables = stitch_tables;
        const result = await client.extractPdf(resolved, opts);
        return formatJsonResult(result);
      } catch (err) {
        return formatError(err);
      }
    },
  );

  server.registerTool(
    'image_to_excel',
    {
      title: 'Extract Structured Tables from Image or Scan (Image to Excel)',
      description:
        'Zero-retention table extraction optimized for photos, screenshots, and scanned sheets (POST /v1/image-to-excel, 2 credits per succeeded image/page, failed pages automatically refunded). Returns deterministic headers[] and rows[][] arrays ready for Excel or CSV.',
      inputSchema: {
        file: z
          .string()
          .min(1)
          .describe('Local file path, base64 string, or data URL of the table image or PDF (JPG/PNG/WebP/PDF, max 10 MB).'),
        mode: z
          .enum(['tables', 'auto', 'json'])
          .optional()
          .describe('Extraction mode: "tables" (default), "auto", or "json".'),
        pages: z
          .string()
          .min(1)
          .optional()
          .describe('Optional 1-based page range when submitting a multi-page PDF.'),
        schema: z
          .record(z.any())
          .optional()
          .describe('Optional custom JSON schema object.'),
        stitch_tables: z
          .boolean()
          .optional()
          .describe('Whether to stitch multi-page tables.'),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ file, mode, pages, schema, stitch_tables }) => {
      try {
        const resolved = resolveFileInput(file, 'file');
        const client = getClient();
        const opts = {};
        if (mode !== undefined) opts.mode = mode;
        if (pages !== undefined) opts.pages = pages;
        if (schema !== undefined) opts.schema = schema;
        if (stitch_tables !== undefined) opts.stitchTables = stitch_tables;
        const result = await client.imageToExcel(resolved, opts);
        return formatJsonResult(result);
      } catch (err) {
        return formatError(err);
      }
    },
  );

  server.registerTool(
    'scan_document',
    {
      title: 'Scan Single Document to Structured JSON',
      description:
        'Extract schema-validated JSON from any of 19 specialized StructOCR single-document endpoints (1-3 credits depending on document type; supports JPG, PNG, WebP, HEIC, and PDF up to 4.5 MB — driver_license_pdf417 accepts JPG, PNG, WebP, HEIC). Zero Data Retention applies automatically on driver_license_pdf417, health_card, proof_of_address, and visa.',
      inputSchema: {
        document_type: z
          .enum(SCAN_DOCUMENT_TYPES)
          .describe(
            'Target document type: driver_license_pdf417 (2cr, zero-retention), driver_license (2cr), passport (2cr), national_id (2cr), health_card (2cr, zero-retention), proof_of_address (2cr, zero-retention), visa (2cr, zero-retention), vin (1cr), vin_pro (2cr), license_plate (1cr), vehicle_registration (2cr), auto_insurance (2cr), invoice (3cr, up to 5 PDF pages), receipt (1cr standard / 2cr enhanced), container (1cr), bill_of_lading (3cr), weighbridge_ticket (2cr), atm_cassette (1cr), hin (1cr).',
          ),
        file: z
          .string()
          .min(1)
          .describe('Local file path, base64 string, or data URL of the document (max 4.5 MB).'),
        accuracy: z
          .enum(['standard', 'enhanced'])
          .optional()
          .describe('Receipt OCR only: "standard" (1 credit, default) or "enhanced" (2 credits).'),
        response_version: z
          .string()
          .min(1)
          .optional()
          .describe('Receipt OCR only: optional response schema version.'),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ document_type, file, accuracy, response_version }) => {
      try {
        const resolved = resolveFileInput(file, 'file');
        const client = getClient();
        const methodName = SCAN_METHOD_MAP[document_type];

        if (!methodName || typeof client[methodName] !== 'function') {
          throw new Error(`Unsupported document_type: ${document_type}`);
        }

        let result;
        if (document_type === 'receipt' && (accuracy !== undefined || response_version !== undefined)) {
          const receiptOpts = {};
          if (accuracy !== undefined) receiptOpts.accuracy = accuracy;
          if (response_version !== undefined) receiptOpts.responseVersion = response_version;
          result = await client.scanReceipt(resolved, receiptOpts);
        } else {
          result = await client[methodName](resolved);
        }

        return formatJsonResult(result);
      } catch (err) {
        return formatError(err);
      }
    },
  );

  server.registerTool(
    'get_account_balance',
    {
      title: 'Check StructOCR Account Credit Balance',
      description:
        'Retrieve your remaining StructOCR non-expiring credit balance, lifetime usage, and current-month API request metrics (GET /v1/account/balance, 0 credits).',
      inputSchema: {},
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async () => {
      try {
        const client = getClient();
        const result = await client.getAccountBalance();
        return formatJsonResult(result);
      } catch (err) {
        return formatError(err);
      }
    },
  );

  server.registerTool(
    'list_supported_documents',
    {
      title: 'List Supported StructOCR Documents & Credit Pricing',
      description:
        'List all 22 supported StructOCR document & verification endpoints with credit costs, zero-retention flags, accepted file formats, and documentation URLs (local lookup, 0 credits, no API key required).',
      inputSchema: {
        category: z
          .enum(['identity_kyc', 'general_documents', 'vehicles_insurance', 'finance', 'logistics'])
          .optional()
          .describe('Optional category filter.'),
        zero_retention_only: z
          .boolean()
          .optional()
          .describe('If true, return only endpoints with strict Zero Data Retention.'),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ category, zero_retention_only }) => {
      let documents = DOCUMENT_CATALOG;
      if (category) {
        documents = documents.filter((d) => d.category === category);
      }
      if (zero_retention_only) {
        documents = documents.filter((d) => d.zero_retention === true);
      }
      return formatJsonResult({
        pricing: PRICING_SUMMARY,
        total_endpoints: documents.length,
        documents,
      });
    },
  );

  return server;
}
