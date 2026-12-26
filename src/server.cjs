'use strict';
/**
 * codeforge/server.cjs — zero-dependency MCP server over stdio (JSON-RPC 2.0, newline-delimited).
 *
 *   node src/server.cjs             → MCP stdio server
 *   node src/server.cjs --selftest  → in-process protocol smoke test
 */
const readline = require('readline');
const registry = require('./registry.cjs');

const PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const SERVER_INFO = { name: 'codeforge', version: registry.VERSION, title: 'codeforge — hyper-parallel code generation engine' };
const INSTRUCTIONS = `codeforge breaks the 100-300 line agent write limit.
Flow: cf_plan (spec → task graph) → cf_schedule (waves + time estimate) → cf_blueprint (complete stack projects) → cf_write / cf_write_begin+cf_write_chunk (≤500-line chunked, resumable, hash-verified writes) → cf_verify (syntax + commands → proof) → cf_state / cf_resume (resume anything).
All tools accept a root directory; state lives in <root>/.forge/state.json.`;

function log(...args) { try { process.stderr.write('[codeforge] ' + args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ') + '\n'); } catch { /* ignore */ } }
function rpcResult(id, result) { return { jsonrpc: '2.0', id, result }; }
function rpcError(id, code, message, data) { return { jsonrpc: '2.0', id, error: data === undefined ? { code, message } : { code, message, data } }; }

async function handleMessage(msg) {
  if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') return rpcError(msg && msg.id !== undefined ? msg.id : null, -32600, 'Invalid Request: expected JSON-RPC 2.0 object with method');
  const { id, method, params } = msg;
  const isNotification = id === undefined || id === null;
  try {
    switch (method) {
      case 'initialize': {
        const requested = params && params.protocolVersion;
        const protocolVersion = PROTOCOL_VERSIONS.includes(requested) ? requested : PROTOCOL_VERSIONS[0];
        log('initialize', { client: params && params.clientInfo && params.clientInfo.name, protocolVersion });
        return isNotification ? null : rpcResult(id, { protocolVersion, capabilities: { tools: { listChanged: false }, resources: { listChanged: false }, prompts: { listChanged: false }, logging: {} }, serverInfo: SERVER_INFO, instructions: INSTRUCTIONS });
      }
      case 'notifications/initialized':
      case 'initialized': return null;
      case 'ping': return isNotification ? null : rpcResult(id, {});
      case 'tools/list': { const tools = registry.listTools(); log('tools/list', tools.length); return isNotification ? null : rpcResult(id, { tools }); }
      case 'tools/call': {
        if (!params || typeof params.name !== 'string') return isNotification ? null : rpcError(id, -32602, 'Invalid params: tools/call requires "name"');
        const args = params.arguments && typeof params.arguments === 'object' ? params.arguments : {};
        try {
          const out = await registry.callTool(params.name, args);
          const text = typeof out === 'string' ? out : JSON.stringify(out, null, 2);
          log('tools/call', params.name, 'ok', text.length + ' chars');
          return isNotification ? null : rpcResult(id, { content: [{ type: 'text', text }], structuredContent: out && typeof out === 'object' && !Array.isArray(out) ? out : { value: out }, isError: false });
        } catch (err) {
          log('tools/call', params.name, 'error', err.message);
          return isNotification ? null : rpcResult(id, { content: [{ type: 'text', text: `Error in ${params.name}: ${err.message}` }], isError: true });
        }
      }
      case 'resources/list': return isNotification ? null : rpcResult(id, { resources: [] });
      case 'resources/templates/list': return isNotification ? null : rpcResult(id, { resourceTemplates: [] });
      case 'prompts/list': return isNotification ? null : rpcResult(id, { prompts: [] });
      case 'logging/setLevel': return isNotification ? null : rpcResult(id, {});
      case 'shutdown': return isNotification ? null : rpcResult(id, {});
      case 'exit': return null;
      default: return isNotification ? null : rpcError(id, -32601, `Method not found: ${method}`);
    }
  } catch (err) {
    log('internal error', err && err.stack ? err.stack : String(err));
    return isNotification ? null : rpcError(id, -32603, `Internal error: ${err && err.message ? err.message : String(err)}`);
  }
}

function start() {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity, terminal: false });
  const send = (obj) => { if (obj) process.stdout.write(JSON.stringify(obj) + '\n'); };
  let chain = Promise.resolve();
  rl.on('line', (line) => {
    const trimmed = line.trim(); if (!trimmed) return;
    chain = chain.then(async () => {
      let msg; try { msg = JSON.parse(trimmed); } catch { send(rpcError(null, -32700, 'Parse error: invalid JSON')); return; }
      if (Array.isArray(msg)) { for (const m of msg) send(await handleMessage(m)); } else send(await handleMessage(msg));
    }).catch((err) => { log('pipeline error', String(err)); });
  });
  rl.on('close', () => { log('stdin closed, shutting down'); process.exit(0); });
  process.on('uncaughtException', (err) => log('uncaughtException', err && err.stack ? err.stack : String(err)));
  process.on('unhandledRejection', (err) => log('unhandledRejection', String(err)));
  log(`v${registry.VERSION} ready · ${registry.TOOLS.length} tools · stdio`);
}

async function selftest() {
  const os = require('os'); const path = require('path'); const fs = require('fs');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'codeforge-selftest-'));
  const calls = [
    ['initialize', { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', clientInfo: { name: 'selftest', version: '1' } } }],
    ['notify', { jsonrpc: '2.0', method: 'notifications/initialized' }],
    ['tools/list', { jsonrpc: '2.0', id: 2, method: 'tools/list' }],
    ['cf_info', { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'cf_info', arguments: {} } }],
    ['cf_plan', { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'cf_plan', arguments: { root: tmp, text: 'name: demo-api\nstack: express rest api\n- entity: Task: title:string, done:boolean' } } }],
    ['cf_write', { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'cf_write', arguments: { root: tmp, path: 'src/hello.js', content: 'export const hi = () => "hi";\n' } } }],
    ['cf_blueprint', { jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'cf_blueprint', arguments: { blueprint: 'cli-tool', spec: { name: 'selftool' } } } }],
    ['unknown-tool', { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'cf_nope', arguments: {} } }],
    ['bad-method', { jsonrpc: '2.0', id: 8, method: 'nope/method' }],
    ['ping', { jsonrpc: '2.0', id: 9, method: 'ping' }],
  ];
  const results = [];
  for (const [name, msg] of calls) results.push([name, await handleMessage(msg)]);
  const get = (n) => results.find((r) => r[1] && r[1].id === n)[1];
  const checks = [];
  checks.push(['initialize serverInfo codeforge', get(1).result.serverInfo.name === 'codeforge']);
  checks.push(['protocolVersion negotiated', get(1).result.protocolVersion === '2025-06-18']);
  checks.push(['notification returns null', results.find((r) => r[0] === 'notify')[1] === null]);
  checks.push(['tools/list >= 15 tools', get(2).result.tools.length >= 15]);
  checks.push(['every tool has schema', get(2).result.tools.every((t) => t.name.startsWith('cf_') && t.inputSchema.type === 'object')]);
  const plan = JSON.parse(get(4).result.content[0].text);
  checks.push(['cf_plan builds tasks', plan.tasks.length >= 5 && plan.project.stack === 'express-api']);
  const wrote = JSON.parse(get(5).result.content[0].text);
  checks.push(['cf_write writes file', wrote.ok === true && fs.existsSync(path.join(tmp, 'src/hello.js'))]);
  const bp = JSON.parse(get(6).result.content[0].text);
  checks.push(['cf_blueprint generates project', bp.stats.files >= 8 && bp.stats.lines >= 180]);
  checks.push(['unknown tool returns isError', get(7).result.isError === true]);
  checks.push(['unknown method -32601', get(8).error.code === -32601]);
  checks.push(['ping returns {}', JSON.stringify(get(9).result) === '{}']);
  for (const [name, ok] of checks) log(ok ? 'PASS' : 'FAIL', name);
  fs.rmSync(tmp, { recursive: true, force: true });
  log(`selftest: ${checks.filter((c) => c[1]).length}/${checks.length} passed`);
  return { ok: checks.every((c) => c[1]), passed: checks.filter((c) => c[1]).length, total: checks.length, checks };
}

if (require.main === module) {
  if (process.argv.includes('--selftest')) {
    selftest().then((r) => { for (const [name, ok] of r.checks) process.stdout.write(`${ok ? 'PASS' : 'FAIL'} ${name}\n`); process.stdout.write(`RESULT: ${r.ok ? 'PASS' : 'FAIL'} ${r.passed}/${r.total}\n`); process.exit(r.ok ? 0 : 1); });
  } else start();
}

module.exports = { handleMessage, start, selftest, SERVER_INFO, PROTOCOL_VERSIONS };
