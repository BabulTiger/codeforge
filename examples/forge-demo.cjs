#!/usr/bin/env node
'use strict';
/**
 * forge-demo — end-to-end walk through the codeforge engine using the same registry the MCP server exposes.
 *   1. cf_plan       spec → task graph (saved to .forge/state.json)
 *   2. cf_blueprint  generate + write a complete Express REST project
 *   3. cf_write      add a custom module through the crash-safe writer
 *   4. cf_verify     syntax gates + generated tests → hash-chained proof
 *   5. cf_state      final workspace snapshot
 * Output lands in examples/out/forge-demo (gitignored).
 */
const fs = require('fs');
const path = require('path');
const REG = require('../src/registry.cjs');

const BASE = path.resolve(__dirname, 'out', 'forge-demo');
const line = (s) => console.log(s);
const rule = () => line('─'.repeat(72));

async function main() {
  // start from a clean directory; if Windows still holds a handle on the old one, fall back to a fresh name
  let ROOT = BASE;
  try { fs.rmSync(BASE, { recursive: true, force: true }); }
  catch { ROOT = `${BASE}-${Date.now()}`; }
  fs.mkdirSync(ROOT, { recursive: true });
  line(`codeforge forge-demo → ${ROOT}`);
  rule();

  // 1. spec → plan
  const specText = [
    'name: forge-demo-api',
    'stack: express rest api',
    '## Features',
    '- manage tasks for small teams',
    '- validate payloads without external dependencies',
    '## Entities',
    '- entity: Task: title:string, done:boolean, due:date',
  ].join('\n');
  const plan = await REG.callTool('cf_plan', { root: ROOT, text: specText });
  line(`1. cf_plan        ${plan.stats.tasks} tasks · ${plan.stats.files} files · ~${plan.stats.estimateLines} lines · stack=${plan.project.stack}`);
  line(`   recommended    blueprint=${plan.recommendedBlueprint} · phases=${plan.phases.length}`);
  line(`   write estimate  ${plan.writeEstimate.estimatedChunks} chunks @ ${plan.writeEstimate.maxChunkLines} lines · ${plan.projection.wallHuman} at ${plan.projection.workers} workers`);

  // 2. full project from a blueprint
  const bp = await REG.callTool('cf_blueprint', {
    blueprint: 'node-express-rest',
    spec: { name: 'forge-demo-api', entities: [{ name: 'Task', fields: [{ name: 'title', type: 'string', required: true }, { name: 'done', type: 'boolean', required: false }] }] },
    write: true, root: ROOT, noOverwrite: true,
  });
  line(`2. cf_blueprint   ${bp.blueprint} → ${bp.count} files · ${bp.lines} lines · ${bp.chunks} chunks · ${bp.ms} ms · placeholders=${bp.stats.files ? 0 : '?'}`);

  // 3. custom module through the chunked-capable writer
  const custom = [
    '// src/lib/format.js — small formatting helpers added by the demo',
    'export function formatTask(task) {',
    '  const box = task.done ? "[x]" : "[ ]";',
    '  const due = task.due ? ` (due ${String(task.due).slice(0, 10)})` : "";',
    '  return `${box} ${task.title}${due}`;',
    '}',
    '',
    'export function summarize(tasks) {',
    '  const done = tasks.filter((t) => t.done).length;',
    '  return { total: tasks.length, done, open: tasks.length - done };',
    '}',
    '',
  ].join('\n');
  const wrote = await REG.callTool('cf_write', { root: ROOT, path: 'src/lib/format.js', content: custom, taskId: 'file:src-lib-format-js' });
  line(`3. cf_write       ${wrote.path} · ${wrote.lines} lines · mode=${wrote.mode} · hash=${wrote.hash.slice(0, 12)}…`);

  // 4. verification gates → proof
  const verified = await REG.callTool('cf_verify', { root: ROOT, task: 'forge-demo', commands: ['node --test', 'node --check src/lib/format.js'] });
  line(`4. cf_verify      ${verified.verdict} — ${verified.summary} · ${verified.ms} ms`);
  for (const c of verified.checks) line(`   ${c.ok ? 'PASS' : 'FAIL'} ${c.name}`);
  line(`   proof          ${verified.id} · hash=${String(verified.hash).slice(0, 16)}… · prev=${String(verified.prevHash).slice(0, 16)}…`);

  // 5. state snapshot
  const state = await REG.callTool('cf_state', { root: ROOT });
  line(`5. cf_state       files=${state.files} · tasks=${state.tasks.byStatus.done || 0}/${state.tasks.total} done · chunks=${state.stats.chunksWritten} · lines=${state.stats.linesWritten}`);
  rule();
  const proofs = await REG.callTool('cf_proofs', { root: ROOT, limit: 5 });
  line(`proofs recorded: ${proofs.proofs.length} · latest verdict: ${proofs.proofs[proofs.proofs.length - 1].verdict}`);
  line(`inspect the generated project: ${ROOT}`);
  line(`run its tests yourself:  cd "${ROOT}" && node --test`);
  process.exitCode = verified.verdict === 'PASS' ? 0 : 1;
}

main().catch((e) => { console.error('forge-demo failed:', e && e.stack ? e.stack : e); process.exit(1); });
