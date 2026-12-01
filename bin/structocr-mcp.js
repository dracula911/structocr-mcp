#!/usr/bin/env node
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createStructOcrMcpServer, SERVER_NAME, SERVER_VERSION } from '../src/server.js';

const args = process.argv.slice(2);

if (args.includes('--version') || args.includes('-v')) {
  process.stdout.write(`${SERVER_NAME} ${SERVER_VERSION}\n`);
  process.exit(0);
}

if (args.includes('--help') || args.includes('-h')) {
  process.stdout.write(
    [
      `${SERVER_NAME} v${SERVER_VERSION} — Official MCP server for the StructOCR API`,
      '',
      'Usage:',
      '  STRUCTOCR_API_KEY=your_key npx -y structocr-mcp',
      '',
      'Environment variables:',
      '  STRUCTOCR_API_KEY      Required for live OCR/verification tools (200 free credits: https://structocr.com/register)',
      '  STRUCTOCR_BASE_URL     Optional API base URL (default: https://api.structocr.com/v1)',
      '  STRUCTOCR_TIMEOUT_MS   Optional HTTP timeout in ms (default: 60000)',
      '',
      'Options:',
      '  -v, --version          Print version and exit',
      '  -h, --help             Print this help message and exit',
      '',
      'Docs: https://structocr.com/developers',
      '',
    ].join('\n'),
  );
  process.exit(0);
}

const server = createStructOcrMcpServer();
const transport = new StdioServerTransport();

await server.connect(transport);
