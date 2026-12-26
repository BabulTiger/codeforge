#!/usr/bin/env node
'use strict';
/**
 * codeforge CLI — same engine as the MCP server.
 *   codeforge serve | selftest | tools | call <tool> [json]
 *   codeforge plan --text "..." | --file spec.md [--stack id] [--json]
 *   codeforge tasks [--status done] | next
 *   codeforge blueprint <id> [--name x] [--write dir]
 *   codeforge split <file> [--max 500] [--json]
 *   codeforge write <file> --content "..." | --from <src>
 *   codeforge verify [cmd...] | state | resume | metrics [--lines 50000] | schedule [--concurrency 8]
 */
const fs = require('fs');
const path = require('path');
const REG = require('../src/registry.cjs');
const PL = require('../src/planner.cjs');
const SP = require('../src/splitter.cjs');
const MT = require('../src/metrics.cjs');
const BP = require('../src/blueprints/index.cjs');
const AIGEN = require('../src/aigen.cjs');
const MB = require('../src/megabuild.cjs');
const LLM = require('../src/llm.cjs');
const SERVER = require('../src/server.cjs');

const HELP = `codeforge v${REG.VERSION} — hyper-parallel code generation engine

Usage:
  codeforge serve                                   Start MCP server on stdio
  codeforge selftest                                Protocol smoke test
  codeforge tools                                   List tools
  codeforge call <tool> ['{json}']                  Call any tool
  codeforge doctor                                  Environment check
  codeforge plan (--text "…" | --file spec.md) [--stack id] [--name name] [--json]
  codeforge tasks [--status s]  |  codeforge next   Tasks from .forge state
  codeforge blueprints                              List blueprints
  codeforge blueprint <id> [--name name] [--entities "Task: title:string, done:boolean"] [--write dir] [--json]
  codeforge split <file> [--max 500] [--json]       Show safe chunk boundaries
  codeforge write <file> [--from src] [--content "…"] [--max 500]
  codeforge parallel <files.json> [--concurrency 8] [--max 500]  Write many files in parallel (map path→content)
  codeforge depgraph [--json]                       Module dependency graph (cycles, orphans, topo order)
  codeforge codemetrics [--json] [--top N]          LOC / functions / complexity / TODOs per file + totals
  codeforge semver parse|compare|bump|satisfies <version> [other]
  codeforge ai providers                            Show AI providers + the auto-detected one
  codeforge ai probe [--max-workers 16] [--force]   Speed probe: tok/s, scaling, recommended workers
  codeforge ai generate <manifest.json> [--workers N] [--root dir]   Parallel AI file generation (auto-tune)
  codeforge ai build <manifest.json> [--workers N] [--root dir]      Full project build: waves, verify, self-fix
  codeforge verify [cmd...]                         Syntax + commands → proof record
  codeforge state | resume | metrics [--lines N] | schedule [--concurrency N]
`;

function parse(argv) {
  const pos = []; const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq > 0) { flags[a.slice(2, eq)] = a.slice(eq + 1); continue; }
      const k = a.slice(2); const nx = argv[i + 1];
      if (nx === undefined || nx.startsWith('--')) flags[k] = true; else { flags[k] = nx; i++; }
    } else pos.push(a);
  }
  return { pos, flags };
}

function parseEntities(s) {
  if (!s) return [];
  return String(s).split(';').map((part) => PL.parseEntityLine(part.trim())).filter((e) => e.name);
}

async function main() {
  const argv = process.argv.slice(2);
  if (!argv.length || argv.includes('--help') || argv.includes('-h')) { process.stdout.write(HELP); return 0; }
  if (argv.includes('--version') || argv.includes('-v')) { console.log(REG.VERSION); return 0; }
  const [cmd, ...rest] = argv;
  const { pos, flags } = parse(rest);
  const root = path.resolve(flags.root || process.cwd());
  const print = (obj) => console.log(typeof obj === 'string' ? obj : JSON.stringify(obj, null, 2));
  switch (cmd) {
    case 'serve': SERVER.start(); return 0;
    case 'selftest': { const r = await SERVER.selftest(); for (const [n, ok] of r.checks) console.log(`${ok ? 'PASS' : 'FAIL'} ${n}`); console.log(`RESULT: ${r.ok ? 'PASS' : 'FAIL'} ${r.passed}/${r.total}`); return r.ok ? 0 : 1; }
    case 'tools': { for (const t of REG.listTools()) console.log(`${t.name.padEnd(18)} ${t.description.slice(0, 100)}${t.description.length > 100 ? '…' : ''}`); console.log(`\n${REG.TOOLS.length} tools`); return 0; }
    case 'call': { if (!pos[0]) throw new Error('usage: codeforge call <tool> [json]'); const args = pos[1] ? JSON.parse(pos[1]) : {}; print(await REG.callTool(pos[0], args)); return 0; }
    case 'doctor': { const r = await REG.callTool('cf_doctor', { root }); for (const c of r.checks) console.log(`${c.ok ? 'PASS' : 'FAIL'} ${c.name} — ${c.detail}`); return r.ok ? 0 : 1; }
    case 'plan': {
      const text = flags.text || (flags.file ? fs.readFileSync(path.resolve(String(flags.file)), 'utf8') : '');
      if (!text) throw new Error('give --text or --file');
      const plan = PL.buildPlan(text, { stack: flags.stack ? PL.STACKS.find((s) => s.id === flags.stack) || { id: flags.stack, kind: 'custom', language: 'javascript' } : undefined, name: flags.name });
      if (flags.json) { print(plan); return 0; }
      console.log(`project ${plan.project.name} · stack ${plan.project.stack} · ${plan.stats.tasks} tasks · ~${plan.stats.estimateLines} lines · ${plan.stats.phases} phases`);
      for (const t of plan.tasks) console.log(`  [${String(t.phase)}] ${t.id.padEnd(28)} ~${String(t.estimateLines).padStart(4)}  ${t.path || ''}`);
      console.log(`recommended blueprint: ${BP.pickBlueprint(plan.project.stack, text)}`);
      return 0;
    }
    case 'tasks': { const r = await REG.callTool('cf_tasks', { root, status: typeof flags.status === 'string' ? flags.status : undefined }); const s = r.summary; console.log(`tasks ${s.byStatus.done || 0}/${s.total} done · pending ${s.byStatus.pending || 0} · failed ${s.byStatus.failed || 0}`); for (const t of r.tasks) console.log(`  ${t.status.padEnd(8)} ${t.id.padEnd(28)} ${t.path || ''}`); return 0; }
    case 'next': { const r = await REG.callTool('cf_task_next', { root }); for (const t of r.ready) console.log(`${t.id.padEnd(28)} ~${String(t.estimateLines).padStart(4)}  ${t.path || ''}`); if (!r.ready.length) console.log('no ready tasks'); return 0; }
    case 'blueprints': for (const b of BP.listBlueprints()) console.log(`${b.id.padEnd(20)} ${b.name.padEnd(32)} ${b.language.padEnd(10)} ${b.description.slice(0, 70)}`); return 0;
    case 'blueprint': {
      if (!pos[0]) throw new Error('usage: codeforge blueprint <id> [--name x] [--write dir]');
      const spec = { name: flags.name || pos[0], description: typeof flags.description === 'string' ? flags.description : undefined, entities: parseEntities(flags.entities) };
      if (flags.write) { const r = await REG.callTool('cf_blueprint', { blueprint: pos[0], spec, write: true, root: path.resolve(String(flags.write)) }); console.log(`blueprint ${r.blueprint} → ${r.root}\nfiles ${r.count} · lines ${r.lines} · chunks ${r.chunks} · ${r.ms} ms`); for (const f of r.files) console.log(`  + ${f.path} (${f.lines} lines${f.chunked ? ', ' + f.chunks + ' chunks' : ''})`); return r.ok ? 0 : 1; }
      const g = BP.generateBlueprint(pos[0], spec);
      if (flags.json) { print(g); return 0; }
      console.log(`blueprint ${g.blueprint} (${g.name}) · ${g.stats.files} files · ${g.stats.lines} lines · ${g.stats.bytes} bytes · ${g.ms} ms`);
      for (const f of g.files) console.log(`  ${String(f.lines).padStart(5)}  ${f.path}`);
      if (g.placeholders.length) { console.log('PLACEHOLDERS:', g.placeholders); return 1; }
      console.log('commands:', g.commands.join(' | ') || '—');
      return 0;
    }
    case 'split': { const file = pos[0]; if (!file) throw new Error('usage: codeforge split <file> [--max 500] [--json]'); const content = fs.readFileSync(path.resolve(file), 'utf8'); const split = SP.splitIntoChunks(content, { file, maxLines: Number(flags.max) || 500 }); if (flags.json) { print(split); return 0; } console.log(`${split.language} · ${split.totalLines} lines → ${split.chunkCount} chunks (≤${split.maxLines}) · verified=${split.verified}`); for (const c of split.chunks) console.log(`  #${c.index} lines ${c.startLine}-${c.endLine} (${c.lines}) ${c.reason}`); return split.verified ? 0 : 1; }
    case 'write': { const file = pos[0]; if (!file) throw new Error('usage: codeforge write <file> [--from src] [--content "…"]'); const content = flags.from ? fs.readFileSync(path.resolve(String(flags.from)), 'utf8') : String(flags.content || ''); const r = await REG.callTool('cf_write', { root, path: file, content, maxLines: Number(flags.max) || 500 }); console.log(r.ok ? `wrote ${r.path} · ${r.lines} lines${r.chunked ? ' · ' + r.chunks + ' chunks' : ''}` : `FAILED: ${r.error}`); return r.ok ? 0 : 1; }
    case 'parallel': {
      const manifest = pos[0]; if (!manifest) throw new Error('usage: codeforge parallel <files.json> [--concurrency 8] [--max 500] [--root dir]');
      const files = JSON.parse(fs.readFileSync(path.resolve(manifest), 'utf8'));
      const r = await REG.callTool('cf_write_parallel', { root, files, concurrency: Number(flags.concurrency) || 8, maxChunkLines: Number(flags.max) || 500 });
      console.log(`parallel write: ${r.count}/${r.total} files · ${r.lines} lines · ${r.chunks} chunks · ${r.workers} workers · ${r.ms} ms · ${r.linesPerSec} lines/s${r.failed.length ? ' · FAILED: ' + r.failed.map((f) => f.path).join(', ') : ''}`);
      return r.ok ? 0 : 1;
    }
    case 'depgraph': {
      const g = await REG.callTool('cf_depgraph', { root });
      if (flags.json) { print(g); return 0; }
      console.log(`depgraph: ${g.stats.files} files · ${g.stats.edges} edges · ${g.stats.externalPackages} external · ${g.stats.cycles} cycles · ${g.stats.orphans} orphans · ${g.stats.unresolved} unresolved`);
      if (g.cycles.length) console.log('cycles:', g.cycles.map((c) => c.join(' -> ')).join(' | '));
      if (g.external.length) console.log('top external:', g.external.slice(0, 8).map((e) => `${e.name}(${e.uses})`).join(', '));
      return 0;
    }
    case 'codemetrics': {
      const m = await REG.callTool('cf_codemetrics', { root, top: Number(flags.top) || 10 });
      if (flags.json) { print(m); return 0; }
      console.log(`codemetrics: ${m.totals.files} files · ${m.totals.lines} lines (${m.totals.code} code, ${m.totals.comment} comment, ${m.totals.blank} blank) · ${m.totals.functions} functions · ${m.totals.classes} classes · ${m.totals.decisions} decisions · ${m.totals.todos} todos · comment ratio ${m.averages.commentRatio}`);
      for (const [lang, v] of Object.entries(m.byLanguage).slice(0, 6)) console.log(`  ${lang.padEnd(12)} ${String(v.files).padStart(3)} files ${String(v.lines).padStart(6)} lines (${v.code} code)`);
      return 0;
    }
    case 'semver': {
      const [op, a, b] = pos;
      if (op === 'bump') { const r = await REG.callTool('cf_semver', { op: 'bump', version: a, type: b || 'patch' }); console.log(r.next); return 0; }
      if (op === 'compare') { const r = await REG.callTool('cf_semver', { op: 'compare', version: a, other: b }); console.log(String(r.result)); return 0; }
      if (op === 'satisfies') { const r = await REG.callTool('cf_semver', { op: 'satisfies', version: a, range: b }); console.log(String(r.satisfies)); return r.satisfies ? 0 : 1; }
      if (op === 'parse') { print(await REG.callTool('cf_semver', { op: 'parse', version: a })); return 0; }
      throw new Error('usage: codeforge semver parse|compare|bump|satisfies <version> [other]');
    }
    case 'ai': {
      const sub = pos[0] || 'providers';
      const subArgs = pos.slice(1);
      const eventLine = (e) => {
        if (e.type === 'tune') console.log(`[tune] workers=${e.recommendedWorkers} single=${e.singleTokPerSec ?? '?'} tok/s est=${e.estLinesPerSec ?? '?'} lines/s est=${e.estParallelSpeedup ?? '?'}x cached=${!!e.cached} (${e.probeMs || 0} ms)`);
        else if (e.type === 'start') console.log(`[start] ${e.path}${e.targetLines ? ` (~${e.targetLines} lines)` : ''}`);
        else if (e.type === 'done') console.log(`[done]  ${e.path} · ${e.lines} lines · ${(e.ms / 1000).toFixed(1)}s · calls=${e.calls} repairs=${e.repairs} cont=${e.continuations} · ${e.model}`);
        else if (e.type === 'repair') console.log(`[repair] ${e.path} round ${e.round}: ${String(e.error).slice(0, 110)}`);
        else if (e.type === 'continue') console.log(`[continue] ${e.path} #${e.continuation} (${e.linesSoFar} lines so far)`);
        else if (e.type === 'fail' || e.type === 'aborted') console.log(`[${e.type}] ${e.path}: ${e.error}`);
        else if (e.type === 'megabuild:wave') console.log(`[wave ${e.wave}/${e.waves}] ${e.tasks.join(', ')}`);
        else if (e.type === 'megabuild:verify') console.log(`[verify] ${e.ok ? 'PASS' : 'FAIL'} ${e.checks.map((c) => (c.ok ? '+' : '-') + c.name).join(' ')}`);
        else if (e.type === 'megabuild:fix') console.log(`[fix] round ${e.round}`);
        else if (e.type === 'probe') console.log(`[probe] ${e.phase}${e.concurrency ? ' c' + e.concurrency : ''} ${e.tokPerSec} tok/s${e.ok !== undefined ? ` · ${e.ok}/${e.concurrency} ok` : ''}`);
      };
      if (sub === 'providers') {
        const r = await REG.callTool('cf_ai_providers', {});
        console.log(`detected: ${r.detected || '(none)'}`);
        for (const p of r.providers) console.log(`  ${p.configured ? 'OK ' : '   '} ${p.provider.padEnd(11)} ${p.baseUrl || '-'}  model=${p.defaultModel || '-'}  key=${p.envKey || (p.keyPresent ? 'yes' : '-')}`);
        return 0;
      }
      if (sub === 'probe') {
        const r = await REG.callTool('cf_ai_probe', { root, maxWorkers: Number(flags['max-workers']) || undefined, sampleTokens: Number(flags.tokens) || undefined, force: !!flags.force, provider: typeof flags.provider === 'string' ? flags.provider : undefined, model: typeof flags.model === 'string' ? flags.model : undefined });
        console.log(r.summary || JSON.stringify(r));
        for (const l of r.levels || []) console.log(`  c${l.concurrency}: ${l.tokPerSec} tok/s · ok ${l.ok}/${l.concurrency} · ${l.wallMs} ms · ${l.tokens} tokens${l.rateLimited ? ' · RATE LIMITED' : ''}`);
        if (r.ok) console.log(`  → workers=${r.recommendedWorkers} · est ${r.estLinesPerSec} lines/s · est ${r.estParallelSpeedup}x parallel · 100k lines ≈ ${r.normalAgent.est100kMinutesWithPool} min`);
        return r.ok ? 0 : 1;
      }
      if (sub === 'generate' || sub === 'build') {
        const file = subArgs[0]; if (!file) throw new Error(`usage: codeforge ai ${sub} <manifest.json> [--workers N] [--root dir]`);
        const manifest = JSON.parse(fs.readFileSync(path.resolve(String(file)), 'utf8'));
        const workers = flags.workers === undefined || flags.workers === 'auto' ? undefined : Number(flags.workers);
        const common = {
          root, maxWorkers: Number(flags['max-workers']) || undefined, forceProbe: !!flags.force,
          maxRepair: flags['max-repair'] !== undefined ? Number(flags['max-repair']) : undefined,
          maxFixRounds: flags['max-fix'] !== undefined ? Number(flags['max-fix']) : undefined,
          provider: typeof flags.provider === 'string' ? flags.provider : undefined, model: typeof flags.model === 'string' ? flags.model : undefined,
          maxOutputTokens: Number(flags['max-output']) || undefined, timeoutMs: Number(flags['timeout-ms']) || undefined,
          onEvent: eventLine,
        };
        if (sub === 'generate') {
          const r = await AIGEN.generateFiles(root, manifest.tasks || manifest, { ...common, concurrency: workers, baseContext: manifest.context || '' });
          console.log(`\nAI generate: ${r.done}/${r.total} done · ${r.skipped} skipped · ${r.failed} failed · ${r.lines} lines · ${r.calls} calls · ${r.tokensOut} out-tokens · ${r.workers} workers · ${(r.wallMs / 1000).toFixed(1)}s · ${r.linesPerSec} lines/s · parallelism ${r.effectiveParallelism}x`);
          if (r.tune) console.log(`  tune: workers=${r.tune.recommendedWorkers} single=${r.tune.singleTokPerSec} tok/s est=${r.tune.estLinesPerSec} lines/s cached=${r.tune.cached}`);
          return r.ok ? 0 : 1;
        }
        const report = await MB.runMegaBuild(root, manifest, { ...common, workers });
        const m = report.metrics;
        console.log(`\nMEGA BUILD ${report.name}: ${report.status} · ${m.filesDone}/${report.tasks} files · ${m.lines} lines · ${(m.wallMs / 1000).toFixed(1)}s · ${m.linesPerSec} lines/s · parallel ${m.effectiveParallelism}x · vs normal agent est ${m.normalAgent.speedupVsNormal}x`);
        if (report.tune) console.log(`  tune: workers=${report.tune.recommendedWorkers} single=${report.tune.singleTokPerSec} tok/s est=${report.tune.estLinesPerSec} lines/s cached=${report.tune.cached}`);
        if (report.verification) for (const c of report.verification.checks) console.log(`  ${c.ok ? 'PASS' : 'FAIL'} ${c.name}`);
        console.log(`  report: ${path.join(root, '.forge', 'megabuild-report.json')}`);
        return report.status === 'PASS' ? 0 : 1;
      }
      throw new Error('usage: codeforge ai providers|probe|generate|build ...');
    }
    case 'verify': { const r = await REG.callTool('cf_verify', { root, commands: pos.length ? pos : undefined, task: typeof flags.task === 'string' ? flags.task : undefined }); console.log(`${r.verdict} — ${r.summary} (${r.ms} ms)`); for (const c of r.checks) console.log(`  ${c.ok ? 'PASS' : 'FAIL'} ${c.name}`); return r.verdict === 'PASS' ? 0 : 1; }
    case 'state': print(await REG.callTool('cf_state', { root })); return 0;
    case 'resume': print(await REG.callTool('cf_resume', { root })); return 0;
    case 'metrics': { if (flags.lines) { const key = flags.workers ? null : null; const p = MT.projectBulkWrite({ totalLines: Number(flags.lines), maxLines: Number(flags.max) || 500, concurrency: Number(flags.concurrency) || 8, secondsPerChunk: Number(flags.seconds) || 45 }); console.log(`${p.chunks} chunks · ${p.workers} workers · ${p.waves} waves · wall ${p.wallHuman} · ${p.effectiveLinesPerSec} lines/s · speedup ${p.speedup}x`); return 0; } const m = await REG.callTool('cf_metrics', { root }); console.log(`files ${m.workspace.files} · written ${m.workspace.lines} lines in ${m.workspace.chunks} chunks · ${m.workspace.linesPerSec} lines/s · tasks ${m.workspace.tasks.byStatus.done || 0}/${m.workspace.tasks.total}`); console.log(`100k projection: ${m.projectionExample.chunks} chunks · ${m.projectionExample.workers} workers · wall ${m.projectionExample.wallHuman} · ${m.projectionExample.effectiveLinesPerSec} lines/s`); return 0; }
    case 'schedule': { const r = await REG.callTool('cf_schedule', { root, concurrency: Number(flags.concurrency) || undefined, secondsPerChunk: Number(flags.seconds) || undefined }); console.log(`waves ${r.waveCount} · concurrency ${r.concurrency} · ~${r.totalLines} lines · projected ${r.projectedWallHuman} (${r.effectiveLinesPerSec} lines/s)`); r.waves.forEach((w, i) => console.log(`  wave ${i + 1}: ${w.join(', ')}`)); return 0; }
    default: console.error(`unknown command: ${cmd}\n\n${HELP}`); return 1;
  }
}

main().then((code) => { process.exitCode = code; }).catch((err) => { console.error('codeforge:', err && err.message ? err.message : err); process.exitCode = 1; });
