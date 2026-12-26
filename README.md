# codeforge

**Hyper-parallel code generation engine that breaks the 100–300 line agent write limit.**
Zero-dependency Node.js (≥ 20) · MCP server over stdio · CLI · 7 full-stack project blueprints · resumable, hash-verified chunked writes · dependency-aware parallel scheduler · verification gates with hash-chained proofs.

```
spec → plan (task DAG) → blueprint / writer → ≤500-line safe chunks (resumable) → verify → proof
```

codeforge exists for one concrete pain: agents/models hit a wall when a single write is long (provider stream reset `ECONNRESET`, or a self-imposed 100–300 line cap), so asking for a 20,000-line codebase turns into dozens of fragile calls with no resume, no proof, and no speed. codeforge removes the ceiling: it splits content at safe language-aware boundaries, writes chunks through a resumable session that verifies line count + sha256 before an atomic rename, runs independent tasks in parallel with exclusive file ownership, and records every verification pass in a hash-chained ledger.

---

## Table of contents

1. [Quick start](#quick-start)
2. [MCP setup](#mcp-setup)
3. [The 24 tools](#the-24-tools)
4. [Chunked, crash-safe writes](#chunked-crash-safe-writes)
5. [Blueprints (complete project generators)](#blueprints)
6. [Planner & scheduler](#planner--scheduler)
7. [Verification gates & proofs](#verification-gates--proofs)
8. [Benchmarks (measured)](#benchmarks-measured)
9. [Research corpus](#research-corpus)
10. [Testing & verification](#testing--verification)
11. [Project layout](#project-layout)
12. [Roadmap & honest status](#roadmap--honest-status)
13. [License](#license)

---

## Quick start

```bash
git clone https://github.com/BabulTiger/codeforge.git
cd codeforge
node --version          # ≥ 20 required; developed and verified on 24.18 (Windows)
node src/server.cjs --selftest
node scripts/verify-all.cjs
```

No `npm install`. No runtime dependencies — built-ins only.

Try the engine from the CLI:

```bash
# spec → task plan
node bin/codeforge.cjs plan --text "name: task-api\nstack: express rest api\n- entity: Task: title:string, done:boolean"

# generate a complete Express REST project into ./out/task-api
node bin/codeforge.cjs blueprint node-express-rest --name task-api --entities "Task: title:string, done:boolean" --write out/task-api

# what does the splitter do with a file?
node bin/codeforge.cjs split src/registry.cjs --max 150

# chunked write of a big file through the CLI
node bin/codeforge.cjs write src/big.js --from some/large/file.js

# verify workspace + record a proof
node bin/codeforge.cjs verify "node -e \"process.exit(0)\""

# projections
node bin/codeforge.cjs metrics --lines 100000 --concurrency 8

# runnable end-to-end demos
node examples/forge-demo.cjs
node examples/chunk-demo.cjs
```

## MCP setup

`src/server.cjs` speaks MCP over stdio (JSON-RPC 2.0, newline-delimited), protocol versions `2025-06-18`, `2025-03-26`, `2024-11-05`.

Add it to your MCP client config:

```json
{
  "mcpServers": {
    "codeforge": {
      "command": "node",
      "args": ["C:/path/to/codeforge/src/server.cjs"]
    }
  }
}
```

Tools are prefixed `cf_*` and take an optional `root` (workspace directory; state is kept in `<root>/.forge/`). The server answers `initialize`, `ping`, `tools/list`, `tools/call` (plus empty `resources/list` and `prompts/list`). Tool errors come back as `isError: true` results, never as a crash. `node src/server.cjs --selftest` runs 11 protocol checks.

## The 32 tools

| Tool | What it does |
| --- | --- |
| `cf_ai_build` | **full-project AI build**: dependency waves → parallel AI workers → syntax+command verification → AI fix rounds on failures → proof + report with speedup metrics (auto-tunes workers when omitted) |
| `cf_ai_generate` | parallel AI file generation: 3,000+ line files via continuation loop, syntax verify, self-repair, crash-safe resume, auto-tune |
| `cf_ai_probe` | few-second speed probe (1 + 4 + 8 parallel tiny requests): measured tok/s, scaling, 429 detection → recommended workers |
| `cf_ai_providers` | list AI providers + which one is auto-detected (env key names only, never secrets) |
| `cf_write_parallel` | **write many files at once in parallel** — async worker pool, per-file chunk assembly (≤ maxChunkLines, up to 5000), sha256 + line verify, atomic rename, one batched state save |
| `cf_depgraph` | module dependency graph (JS/TS, Python, Go): edges, external packages, cycles, topological order, orphans, unresolved |
| `cf_codemetrics` | code quality metrics: lines/code/comment/blank, functions, classes, complexity (decision points + per-function), TODOs, long lines |
| `cf_semver` | semantic versioning 2.0: parse, compare, bump, satisfies(range), sort, maxSatisfying |
| `cf_info` | server info (version, tool count, blueprints) |
| `cf_doctor` | environment / workspace checks |
| `cf_plan` | spec (text or object) → deterministic task DAG, saved to state |
| `cf_tasks` | list tasks with status |
| `cf_task_next` | tasks whose dependencies are done |
| `cf_task_update` | update task status/result/proof |
| `cf_task_brief` | self-contained worker brief (ownership, contract, chunk rule, done criteria) |
| `cf_split` | plan ≤N-line chunks at safe boundaries, verified reassembly |
| `cf_write` | write a file (single or auto-chunked) / continue a session |
| `cf_write_begin` | start a resumable chunked write session |
| `cf_write_chunk` | append one chunk; auto-finalize on `last` |
| `cf_write_resume` | where an interrupted session stands (or list all) |
| `cf_write_abort` | discard a session + partial file |
| `cf_write_many` | write many files (allow-list, no-overwrite) |
| `cf_blueprints` | list the 7 blueprint generators |
| `cf_blueprint` | generate (and optionally write) a complete project |
| `cf_state` | workspace snapshot |
| `cf_resume` | open writes, ready tasks, recent files |
| `cf_verify` | syntax gates + commands → hash-chained proof |
| `cf_syntax` | fast per-file syntax check (JS/JSON/Python) |
| `cf_proofs` | recent proof records |
| `cf_schedule` | dependency waves + wall-time estimate |
| `cf_metrics` | workspace throughput or projection |
| `cf_jobs_plan` | saved tasks → scheduler jobs |

Full argument/return reference: [`docs/TOOLS.md`](docs/TOOLS.md).

## Chunked, crash-safe writes

The core protocol:

```
cf_write_begin  { root, path, expectedLines, expectedHash?, maxChunkLines? }
   → { ok, sessionId }
cf_write_chunk  { root, session, content }            # index must equal nextIndex
   → { ok, done:false, chunkIndex, linesInChunk, chunksDone, linesSoFar }
cf_write_chunk  { root, session, content, last:true } # or linesSoFar >= expectedLines
   → { ok, done:true, chunks, lines, hash, mode:"chunked" }
```

- **Safe boundaries** (`src/splitter.cjs`): JS/TS at depth-0 top-level declarations (ignoring braces inside strings/template literals/comments), Python at `def`/`class`, Markdown at headings, JSON at top-level keys, generic blank lines; hard-cut only when no boundary exists. Every split is re-joined and compared to the original (`verified: true`) before it is returned.
- **Resume**: chunks land in `.forge/tmp/<sessionId>.part`; a crash after chunk K loses nothing — `cf_write_resume` returns `nextIndex`, continue from K+1 (see `examples/chunk-demo.cjs`: 1,350-line file in 6 chunks, simulated crash after chunk 0, resumed, byte-identical, `node --check` PASS).
- **Verified finalize**: line count (`line mismatch: expected X, wrote Y`), sha256 (`hash mismatch`), and target-unchanged (`baseHash` snapshot → `conflict: target changed while chunks were being written`) checks run before an atomic rename touches the real path.
- **Never a half-written target**: the target path is untouched until finalize succeeds.

Details + guarantees checklist: [`docs/CHUNK-WRITE.md`](docs/CHUNK-WRITE.md).

## Blueprints

`cf_blueprint` generates a complete, placeholder-free project file map (and can write it through the chunked writer). Every blueprint output is deterministic and validated for `TODO/FIXME`/placeholder markers by the generator itself and by the blueprint sweep gate.

| Blueprint id | Stack | Output (default spec) | Own tests |
| --- | --- | --- | --- |
| `node-express-rest` | Express 5 REST API | 15 files: store, model, CRUD routes, middleware, Dockerfile, `.env.example`, README, node:test suites | `node --test` (passes) |
| `ts-library` | TypeScript library | 11 files: strict TS package, `tsup` dual build, vitest, Result type, tsconfig | `npm run typecheck && npm test` |
| `python-fastapi` | FastAPI + pydantic v2 | 13 files: app, config, errors, repository, deps, model, tests, requirements | `python -m pytest -q` |
| `react-vite` | React 19 + Vite + TS | 17 files: hooks, accessible Field/ErrorBoundary/Counter, App + test, CSS tokens | `npm run typecheck && npm test` |
| `cli-tool` | Zero-dep ESM CLI | 11 files: arg parser, command registry, colored output, node:test suite | `node --test` (6 tests pass) |
| `go-service` | Go 1.23 std-lib HTTP | 8 files: cmd/server, router, mutex store, store test, Dockerfile | `go test ./...` |
| `static-html` | Static site | 7 files: index/about/contact, shared CSS tokens + dark mode, theme.js | — |
| `vue-vite` | Vue 3 + Vite + TS | 15 files: script-setup Field/Counter, useLocalStorage composable, App, vitest tests (487 lines) | `vitest run` |
| `nextjs-app` | Next.js 15 App Router + React 19 | 15 files: layout/page, route handlers `/api/<table>`, typed store + model, client list + Field, CSS tokens (524 lines) | `next build` |
| `svelte-kit` | SvelteKit 2 + Svelte 5 | 18 files: `+layout`, `+page.server.ts` load + form action, API `+server.ts`, store, components, vitest (414 lines) | `vitest run` |
| `django-rest` | Django 5 + DRF | 21 files: settings/urls/wsgi/asgi, entity model, serializer, viewset router, admin, pytest-django tests (296 lines; all compile) | `pytest` |
| `rust-cli` | Rust 2021 (std only) | 12 files: Cargo.toml, args/output/cli/commands modules, unit tests in every module, integration tests (472 lines) | `cargo test` |
| `docker-ci` | Docker + CI/CD stack | 16 files: multi-stage Dockerfile, docker-compose (app+postgres+redis+nginx), GH Actions CI + GHCR publish, Makefile, deploy script, k8s manifests (595 lines) | generated `node --test` 3/3 pass |

Entity specs flow through:

```json
{ "name": "task-api", "entities": [{ "name": "Task", "fields": [
  { "name": "title", "type": "string", "required": true },
  { "name": "done", "type": "boolean", "required": false }
]}] }
```

`pickBlueprint(stackOrText)` maps planner stacks to blueprints (`express-api → node-express-rest`, `fastapi/flask/django → python-fastapi`, `react/vue/nextjs/svelte → react-vite`, `rust-cli → cli-tool`, …).

## Planner & scheduler

- **Planner** (`src/planner.cjs`): 13 stack detectors, tolerant markdown spec parser (H1 title, `stack:`, `## Features`, `## Entities` with `- entity: Task: title:string, done:boolean(optional), email:string(unique)`, `## Files`, `## Constraints`), deterministic task ids (`plan`, `pkg`, `readme`, `gitignore`, `entity-<x>-model/routes/tests`, `file:<slug>`, `verify`), dependency edges, per-task line estimates, `taskBrief()` for workers.
- **Scheduler** (`src/scheduler.cjs`): `runQueue` runs up to `concurrency` DAG jobs; a job starts only when all deps are `done`; per-job `timeoutMs` (`timeout after 1000ms (hang)`); retries with `attempt` number and exponential delay; failure marks dependents `blocked` (transitively); file locks (`state.lock('file:<rel>')`) guarantee two jobs never own the same file at once; results/status/errors returned as structured maps. `spawnPool` runs shell commands in parallel preserving order.

## Verification gates & proofs

`cf_verify` runs syntax gates (JavaScript parsed in-process with `vm.Script` for CommonJS and `node --input-type=module --check` over stdin for ESM, with the module kind resolved from the nearest `package.json`; JSON parse; Python `py_compile`) over ledger files plus any commands you pass (parallel, bounded concurrency), then appends a record to `.forge/proofs.jsonl`:

```
{ id, ts, task, verdict: "PASS"|"FAIL", passed, failed, total,
  checks: [{name, ok, code, ms}], prevHash, hash }
```

`hash = sha256(prevHash | id | ts | verdict | passed/total)` — records form a chain (`prevHash` of each record equals `hash` of the previous one; the first record's `prevHash` is `genesis`). `parseTestOutput` understands node:test (`ℹ` and `#` formats), TAP, pytest and jest summaries.

## Benchmarks (measured)

`node bench/bench.cjs` — Node v24.18.0, win32, this machine, real engine code, temp dirs cleaned up:

| Stage | Workload | Time | Throughput |
| --- | --- | ---: | ---: |
| Splitter | 7,999-line JS → 16 chunks of ≤500 | 16.94 ms | **472,178 lines/s** |
| Blueprints | 30 rounds × 7 generators (57,090 lines, 2,460 files) | 27.6 ms | **2,068,463 lines/s** |
| `writeMany` | 100 files, 9,900 lines, atomic writes + ledger | 583.83 ms | **16,957 lines/s** |
| `writeChunked` | 1 file, 4,999 lines, 10 chunks, verified | 95.91 ms | **52,123 lines/s** |
| Planner | 200 × `buildPlan` (3 entities) | 14.3 ms | **13,986 ops/s** |
| Scheduler | 24 async jobs × 20 ms, concurrency 1 vs 8 | 754.77 ms → 94.83 ms | **7.96× speedup** |

Engine-side projection for 100,000 lines at 500 lines/chunk, 8 workers, using the measured chunker cost (0.0096 s per 500-line chunk): **200 chunks → 25 waves → 4m 10s (≈ 400 lines/s)**. This is what the engine itself costs to split, write, verify and record on disk — the real end-to-end wall time is dominated by how fast an LLM produces the content, and that is what the chunk protocol + parallel DAG scheduling is designed to keep busy without losses.

## Research corpus

The engine's stack/blueprint priorities were grounded in a 10,039-URL corpus (see [`research/REPORT.md`](research/REPORT.md) for the full tables and method):

| Metric | Value |
| --- | ---: |
| URLs in corpus | 10,039 |
| Wikipedia pages fetched (full wikitext, MediaWiki API, 50 titles/request) | 9,758 |
| Wikipedia words / bytes / internal links | 36,824,032 / 244,970,523 / 1,019,825 |
| Distinct Wikipedia categories seen | 17,429 |
| Curated documentation pages fetched OK (WebHarvest) | 235 / 240 |
| Curated docs bytes / distinct domains | 71,393,317 / 85 |
| MediaWiki API batches / missing pages | 196 / 196 done, 0 missing |

Method note (honest): the corpus is 97.6% en.wikipedia.org. Anonymous HTML bursts from one IP hit HTTP 429 within seconds (measured: 946 of 1,012 WebHarvest requests failed in one round), so Wikipedia content is pulled through the official MediaWiki API (`action=query&prop=revisions&rvslots=main`, 50 titles per request, 2 workers, `retry-after` honored) — full wikitext per page. The 240 curated docs pages (MDN 34, nodejs.org 21, web.dev 12, w3.org 9, react.dev 9, docs.python.org 9, doc.rust-lang.org 7, …) were fetched as HTML via WebHarvest. Raw pages are deleted after stats; `corpus-stats.json` + `REPORT.md` + URL lists are kept.

Top terms by article coverage: HTTP (80%), HTML (72.4%), programming language (37.6%), R (36.8%), PHP (30.3%), GitHub (27%), operating system (25.1%), Linux (24.8%), database (22.4%), Java (21.8%), API (21.2%), testing (19.5%), Go (19.3%), Python (14.9%), JavaScript (14.3%), REST (11.6%), Git (5.6%), Rust (5.8%), Docker/Kubernetes/etc. in the report.

## Testing & verification

| Gate | Command | Result (this repo) |
| --- | --- | --- |
| Engine assertions | `node scripts/selftest.cjs` | **66/66 PASS** |
| Unit/integration tests | `node scripts/run-tests.cjs` (`npm test`) | **138 tests / 138 pass / 0 fail** in 14 files (includes 30 AI-generated tests in `test/generated-*.test.cjs`) |
| MCP protocol | `node src/server.cjs --selftest` | **11/11 PASS** |
| Full verification | `node scripts/verify-all.cjs` | **6/6 PASS** — selftest, test suite, protocol, blueprint sweep (13 blueprints · 179 files · 4,601 lines · 0 placeholders), 32/32 tool sweep (AI tools exercised against an in-process mock provider), line gate |
| Bench | `node bench/bench.cjs` | measured table above |
| Parallel bench | `node bench/bench-parallel.cjs` | 100,000 lines / 200 files / 8 workers → **805 ms (124,224 lines/s)**; 3,000-line file 17 ms |

Test files: `util-splitter` (12), `state-writer` (13), `planner-verifier` (15), `scheduler-metrics` (14), `blueprints` (8), `parallel-engines` (14), `llm.autotune` (12 — retries/fallback/timeouts/JSON/safety, probe healthy/rate-limited/saturated/failure, cache), `aigen` (7 — parallel generation, self-repair, continuation assembly, resume/crashed-task retry, auto-tune integration, prompt contract), `megabuild` (6 — waves, proof+report, AI fix pass, honest FAIL, auto-tune, MCP tools with mock provider), `server-cli` (6 — real MCP session over stdio, every CLI command incl. `ai providers`). Mock provider for offline AI tests: `test/helpers/mock-llm.cjs` (local OpenAI-compatible HTTP server).

CI (`.github/workflows/ci.yml`): Ubuntu + Windows × Node 20, 22, 24 → selftest, tests, protocol selftest, verify-all, bench.

## Project layout

```
src/             engine (util, splitter, state, writer, planner, verifier, scheduler, metrics, registry, server, blueprints/)
bin/             codeforge CLI
test/            65 node:test tests
scripts/         selftest.cjs · verify-all.cjs · run-tests.cjs · linecount.cjs
bench/           bench.cjs
examples/        forge-demo.cjs · chunk-demo.cjs
docs/            ARCHITECTURE.md · TOOLS.md · CHUNK-WRITE.md · RESEARCH.md
research/        build-urls.cjs · wiki-bulk-fetch.cjs · make-stats.cjs · REPORT.md · corpus-stats.json · urls-all.txt · r1..r4.txt
```

## Roadmap & honest status

**v0.3.1 is a working, verified engine** — 32 MCP tools, 13 blueprints (179 generated files, 4,601 generated lines), 138 tests (30 of them written by the AI engine itself for codeforge's own modules), 66 selftest assertions, 6/6 verify-all gates, measured benchmarks, research corpus report, **13,000+ lines in 58 files** (measured by `node scripts/linecount.cjs`).

### Real end-to-end proof (v0.3.1, live NVIDIA NIM workers)

- `demos/ledgerkit.manifest.json` — zero-dependency double-entry accounting library (12 files, 4 waves, ~1,500 lines, `node --test` suite): generated by `cf_ai_build` with real workers, auto-tuned from a 4-second probe (single 15 tok/s → burst 4/8 → 176 tok/s ⇒ workers 16), syntax PASS, **21/21 node:test tests PASS** after the engine's focused AI fix rounds resolved 8 real cross-file bugs (`balanceSheet` sign handling, `deserializeLedger` money conversion, error constructor shapes, missing `assert` import, …).
- `demos/self-tests.manifest.json` — the engine wrote **30 real node:test assertions** for codeforge's own `semver`, `metrics`, `extract`, `codemetrics` modules; one AI fix round repaired 2 test typos; all 30 pass and now ship as `test/generated-*.test.cjs`.
- Repair loop safety: a repair that leaves a file syntactically invalid is reverted automatically (`fix rejected (syntax)`); resume state hashes stay in sync with fix-round edits.

### Parallel AI code-generation engine (v0.3.0) — real LLM workers, self-healing, auto-tuned

`cf_ai_build` / `cf_ai_generate` run a **pool of real LLM workers** against a manifest of files:

- **Auto-tune at start** (when `workers` is omitted): 1 single request + parallel bursts of 4 and 8 (tiny 64-token code answers, a few seconds) → measured single-stream tok/s, aggregate scaling, 429/saturation detection → `recommendedWorkers` (up to 16, rate-limit safe, cached 30 min). No manual tuning.
- **Big files in one go**: `maxOutputTokens` up to 16,000; when an answer is cut off (`finish_reason=length` or open code fence) a **continuation loop** asks "continue from where you stopped" and stitches the parts (up to 8 continuations) until the file is complete.
- **Self-check + self-repair**: every written file is syntax-verified (JS CJS `vm.Script` + ESM stdin check, JSON, Python; balanced-brace gate for TS/TSX/Vue/Svelte/Go/Rust); failures go back to the model as a repair prompt with the error + previous code (up to `maxRepair` rounds). After the whole build, optional verify commands (`node --test`, …) run; failures trigger an **AI fix pass** returning labelled multi-file corrections (`### FILE: path`), re-verified (up to `maxFixRounds`).
- **Crash/disconnect safe**: `.forge/aigen-state.json` updated atomically after every task; resume skips `done`+hash-matching files with 0 model calls, retries crashed `running` tasks, and every file goes through the chunked crash-safe writer.
- **Providers**: nvidia (default with `NVIDIA_API_KEY`, thinking-off via `chat_template_kwargs`, model fallback chain), openrouter, openai, deepseek, groq, ollama, lmstudio, custom OpenAI-compatible — all by env config, keys never returned by tools.
- **CLI**: `codeforge ai probe | generate manifest.json | build manifest.json`.

Full details, manifest format and metric definitions: [`docs/AI-ENGINE.md`](docs/AI-ENGINE.md).

### Parallel engine (v0.2.0) — the "3,000+ lines per file, many files at once" answer

`cf_write_parallel` writes a map of `{path: content}` through an async worker pool:

| Bench (real disk writes, sha256 + line verify, atomic rename) | Result |
| --- | ---: |
| 100,000 lines · 200 files × 500 lines · **8 workers** | **805 ms → 124,224 lines/s** |
| 100,000 lines · same files · 1 worker (sequential) | 1,388 ms → 72,022 lines/s (→ 1.72× parallel speedup; disk-bound) |
| one **3,000-line file** in a single chunk (`maxChunkLines: 3000`) | 17 ms |
| one 10,000-line file split into 2,500-line chunks | 20 ms, chunk-verified |

Chunk size limit raised to **10,000 lines** for `cf_write` / `cf_write_begin`; a file of 3,000+ lines can go in one write, or be split into verified chunks. Add `cf_depgraph` (cycles/orphans/topo), `cf_codemetrics` (LOC, functions, complexity, TODOs) and `cf_semver` to the toolbelt.

Not done yet (planned next phases):

- more blueprints beyond the 13 (OpenAPI spec generator, SQL migrations generator, Flask/GraphQL/worker-service variants, Flutter/SwiftUI);
- more generator tooling (refactor/rename engine, test generator from exports, changelog generator), and splitter tests for more languages;
- growing the codebase toward the 100,000-line target with real features and tests (line count is reported by `node scripts/linecount.cjs`, never padded);
- a parallel multi-agent demo that drives the scheduler + `cf_write_parallel` against a live LLM to show end-to-end wall time.

## License

MIT © 2026 BabulTiger
