# codeforge Architecture

> v0.2.0 · zero dependencies · Node.js ≥ 20 · CommonJS · stdio MCP + CLI

codeforge is a **code generation engine** that removes the 100–300 line ceiling agents hit when they write code. It turns a spec into a task graph, writes large files in verified ≤500-line chunks that survive dropped connections, generates complete stack projects from blueprints, schedules independent work in parallel with exclusive file ownership, and records hash-chained proofs for every verification pass.

## Module map

```
bin/codeforge.cjs            CLI (serve, plan, blueprint, write, split, verify, state, resume, metrics, schedule)
src/
  util.cjs                   hashing, naming, safeJoin (path traversal guard), atomicWrite, json IO, runCommand
  splitter.cjs               language detection + boundary-aware chunk splitting + verified reassembly
  state.cjs                  ForgeState: .forge/state.json — tasks, file ledger, journal, locks, write sessions, stats
  writer.cjs                 writeFile (atomic) · beginWrite/writeChunk/finalizeWrite (resumable) · writeChunked · writeMany
  planner.cjs                spec → deterministic task DAG (13 stacks), entity parser, chunk estimate, task briefs
  verifier.cjs               syntax gates, parallel command runner, test parsers, hash-chained proofs
  scheduler.cjs              DAG-parallel job queue (locks, retries, timeouts, blocking), spawnPool
  metrics.cjs                throughput, projections, workspace snapshot metrics
  parwriter.cjs              parallel multi-file writer: async worker pool, per-file chunk assembly, hash verify, atomic rename, batched ledger
  depgraph.cjs               import/require graph (JS/TS, Python, Go): edges, external, Tarjan SCC cycles, topo order, orphans
  codemetrics.cjs            LOC/code/comment/blank, functions, classes, decision-point complexity, TODOs (file + workspace)
  semver.cjs                 SemVer 2.0 parse/compare/bump/satisfies/sort/maxSatisfying
  registry.cjs               the 28 cf_* MCP tools (schemas + handlers)
  server.cjs                 zero-dependency JSON-RPC 2.0 MCP server over stdio (+ --selftest)
  blueprints/
    index.cjs                registry + generateBlueprint + writeBlueprint + pickBlueprint
    helpers.cjs              type mappers, zod/js validation, sql table, packageJson, readme, placeholders scan
    express-rest.cjs         node-express-rest  (15 files)   Express 5 REST API
    ts-lib.cjs               ts-library        (11 files)   strict TS package (tsup + vitest)
    python-fastapi.cjs       python-fastapi    (13 files)   FastAPI + pydantic v2
    react-vite.cjs           react-vite        (17 files)   React 19 + Vite + TS
    cli-tool.cjs             cli-tool          (11 files)   zero-dep ESM CLI
    go-service.cjs           go-service        (8 files)    Go 1.23 std-lib HTTP API
    static-html.cjs          static-html       (7 files)    3-page static site
scripts/
  selftest.cjs               58 assertion blocks across all modules
  verify-all.cjs             6-gate verifier (selftest, tests, protocol, blueprints, 24 tools, line gate)
  run-tests.cjs              node --test runner over test/*.test.cjs
  linecount.cjs              lines / code / comment / blank per directory
bench/bench.cjs              measured throughput (splitter, blueprints, writes, chunked writer, planner, scheduler)
test/*.test.cjs              65 node:test tests in 6 files
examples/forge-demo.cjs      spec → plan → blueprint → custom file → verify → proof
examples/chunk-demo.cjs      chunked write with simulated crash + resume
research/                    build-urls.cjs · wiki-bulk-fetch.cjs · make-stats.cjs · REPORT.md · corpus-stats.json
```

## Data flow

```
 spec (text / object)
        │
        ▼
   planner.buildPlan ──────────► task DAG (ids, deps, phases, line estimates)
        │                               │
        │                               ├──► ForgeState.addTask  (.forge/state.json)
        │                               │
        │                               └──► scheduler.jobsFromPlan ─► runQueue(jobs, handler)
        │                                                                  ├─ deps done? start
        │                                                                  ├─ lock files (exclusive)
        │                                                                  ├─ timeout / retry (attempt n)
        │                                                                  └─ failure → block dependents
        ▼
   blueprints.generateBlueprint (spec → {path: content} map, zero placeholders)
        │
        ▼
   splitter.splitIntoChunks(content, {maxLines: 500})  → chunks at safe boundaries, verified reassembly
        │
        ▼
   writer.beginWrite → writeChunk(0..N) → finalizeWrite
        │                  │                    ├─ line-count check (expectedLines)
        │                  │                    ├─ sha256 check (expectedHash)
        │                  │                    ├─ target-unchanged check (baseHash snapshot)
        │                  │                    └─ atomic rename part → target + ledger + stats
        │                  └─ .forge/tmp/<sessionId>.part (resumable after crash)
        ▼
   verifier.syntaxCheckMany + runChecks (bounded parallel)
        │
        ▼
   verifier.recordProof → .forge/proofs.jsonl  (hash-chained: prevHash → hash)
```

## Workspace state (`.forge/`)

| File | Content |
| --- | --- |
| `state.json` | project info, config (`maxChunkLines` 500, `concurrency` 4, `retries` 2, `timeoutMs` 120000), tasks, file ledger (`path → hash, lines, bytes, chunks, taskId`), journal (last 1,500 events), locks, open write sessions, stats |
| `proofs.jsonl` | append-only hash-chained proof records: `{id, ts, task, verdict, passed, failed, total, ms, prevHash, checks[], hash}` |
| `tmp/<sessionId>.part` | partial file of an in-progress chunked write; removed on finalize/abort |

Every state mutation is written atomically (temp file + rename), so a killed process can simply reopen the state and continue: ready tasks are re-offered, open write sessions resume at `nextIndex`, locks owned by dead workers can be released with `unlockAllFor`.

## Guarantees

1. **No half-written targets.** Chunks land in `.forge/tmp/<sid>.part`; the target path is touched only once, by an atomic rename, after verification passes.
2. **Byte-identical reassembly.** `splitIntoChunks` concatenates its chunks back and compares to the original before returning (`verified: true`); the writer additionally checks line count and sha256 on finalize.
3. **Conflict safety.** `writeFile` accepts `expectedHash` (hash of the file the caller read); `beginWrite` snapshots the target's current hash (`baseHash`) and `finalizeWrite` refuses to overwrite if the target changed while chunks were arriving (unless `force`).
4. **Path safety.** Every path is resolved through `safeJoin(root, rel)` which throws `refusing path outside root` on traversal.
5. **Exclusive ownership.** The scheduler locks `file:<rel>` per job through `ForgeState`; two jobs never run with the same file at once, and locks are released on success, failure, or block.
6. **No silent failures.** Tasks record `error`, `attempts`, `proof`; proofs are append-only with a hash chain; `verify-all` fails loudly.

## Chunked writing — why it beats the 100–300 line limit

LLM providers cut long streams (ECONNRESET) and agents often cap single writes at 100–300 lines. codeforge decouples *content size* from *single-message size*:

- `cf_write` accepts the whole file; if it is larger than `maxLines` the engine splits it at safe boundaries and writes the chunks itself (one call).
- Or the agent drives the session: `cf_write_begin` → `cf_write_chunk` × N → auto-finalize on the last chunk. A dropped connection after chunk K loses nothing: `cf_write_resume` returns `nextIndex`, and the next call continues from K+1.
- Boundary rules per language: JS/TS at depth-0 top-level declarations and comments; Python at top-level `def`/`class`; Markdown at headings; JSON at top-level keys; hard cut only when no boundary exists within limits.

## Parallelism model

- **Task DAG** (planner) → waves → `runQueue` starts up to `concurrency` jobs whose deps are `done`.
- Independent tasks write different files; the file-lock table enforces exclusive ownership.
- Per-job `timeoutMs` aborts hangs as `timeout after Nms (jobId)`; failures retry up to `retries` with incremental `attempt` and exponential delay (60ms → 2s), then mark `failed` and transitively `blocked` dependents.
- `spawnPool` runs independent shell checks in parallel and preserves input order in results.
- `metrics.projectBulkWrite` turns `totalLines / maxLines / workers / secondsPerChunk` into waves, wall time, speedup and lines/s.

## MCP protocol

- JSON-RPC 2.0 over newline-delimited stdio (`tools/list`, `tools/call`, `initialize`, `ping`, empty `resources/prompts`).
- Negotiates `2025-06-18`, `2025-03-26`, `2024-11-05`; unknown versions fall back to the newest.
- Every tool returns a JSON-serialisable object; the server wraps it in `content[0].text` (pretty JSON) plus `structuredContent`, and handler exceptions become `isError: true` results with the error message (never a crash).
- Every tool takes `root` (workspace directory); state defaults to `<root>/.forge/`.

## Security notes

- No network calls in runtime code; the engine is fully local.
- `runCommand` uses `spawnSync` with a timeout; `verifyWorkspace` executes only the commands the caller passes.
- Path escapes are rejected by `safeJoin`; blueprint file paths are generated from slugs (`U.slug`) so they never traverse.
- No secrets are stored in state or proofs; `.gitignore` excludes `.forge/`.
