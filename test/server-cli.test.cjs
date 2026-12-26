'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { spawn, spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const SERVER = path.join(ROOT, 'src', 'server.cjs');
const BIN = path.join(ROOT, 'bin', 'codeforge.cjs');

function tmp(t, prefix = 'cf-sc-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Spawn the MCP server on stdio, send messages, collect responses by id. */
function startServer() {
  const child = spawn(process.execPath, [SERVER], { stdio: ['pipe', 'pipe', 'pipe'] });
  let buf = '';
  const waiters = new Map();
  const notifications = [];
  let stderr = '';
  child.stderr.on('data', (d) => { stderr += d.toString(); });
  child.stdout.on('data', (d) => {
    buf += d.toString();
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      let msg; try { msg = JSON.parse(line); } catch { notifications.push({ raw: line }); continue; }
      if (msg.id !== undefined && waiters.has(msg.id)) { waiters.get(msg.id)(msg); waiters.delete(msg.id); }
      else notifications.push(msg);
    }
  });
  const send = (obj) => child.stdin.write((typeof obj === 'string' ? obj : JSON.stringify(obj)) + '\n');
  const request = (id, method, params) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timeout waiting for ${method} (stderr: ${stderr.slice(-300)})`)), 20000);
    waiters.set(id, (msg) => { clearTimeout(timer); resolve(msg); });
    send({ jsonrpc: '2.0', id, method, params });
  });
  return { child, send, request, notifications, stderr: () => stderr };
}

test('mcp server: full JSON-RPC session over stdio (initialize → tools/list → tools/call → close)', async (t) => {
  const dir = tmp(t);
  const srv = startServer();
  t.after(() => { try { srv.child.kill(); } catch { /* already gone */ } });
  const exited = new Promise((resolve) => srv.child.on('close', (code) => resolve(code)));

  const init = await srv.request(1, 'initialize', { protocolVersion: '2025-06-18', clientInfo: { name: 'codeforge-test', version: '1.0.0' } });
  assert.equal(init.result.serverInfo.name, 'codeforge');
  assert.equal(init.result.protocolVersion, '2025-06-18');
  assert.equal(init.result.capabilities.tools.listChanged, false);
  assert.match(init.result.instructions, /cf_plan/);

  srv.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  assert.deepEqual((await srv.request(2, 'ping')).result, {});

  const tools = await srv.request(3, 'tools/list');
  const names = tools.result.tools.map((x) => x.name);
  assert.equal(names.length, 32);
  assert.ok(names.every((n) => n.startsWith('cf_')));
  for (const want of ['cf_plan', 'cf_write', 'cf_write_begin', 'cf_write_chunk', 'cf_blueprint', 'cf_verify', 'cf_schedule', 'cf_resume', 'cf_split', 'cf_syntax', 'cf_proofs', 'cf_metrics']) assert.ok(names.includes(want), `missing tool ${want}`);
  for (const tool of tools.result.tools) assert.equal(tool.inputSchema.type, 'object');

  const info = await srv.request(4, 'tools/call', { name: 'cf_info', arguments: {} });
  const infoData = JSON.parse(info.result.content[0].text);
  assert.equal(infoData.name, 'codeforge');
  assert.equal(infoData.version, '0.3.1');
  assert.equal(infoData.tools, names.length);
  assert.equal(infoData.blueprints.length, 13);
  assert.equal(info.result.isError, false);

  const plan = await srv.request(5, 'tools/call', { name: 'cf_plan', arguments: { root: dir, text: 'name: mcp-demo\nstack: express rest api\n- entity: Task: title:string, done:boolean' } });
  const planData = JSON.parse(plan.result.content[0].text);
  assert.equal(planData.project.name, 'mcp-demo');
  assert.equal(planData.project.stack, 'express-api');
  assert.ok(planData.tasks.length >= 8);
  assert.equal(planData.recommendedBlueprint, 'node-express-rest');
  assert.ok(fs.existsSync(path.join(dir, '.forge', 'state.json')));

  const wrote = await srv.request(6, 'tools/call', { name: 'cf_write', arguments: { root: dir, path: 'src/hello.js', content: 'export const hi = () => "hi";\n' } });
  const wroteData = JSON.parse(wrote.result.content[0].text);
  assert.equal(wroteData.ok, true);
  assert.equal(fs.readFileSync(path.join(dir, 'src', 'hello.js'), 'utf8'), 'export const hi = () => "hi";\n');

  const bp = await srv.request(7, 'tools/call', { name: 'cf_blueprint', arguments: { blueprint: 'cli-tool', spec: { name: 'selftool' } } });
  const bpData = JSON.parse(bp.result.content[0].text);
  assert.equal(bpData.blueprint, 'cli-tool');
  assert.equal(bpData.stats.files, 11);
  assert.deepEqual(bpData.placeholders, []);

  const bad = await srv.request(8, 'tools/call', { name: 'cf_nope', arguments: {} });
  assert.equal(bad.result.isError, true);
  assert.match(bad.result.content[0].text, /unknown tool: cf_nope/);

  const badMethod = await srv.request(9, 'nope/method');
  assert.equal(badMethod.error.code, -32601);

  // parse error on malformed JSON line
  srv.send('{not json');
  await new Promise((r) => setTimeout(r, 300));
  assert.ok(srv.notifications.some((n) => n.error && n.error.code === -32700), 'expected -32700 parse error');
  assert.equal(srv.notifications.some((n) => n.error && n.error.code === -32600), false);

  srv.child.stdin.end();
  const code = await exited;
  assert.equal(code, 0);
});

test('mcp server: chunked write session works through the protocol', async (t) => {
  const dir = tmp(t);
  const srv = startServer();
  t.after(() => { try { srv.child.kill(); } catch { /* already gone */ } });
  const exited = new Promise((resolve) => srv.child.on('close', (code) => resolve(code)));
  await srv.request(1, 'initialize', { protocolVersion: '2025-03-26' });
  const call = async (id, name, args) => JSON.parse((await srv.request(id, 'tools/call', { name, arguments: args })).result.content[0].text);
  const begin = await call(2, 'cf_write_begin', { root: dir, path: 'src/big.js', expectedLines: 2, maxChunkLines: 20 });
  assert.equal(begin.ok, true);
  const c1 = await call(3, 'cf_write_chunk', { root: dir, session: begin.sessionId, content: 'export const one = 1;\n' });
  assert.equal(c1.ok, true);
  assert.equal(c1.done, false);
  const info = await call(4, 'cf_write_resume', { root: dir, session: begin.sessionId });
  assert.equal(info.nextIndex, 1);
  assert.equal(info.linesSoFar, 1);
  const c2 = await call(5, 'cf_write_chunk', { root: dir, session: begin.sessionId, content: 'export const two = 2;\n', last: true });
  assert.equal(c2.ok, true);
  assert.equal(c2.done, true);
  assert.equal(c2.chunks, 2);
  assert.equal(fs.readFileSync(path.join(dir, 'src', 'big.js'), 'utf8'), 'export const one = 1;\nexport const two = 2;\n');
  const state = await call(6, 'cf_state', { root: dir });
  assert.equal(state.pendingWrites, 0);
  assert.equal(state.files, 1);
  srv.child.stdin.end();
  assert.equal(await exited, 0);
});

/* ================================================================== CLI */
function cli(args, opts = {}) {
  return spawnSync(process.execPath, [BIN, ...args], { encoding: 'utf8', timeout: 60000, env: { ...process.env, ...(opts.env || {}) } });
}

test('cli: tools, call, blueprints, blueprints --write and plan', (t) => {
  const dir = tmp(t);
  const tools = cli(['tools']);
  assert.equal(tools.status, 0, tools.stderr);
  assert.match(tools.stdout, /cf_plan/);
  assert.match(tools.stdout, /32 tools/);

  const call = cli(['call', 'cf_info']);
  assert.equal(call.status, 0, call.stderr);
  assert.equal(JSON.parse(call.stdout).name, 'codeforge');

  const list = cli(['blueprints']);
  assert.equal(list.status, 0, list.stderr);
  assert.equal(list.stdout.trim().split('\n').length, 13);

  const gen = cli(['blueprint', 'cli-tool', '--name', 'mytool']);
  assert.equal(gen.status, 0, gen.stderr);
  assert.match(gen.stdout, /blueprint cli-tool \(Node\.js CLI tool\) · 11 files/);
  assert.match(gen.stdout, /bin\/mytool\.js/);

  const genJson = cli(['blueprint', 'static-html', '--json']);
  assert.equal(genJson.status, 0, genJson.stderr);
  const parsed = JSON.parse(genJson.stdout);
  assert.equal(parsed.blueprint, 'static-html');
  assert.equal(parsed.stats.files, 7);

  const write = cli(['blueprint', 'cli-tool', '--name', 'mytool', '--write', dir]);
  assert.equal(write.status, 0, write.stderr);
  assert.ok(fs.existsSync(path.join(dir, 'bin', 'mytool.js')));
  assert.ok(fs.existsSync(path.join(dir, 'package.json')));

  const plan = cli(['plan', '--text', 'name: cli-demo\nstack: cli tool\n- entity: Note: body:text', '--json']);
  assert.equal(plan.status, 0, plan.stderr);
  const planObj = JSON.parse(plan.stdout);
  assert.equal(planObj.project.stack, 'cli-tool');
  assert.equal(planObj.tasks[0].id, 'plan');
  assert.ok(planObj.tasks.some((x) => x.id === 'entity-note-model'));

  const planText = cli(['plan', '--text', 'name: cli-demo\nstack: cli tool']);
  assert.equal(planText.status, 0, planText.stderr);
  assert.match(planText.stdout, /project cli-demo · stack cli-tool/);
  assert.match(planText.stdout, /recommended blueprint: cli-tool/);
});

test('cli: write, split, verify, state, resume, metrics, schedule, doctor, selftest on a workspace', (t) => {
  const dir = tmp(t);
  const src = path.join(dir, 'src');
  fs.mkdirSync(src, { recursive: true });
  const big = [];
  for (let i = 0; i < 30; i++) big.push(`export function fn${i}() {\n  return ${i};\n}`);
  const bigFile = path.join(dir, 'big.js');
  fs.writeFileSync(bigFile, big.join('\n') + '\n');

  const split = cli(['split', bigFile, '--max', '20']);
  assert.equal(split.status, 0, split.stderr);
  assert.match(split.stdout, /javascript · 90 lines → \d+ chunks \(≤20\) · verified=true/);

  const written = cli(['write', 'src/hello.js', '--content', 'export const hi = 1;', '--root', dir]);
  assert.equal(written.status, 0, written.stderr);
  assert.match(written.stdout, /wrote src\/hello\.js · 1 lines/);
  assert.equal(fs.readFileSync(path.join(dir, 'src', 'hello.js'), 'utf8'), 'export const hi = 1;');

  const verify = cli(['verify', 'node -e "process.exit(0)"', 'node --check src/hello.js', '--root', dir]);
  assert.equal(verify.status, 0, verify.stdout + verify.stderr);
  assert.match(verify.stdout, /PASS/);

  const verifyFail = cli(['verify', 'node -e "process.exit(2)"', '--root', dir]);
  assert.equal(verifyFail.status, 1);
  assert.match(verifyFail.stdout, /FAIL/);

  const state = cli(['state']);
  assert.equal(state.status, 0, state.stderr);
  const stateText = cli(['state', '--root', dir]);
  assert.equal(stateText.status, 0, stateText.stderr);
  const stateJson = JSON.parse(stateText.stdout);
  assert.equal(stateJson.files, 1);
  assert.equal(stateJson.project.name, path.basename(dir));

  const metrics = cli(['metrics', '--lines', '100000', '--concurrency', '8']);
  assert.equal(metrics.status, 0, metrics.stderr);
  assert.match(metrics.stdout, /200 chunks · 8 workers · 25 waves · wall 22m 55s · 72\.7 lines\/s · speedup 8x/);

  const metricsWs = cli(['metrics', '--root', dir]);
  assert.equal(metricsWs.status, 0, metricsWs.stderr);
  assert.match(metricsWs.stdout, /files 1/);

  const planRun = cli(['call', 'cf_plan', JSON.stringify({ root: dir, text: 'name: cli-demo\nstack: cli tool\n- entity: Note: body:text\n- entity: Tag: label:string' })]);
  assert.equal(planRun.status, 0, planRun.stderr);
  const schedule = cli(['schedule', '--root', dir, '--concurrency', '4', '--seconds', '30']);
  assert.equal(schedule.status, 0, schedule.stderr);
  assert.match(schedule.stdout, /waves \d+ · concurrency 4/);

  const resume = cli(['resume', '--root', dir]);
  assert.equal(resume.status, 0, resume.stderr);
  assert.ok(JSON.parse(resume.stdout).snapshot);

  const doctor = cli(['doctor', '--root', dir]);
  assert.equal(doctor.status, 0, doctor.stdout);
  assert.match(doctor.stdout, /PASS root writable/);

  const selftest = cli(['selftest']);
  assert.equal(selftest.status, 0, selftest.stdout + selftest.stderr);
  assert.match(selftest.stdout, /RESULT: PASS 11\/11/);

  const help = cli(['--help']);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /codeforge v0\.3\.1/);
  const version = cli(['--version']);
  assert.equal(version.stdout.trim(), '0.3.1');
});

test('cli: ai providers lists providers and reports the auto-detected one (no network)', () => {
  const r = cli(['ai', 'providers']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /detected: /);
  assert.match(r.stdout, /nvidia/);
  assert.match(r.stdout, /openai/);
  const bad = cli(['ai', 'nope']);
  assert.notEqual(bad.status, 0);
});

test('cli: parallel write, depgraph, codemetrics and semver commands', (t) => {
  const dir = tmp(t);
  const manifest = path.join(dir, 'manifest.json');
  fs.writeFileSync(manifest, JSON.stringify({
    'src/a.js': "import { b } from './b.js';\nexport function a() { return b + 1; }\n",
    'src/b.js': 'export const b = 1;\n',
    'src/c.js': 'export function c(x) {\n  if (x) {\n    return 1;\n  }\n  return 2;\n}\n',
  }));
  const par = cli(['parallel', manifest, '--concurrency', '2', '--max', '500', '--root', dir]);
  assert.equal(par.status, 0, par.stderr + par.stdout);
  assert.match(par.stdout, /parallel write: 3\/3 files · \d+ lines · \d+ chunks · 2 workers/);
  assert.ok(fs.existsSync(path.join(dir, 'src', 'a.js')));

  const dg = cli(['depgraph', '--root', dir, '--json']);
  assert.equal(dg.status, 0, dg.stderr);
  const g = JSON.parse(dg.stdout);
  assert.equal(g.stats.files, 3);
  assert.equal(g.stats.edges, 1);
  const dgText = cli(['depgraph', '--root', dir]);
  assert.match(dgText.stdout, /depgraph: 3 files · 1 edges/);

  const cm = cli(['codemetrics', '--root', dir, '--json']);
  assert.equal(cm.status, 0, cm.stderr);
  const m = JSON.parse(cm.stdout);
  assert.equal(m.totals.files, 3);
  assert.equal(m.totals.functions, 2);
  assert.equal(m.totals.lines, 9);
  const cmText = cli(['codemetrics', '--root', dir]);
  assert.match(cmText.stdout, /codemetrics: 3 files · 9 lines/);

  assert.equal(cli(['semver', 'bump', '1.2.3', 'minor']).stdout.trim(), '1.3.0');
  assert.equal(cli(['semver', 'compare', '1.2.3', '1.10.0']).stdout.trim(), '-1');
  assert.equal(cli(['semver', 'satisfies', '1.4.2', '^1.2.0']).stdout.trim(), 'true');
  assert.equal(cli(['semver', 'satisfies', '2.0.0', '^1.2.0']).status, 1);
  assert.equal(JSON.parse(cli(['semver', 'parse', '1.2.3']).stdout).parsed.minor, 2);
});
