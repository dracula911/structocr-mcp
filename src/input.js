import fs from 'node:fs';
import path from 'node:path';

const DATA_URL_RE = /^data:[^;,\s]+;base64,([A-Za-z0-9+/=\s]+)$/;
const BASE64_ONLY_RE = /^[A-Za-z0-9+/=\s]+$/;

function looksLikeSupportedBinary(buf) {
  if (!buf || buf.length < 4) return false;
  // JPEG
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return true;
  // PNG
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return true;
  // PDF
  if (buf[0] === 0x25 && buf[1] === 0x50 && buf[2] === 0x44 && buf[3] === 0x46) return true;
  // WebP (RIFF....WEBP)
  if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return true;
  }
  // ISO-BMFF (HEIC/HEIF ftyp)
  if (buf.length >= 12 && buf.subarray(4, 8).toString('ascii') === 'ftyp') {
    return true;
  }
  return false;
}

/**
 * Resolves an MCP tool file parameter into either a validated local file path
 * or an in-memory Buffer (for data URLs or raw base64 payloads).
 */
export function resolveFileInput(rawInput, label = 'file') {
  if (typeof rawInput !== 'string' || rawInput.trim().length === 0) {
    throw new Error(`${label} must be a non-empty local file path, base64 string, or data URL.`);
  }

  const trimmed = rawInput.trim();

  // 1. data:<mime>;base64,<payload>
  const dataUrlMatch = trimmed.match(DATA_URL_RE);
  if (dataUrlMatch) {
    const cleanB64 = dataUrlMatch[1].replace(/\s+/g, '');
    const buffer = Buffer.from(cleanB64, 'base64');
    if (buffer.length === 0) {
      throw new Error(`${label} data URL decoded to an empty buffer.`);
    }
    return buffer;
  }

  // 2. Existing local file path
  const resolvedPath = path.resolve(trimmed);
  if (fs.existsSync(resolvedPath)) {
    const stat = fs.statSync(resolvedPath);
    if (!stat.isFile()) {
      throw new Error(`${label} path is not a regular file: ${trimmed}`);
    }
    return resolvedPath;
  }

  // 3. Raw base64 payload (only treat as base64 if it has no path separators and decodes to known image/PDF magic bytes)
  if (!trimmed.includes(path.sep) && !trimmed.includes('/') && trimmed.length >= 16 && BASE64_ONLY_RE.test(trimmed)) {
    const cleanB64 = trimmed.replace(/\s+/g, '');
    if (cleanB64.length % 4 === 0) {
      const buffer = Buffer.from(cleanB64, 'base64');
      if (looksLikeSupportedBinary(buffer)) {
        return buffer;
      }
    }
  }

  throw new Error(
    `${label} not found: "${trimmed}". Provide an existing local file path or a base64 data URL (e.g. data:image/jpeg;base64,...).`,
  );
}
