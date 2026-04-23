// Bug 2 reproducer: mppx --mcp tool calls return null AND leak raw output
// onto stdout, corrupting the JSON-RPC transport.
//
// We work around Bug 1 by importing cli.js directly and calling cli.serve()
// without the process.exit(0) wrapper, so the server actually stays up long
// enough to process requests. Then we observe:
//   - `tools/call name="account_list"` result is {"content":[{"type":"text","text":"null"}]}
//   - An extra non-JSON-RPC line appears on stdout: `No accounts found.`
//
// Root cause: mppx's CLI command handlers in dist/cli/cli.js use `console.log(...)`
// for their output instead of populating `result.data` via the incur runtime
// context. incur/dist/Mcp.js reads `result.data ?? null`, so every MCP tool
// response becomes null, while the stray console.log bytes corrupt the stdio
// transport and cause the client to disconnect.
//
// This reproducer spawns a child Node that loads cli/cli.js directly (Bug 1
// workaround) and acts as our "minimal MCP client" from the parent.

import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const __dirname = dirname(fileURLToPath(import.meta.url));

// Bug 1 workaround: import cli.js directly and call cli.serve() without the
// process.exit(0) that dist/bin.js wraps it in.
const WORKAROUND = `
import cli from '${resolve(__dirname, 'node_modules/mppx/dist/cli/cli.js').replace(/\\\\/g, '/')}';
await cli.serve(['--mcp']);
`;

const child = spawn(process.execPath, ['--input-type=module', '-e', WORKAROUND], {
  stdio: ['pipe', 'pipe', 'pipe'],
});

let stdoutBuf = '';
let stderrBuf = '';
const lines = [];
child.stdout.on('data', (c) => {
  stdoutBuf += c.toString('utf8');
  let idx;
  while ((idx = stdoutBuf.indexOf('\n')) !== -1) {
    lines.push(stdoutBuf.slice(0, idx));
    stdoutBuf = stdoutBuf.slice(idx + 1);
  }
});
child.stderr.on('data', (c) => { stderrBuf += c.toString('utf8'); });

function send(msg) {
  child.stdin.write(JSON.stringify(msg) + '\n');
}

async function waitForId(id, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      try {
        const parsed = JSON.parse(line);
        if (parsed.id === id) {
          lines.splice(i, 1);
          return parsed;
        }
      } catch {
        // Non-JSON-RPC line on stdout — this is Bug 2 in action.
      }
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`Timeout waiting for response id=${id}`);
}

try {
  send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'repro', version: '0' } } });
  await waitForId(1);
  send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  const toolsRes = await waitForId(2);
  const hasAccountList = (toolsRes.result?.tools || []).some((t) => t.name === 'account_list');
  if (!hasAccountList) {
    console.error('[bug2] tools/list did not include account_list; tools were:', (toolsRes.result?.tools || []).map((t) => t.name));
    process.exit(2);
  }

  send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'account_list', arguments: {} } });
  const callRes = await waitForId(3);

  console.error('[bug2] tool call result:');
  console.error(JSON.stringify(callRes, null, 2));

  // Give the subprocess a tick to flush any stray stdout that was racing with
  // the JSON-RPC response.
  await new Promise((r) => setTimeout(r, 200));
  const leaked = lines.filter((l) => {
    if (!l.trim()) return false;
    try { JSON.parse(l); return false; } catch { return true; }
  });

  console.error('[bug2] non-JSON-RPC lines observed on stdout (these are the leak):');
  for (const l of leaked) console.error('  >> ' + l);

  const resultText = callRes.result?.content?.[0]?.text;
  const isNull = resultText === 'null';
  if (isNull && leaked.length > 0) {
    console.error('\n[bug2] BUG CONFIRMED: tool result is "null" AND stdout was polluted with', leaked.length, 'non-JSON-RPC line(s).');
  } else if (isNull) {
    console.error('\n[bug2] PARTIAL: tool result is "null" (no data returned) but no stdout leak this run.');
  } else if (leaked.length > 0) {
    console.error('\n[bug2] PARTIAL: stdout leak observed but tool result is not null. Result text:', resultText);
  } else {
    console.error('\n[bug2] No bug observed — is this fixed?');
  }
} finally {
  child.stdin.end();
  child.kill();
}
