#!/usr/bin/env node
/**
 * job-agent MCP server (stdio transport, newline-delimited JSON-RPC 2.0).
 *
 * Zero dependencies. Claude Code starts it per session; it opens the same
 * SQLite database as the HTTP server, so it never needs that server running.
 * stdout carries protocol messages only — all logging goes to stderr.
 */
import { createInterface } from 'node:readline';
import { readFileSync } from 'node:fs';
import { TOOLS } from './tools.js';
import { DB_PATH } from '../lib/db.js';

const PKG = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const SUPPORTED = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const INSTRUCTIONS =
  "The candidate's job-search pipeline (jobs, people, outreach). Phase 1 tools are read-only. " +
  'Never target anyone at the excluded or no-contact companies listed in pipeline_status (jobs at no-contact companies are fine), and never send ' +
  'outreach without the user approving it.';

const log = (...a) => console.error('[job-agent mcp]', ...a);
const send = (msg) => process.stdout.write(`${JSON.stringify(msg)}\n`);
const byName = new Map(TOOLS.map((t) => [t.name, t]));

class RpcError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

async function handle(method, params = {}) {
  switch (method) {
    case 'initialize': {
      const asked = params.protocolVersion;
      return {
        protocolVersion: SUPPORTED.includes(asked) ? asked : SUPPORTED[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'job-agent', title: 'Job Agent', version: PKG.version },
        instructions: INSTRUCTIONS,
      };
    }
    case 'ping':
      return {};
    case 'tools/list':
      return {
        tools: TOOLS.map(({ name, title, description, inputSchema, annotations }) =>
          ({ name, title, description, inputSchema, annotations })),
      };
    case 'tools/call': {
      const tool = byName.get(params.name);
      if (!tool) throw new RpcError(-32602, `Unknown tool: ${params.name}`);
      try {
        const result = await tool.handler(params.arguments ?? {});
        return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
      } catch (e) {
        // A tool failure is a result the model should see, not a protocol error.
        return { content: [{ type: 'text', text: `Error: ${e.message}` }], isError: true };
      }
    }
    default:
      throw new RpcError(-32601, `Method not found: ${method}`);
  }
}

async function onMessage(msg) {
  if (!msg || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
    if (msg && msg.id !== undefined && msg.method === undefined) return null; // a response to us; ignore
    return { jsonrpc: '2.0', id: msg?.id ?? null, error: { code: -32600, message: 'Invalid request' } };
  }
  const isNotification = msg.id === undefined;
  try {
    const result = await handle(msg.method, msg.params);
    return isNotification ? null : { jsonrpc: '2.0', id: msg.id, result };
  } catch (e) {
    if (isNotification) return null; // notifications (initialized, cancelled, …) get no reply
    const code = e instanceof RpcError ? e.code : -32603;
    if (!(e instanceof RpcError)) log('internal error:', e);
    return { jsonrpc: '2.0', id: msg.id, error: { code, message: e.message } };
  }
}

const inFlight = new Set();
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const p = onLine(line).catch((e) => log('unhandled:', e)).finally(() => inFlight.delete(p));
  inFlight.add(p);
});
// When the client hangs up: finish calls still running, flush stdout (pipe
// writes are asynchronous on macOS), then exit.
rl.on('close', () => Promise.allSettled([...inFlight])
  .then(() => process.stdout.write('', () => process.exit(0))));

async function onLine(line) {
  if (!line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
    return;
  }
  if (Array.isArray(msg)) {
    const out = (await Promise.all(msg.map(onMessage))).filter(Boolean);
    if (out.length) send(out);
  } else {
    const out = await onMessage(msg);
    if (out) send(out);
  }
}

log(`ready (v${PKG.version}, db ${DB_PATH})`);
