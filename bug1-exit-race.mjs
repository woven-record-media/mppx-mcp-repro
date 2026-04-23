// Bug 1 reproducer: `mppx --mcp` exits before handling any MCP request.
//
// Root cause: dist/bin.js calls `cli.serve().then(() => process.exit(0))`.
// Under --mcp, cli.serve() resolves on the next microtask (StdioServerTransport.start()
// registers stdin listeners synchronously), so the process exits before reading stdin.
//
// Expected: a JSON-RPC response to `initialize` on stdout.
// Actual:   the subprocess exits with code 0, producing no output.

import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const mppxBin = resolve(__dirname, 'node_modules/.bin/mppx');

const INIT = JSON.stringify({
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: {
    protocolVersion: '2025-03-26',
    capabilities: {},
    clientInfo: { name: 'repro', version: '0' },
  },
}) + '\n';

const child = spawn(mppxBin, ['--mcp'], { stdio: ['pipe', 'pipe', 'pipe'] });

let stdout = '';
let stderr = '';
child.stdout.on('data', (c) => { stdout += c.toString('utf8'); });
child.stderr.on('data', (c) => { stderr += c.toString('utf8'); });

child.stdin.write(INIT);
// Deliberately do NOT close stdin yet — a real MCP client keeps the pipe open.

child.on('close', (code) => {
  console.error(`[bug1] mppx --mcp exited with code ${code} after receiving initialize`);
  console.error(`[bug1] stdout bytes: ${stdout.length}`);
  console.error(`[bug1] stderr bytes: ${stderr.length}`);
  if (stdout.trim()) {
    console.error('[bug1] stdout content (unexpected — the bug is fixed?):');
    console.error(stdout);
  } else {
    console.error('[bug1] BUG CONFIRMED: no JSON-RPC response before exit.');
  }
  if (stderr.trim()) {
    console.error('[bug1] stderr:');
    console.error(stderr);
  }
  process.exit(stdout.trim() ? 1 : 0);
});

// Safety timeout so the script never hangs if the bug is fixed and the subprocess
// stays up waiting for more input.
setTimeout(() => {
  console.error('[bug1] Timeout: subprocess still alive after 3s. Closing stdin.');
  child.stdin.end();
}, 3000).unref();
