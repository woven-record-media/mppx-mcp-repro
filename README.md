# mppx `--mcp` mode bug reproductions

Minimal reproducers for two bugs in [`mppx@0.6.3`](https://github.com/wevm/mppx)'s `--mcp` stdio server mode. Both bugs make `--mcp` unusable today for programmatic/unattended MCP clients (e.g. Claude Code, Cursor) — every MCP client that registers `npx mppx --mcp` sees the subprocess die immediately (Bug 1), and if that's worked around, tool calls return `null` and corrupt the JSON-RPC transport (Bug 2).

## Setup

```bash
git clone <this-repo>
cd mppx-mcp-repro
npm install
```

This pins `mppx@0.6.3`.

## Bug 1 — `mppx --mcp` exits before handling any request

`dist/bin.js` wraps `cli.serve()` in `.then(() => process.exit(0))`. Under `--mcp`, `cli.serve()` resolves on the next microtask (because `StdioServerTransport.start()` only registers stdin listeners — it doesn't keep the promise pending), so the process exits before the first JSON-RPC request can be read from stdin.

Run:

```bash
npm run bug1
```

Expected output (bug confirmed):

```
[bug1] mppx --mcp exited with code 0 after receiving initialize
[bug1] stdout bytes: 0
[bug1] stderr bytes: 0
[bug1] BUG CONFIRMED: no JSON-RPC response before exit.
```

What the reproducer does:

1. Spawns `node_modules/.bin/mppx --mcp` as a subprocess with stdin/stdout pipes.
2. Writes a standard MCP `initialize` JSON-RPC request to stdin.
3. Does **not** close stdin (a real MCP client keeps the pipe open).
4. Waits for a response. The subprocess exits with code 0 and zero bytes on stdout before any response is emitted.

### Fix

```diff
-cli.serve().then(() => process.exit(0));
+await cli.serve();
```

Node's stdin listeners installed by `StdioServerTransport` keep the event loop alive until stdin closes, so no explicit `process.exit` is needed. CLI (non-MCP) invocations still exit promptly because their code paths don't register long-lived listeners.

## Bug 2 — MCP tool calls return `null` and leak output onto stdout, corrupting JSON-RPC

Working around Bug 1 (by importing `dist/cli/cli.js` directly and calling `cli.serve(['--mcp'])` without the `process.exit(0)` wrapper), the MCP server connects and `tools/list` works. But every `tools/call` has two problems:

1. The tool result is `{"content":[{"type":"text","text":"null"}]}` — the data is missing.
2. Extra non-JSON-RPC lines appear on stdout (the tool's "real" output), corrupting the stdio transport so the MCP client drops the connection.

Run:

```bash
npm run bug2
```

Expected output (bug confirmed):

```
[bug2] tool call result:
{
  "result": { "content": [ { "type": "text", "text": "null" } ] },
  "jsonrpc": "2.0",
  "id": 3
}
[bug2] non-JSON-RPC lines observed on stdout (these are the leak):
  >> <one or more lines of human-formatted account_list output>

[bug2] BUG CONFIRMED: tool result is "null" AND stdout was polluted with N non-JSON-RPC line(s).
```

(The exact leaked content depends on what's in the local mppx keychain — either account rows, or "No accounts found." on a clean machine. Either way, the tool result is `null` and there is stray stdout.)

### Root cause

`incur/dist/Mcp.js` builds tool responses from `result.data`:

```js
// incur/dist/Mcp.js (line ~87)
const data = result.data ?? null;
return {
  content: [{ type: 'text', text: JSON.stringify(data) }],
  ...(data !== null && tool.outputSchema ? { structuredContent: data } : {}),
};
```

But mppx's CLI command handlers in `dist/cli/cli.js` never populate `result.data` — they use `console.log(...)` instead. Affected handlers (non-exhaustive, `mppx@0.6.3`):

| Line  | Code                                                          | Command              |
|-------|---------------------------------------------------------------|----------------------|
| 178   | `console.log(... challenge response body ...)`                | `sign` (remote mode) |
| 399   | `console.log(body);`                                          | fetch gateway        |
| 500   | `console.log('Account "..." saved to keychain.');`            | `account create`     |
| 530   | `console.log('Default account set to ...');`                  | `account default`    |
| 592   | `console.log('Account ... deleted');`                         | `account delete`     |
| 661   | `console.log('No accounts found.');`                          | `account list`       |
| 674   | `console.log(... address ... balance ...);`                   | `account list`       |
| 704   | `console.log(key);`                                           | `account export`     |
| 732   | `console.log(... address ...);`                               | `account view`       |
| 874   | `console.log(JSON.stringify({ authorization: credential }));` | `sign --format json` |
| 877   | `console.log(credential);`                                    | `sign`               |
| 918   | `console.log('Created ...');`                                 | `init`               |
| 979   | `console.log(json);`                                          | `discover generate`  |
| 1059  | `console.log('[...] issue ...');`                             | `discover validate`  |

Because `console.log` writes to the same fd as the JSON-RPC transport, every tool call that hits any of these paths corrupts the stdio stream.

### Fix

Two parts:

1. **Return data through the runtime, not `console.log`.** Each handler should populate the structured result via whatever incur exposes (`return c.ok({...})` / `c.success({...})` — whichever the incur API uses). Example for `sign`:

   ```diff
   -    if (c.format === 'json') {
   -        console.log(JSON.stringify({ authorization: credential }));
   -    } else {
   -        console.log(credential);
   -    }
   +    return c.ok({ authorization: credential });
   ```

2. **Render for humans only when not in agent/MCP mode.** For CLI invocations, keep the current human-friendly stdout, but gate it on something like `c.agent !== true`. Alternatively, let incur's default text renderer format `result.data` for CLI mode so handlers stay runtime-agnostic:

   ```diff
   +    if (c.agent) {
   +        return c.ok({ authorization: credential });
   +    }
   +    if (c.format === 'json') {
   +        console.log(JSON.stringify({ authorization: credential }));
   +    } else {
   +        console.log(credential);
   +    }
   ```

Tool definitions should also declare `outputSchema` so the MCP runtime emits `structuredContent` alongside the text content.

## Environment

- `mppx@0.6.3`
- `incur` as shipped in mppx's transitive deps
- Reproduced on Node v22.11.0, Linux
