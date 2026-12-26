# Changelog

All notable changes to codeforge are documented here. Format follows Keep a Changelog; versions use SemVer.

## [0.2.0] — 2026-12-26

Scaling release: parallel multi-file writer, six new blueprints, three analysis engines, four new tools (28 total).

### Added
- `src/parwriter.cjs` — `writeFilesParallel(root, files, {concurrency, maxChunkLines, only, noOverwrite})`: async worker pool; per-file safe chunk assembly in `.forge/tmp/<sid>.part` via file handle; sha256 + line-count verification; atomic rename with transient-error retries; one batched ledger/state save. 100,000 lines across 200 files with 8 workers: **805 ms (124,224 lines/s)**; one 3,000-line file in a single chunk: 17 ms.
- `src/depgraph.cjs` — dependency graph across JS/TS (`import`, `require`, `export … from`), Python (`import`, `from … import`, relative), Go (`import` blocks): external packages, Tarjan SCC cycles, topological order (dependencies first), orphans, unresolved imports.
- `src/codemetrics.cjs` — LOC/code/comment/blank, functions/classes (per language), decision-point complexity proxy + per-function estimates, TODOs, long lines; single file, analyzeText, workspace aggregates (by language/dir, largest, most complex).
- `src/semver.cjs` — SemVer 2.0 parse/valid/compare/bump (all types incl. prerelease)/satisfies (^ ~ >= <= > < = wildcards, AND/OR, hyphen, prerelease rules)/sortVersions/maxSatisfying.
- New MCP tools: `cf_write_parallel`, `cf_depgraph`, `cf_codemetrics`, `cf_semver` (24 → 28). New CLI commands: `parallel <manifest.json>`, `depgraph`, `codemetrics`, `semver`.
- Six new blueprints: `vue-vite` (15 files, 487 lines), `nextjs-app` (15 files, 524 lines), `svelte-kit` (18 files, 414 lines), `django-rest` (21 files, 296 lines, python compileall clean), `rust-cli` (12 files, 472 lines, std-only), `docker-ci` (16 files, 595 lines; generated server tests 3/3 pass). 13 blueprints / 179 generated files / 4,601 generated lines in the sweep.
- `bench/bench-parallel.cjs` — real 100k-line parallel write benchmark.
- `test/parallel-engines.test.cjs` — 14 tests for the new engines + tools (suite: 81 tests).

### Changed
- `cf_write` / `cf_write_begin` chunk limit raised to 10,000 lines per chunk (was 5,000) — a 3,000+ line file can be written in one call.
- `splitter.splitIntoChunks` no longer emits a trailing empty chunk for content that ends with a newline (an exact maxLines multiple now stays in one chunk).
- `helpers.findPlaceholders` no longer flags the lowercase `placeholder` attribute (HTML/React) — still flags TODO/FIXME/HACK/XXX, uppercase PLACEHOLDER, "coming soon".
- `docs/TOOLS.md`, `docs/ARCHITECTURE.md`, README updated; selftest 58 → 62 assertions; version 0.1.0 → 0.2.0.

### Fixed
- `depgraph.extractGoImports` preserves source order (line scanner instead of two regex passes); `resolvePython` handles absolute `from pkg.mod import x` and no longer crashes on non-relative specs.
- `codemetrics` JavaScript function counting no longer subtracts control-flow keywords from method matches.

## [0.1.0] — 2026-12-26

First working release: the complete engine, 24 MCP tools, CLI, 7 blueprints, 66 tests, selftest, benchmarks, research corpus report.

### Core engine
- `src/util.cjs` — hashing, naming, safe path joining (traversal guard), atomic writes, JSON IO, file listing, command runner with timeout.
- `src/splitter.cjs` — language detection (30+ extensions + heuristics) and boundary-aware chunk splitting for JavaScript/TypeScript, Python, Go, Rust, CSS, HTML, SQL, JSON, Markdown, YAML, shell; byte-identical reassembly verified per split; hard-cut fallback.
- `src/state.cjs` — `.forge/state.json` workspace state: task graph, file ledger, journal, exclusive file locks, chunked-write session registry, stats, snapshot; atomic persistence and resume across restarts.
- `src/writer.cjs` — crash-safe writes: single atomic `writeFile`, resumable `beginWrite → writeChunk → finalizeWrite` sessions (line-count + sha256 verification, atomic rename, external-edit conflict detection via target snapshot hash), `abortWrite`, `resumeInfo`, `listWrites`, `writeChunked`, `writeMany`.
- `src/planner.cjs` — spec (object or markdown text) → deterministic task DAG; 13 stack detectors; entity/field parser; chunk estimation; worker task briefs.
- `src/verifier.cjs` — verification gates: per-file syntax checks (JS: CommonJS via in-process `vm.Script`, ESM via `node --input-type=module --check` on stdin, module kind resolved from the nearest `package.json`; JSON parse; Python `py_compile`), parallel command runner, test-output parsers (node:test, TAP, pytest, jest), error hints, hash-chained proof ledger (`.forge/proofs.jsonl`), `verifyWorkspace`.
- `src/scheduler.cjs` — dependency-aware parallel job queue with per-job timeout, retries with attempt numbers, file locks, transitive blocking of dependents; parallel shell command pool; plan → jobs conversion.
- `src/metrics.cjs` — throughput accounting, wave/time projections, workspace metrics, text bars.

### Blueprints (7 complete generators, zero placeholders)
- `node-express-rest` — Express 5 REST API: store, model, routes, middleware, Dockerfile, node:test suites.
- `ts-library` — strict TypeScript package (tsup dual build, vitest, Result type).
- `python-fastapi` — FastAPI + pydantic v2 CRUD service with repository layer.
- `react-vite` — React + Vite + TS SPA with accessible components and tests.
- `cli-tool` — zero-dependency ESM CLI with argument parser, command registry, node:test suites.
- `go-service` — Go 1.23 standard-library HTTP service with mutex store and tests.
- `static-html` — 3-page static site with shared CSS tokens and dark mode.

### MCP server + CLI
- `src/server.cjs` — zero-dependency JSON-RPC 2.0 MCP server over stdio (protocol versions 2025-06-18 / 2025-03-26 / 2024-11-05), `--selftest` = 11 checks.
- `src/registry.cjs` — 24 `cf_*` tools: info, doctor, plan, tasks, task_next, task_update, task_brief, split, write, write_begin, write_chunk, write_resume, write_abort, write_many, blueprints, blueprint, state, resume, verify, syntax, proofs, schedule, metrics, jobs_plan.
- `bin/codeforge.cjs` — CLI: serve, selftest, tools, call, doctor, plan, tasks, next, blueprints, blueprint, split, write, verify, state, resume, metrics, schedule.

### Tests, proofs, benchmarks, research
- 65 `node:test` tests across 6 files (util/splitter, state/writer, planner/verifier, scheduler/metrics, blueprints incl. running generated projects' own test suites, server/CLI end-to-end incl. MCP over stdio).
- `scripts/selftest.cjs` — 58 assertion blocks across every module.
- `scripts/verify-all.cjs` — 6-gate verification (selftest, tests, protocol, blueprint sweep, 24-tool sweep, line-count gate).
- `bench/bench.cjs` — measured throughput for splitter, blueprints, writes, chunked writer, planner, scheduler speedup.
- `research/` — 10,039-URL corpus (Wikipedia via MediaWiki API bulk wikitext + 240 curated docs via WebHarvest) with computed `corpus-stats.json` and `REPORT.md`.

### Fixed during bring-up
- `parseEntityLine` now defaults a bare `id` field to type `id` and accepts entities without a colon.
- `parseSpec` accepts the first H1 as project title and object specs with missing arrays / string entities.
- `verifier.parseTestOutput` detects jest before pytest (jest summaries contain "N passed") and returns the right pass count.
- `verifier.errorHint` handles multi-line Node stack output.
- `verifier.syntaxCheck` no longer relies on `node --check <file>`: in a directory without an ancestor `package.json`, Node 20.19+/22/24.18 can exit 0 on an ESM syntax error (module-detection path), which let broken files pass on CI's bare temp dirs and temp workspaces. JavaScript is now parsed in-process with `vm.Script` (CJS) and checked through stdin with `--input-type=module` (ESM), with explicit `package.json` `type` honoured and syntax detection emulated for untyped files. Regression test added (`planner-verifier`).
- `runChecks` passes each check's `name` through to its result.
- `beginWrite` treats `expectedHash` as the full-content hash (verified at finalize) and snapshots the target hash for conflict detection; `finalizeWrite` compares that snapshot.
- `scheduler.runQueue` enforces the per-job timeout and fixes an undefined variable in the lock rollback path.
- `cli-tool` blueprint: parser handles boolean flags without swallowing the next positional; `package.json` bin/lint paths match the generated `bin/<name>.js`; test script works on Node 24 (`node --test` discovery instead of directory arg).
- `go-service` blueprint: update store copies every editable field (no crash on single-field entities).
- `writeFile` records stats (`chunksWritten`, `linesWritten`, `bytesWritten`) for single writes.

### Known limits (0.1.0)
- Line counts are those of a working v0.1.0 engine (see `node scripts/linecount.cjs`); the project is designed to keep growing with more blueprints, generators and tests.
- Windows + PowerShell is the main verified platform (also covered by CI on Ubuntu).
