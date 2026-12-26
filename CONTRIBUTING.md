# Contributing to codeforge

Thanks for helping make codeforge better. The project is zero-dependency Node.js (CommonJS) and targets Node 20+.

## Setup

```bash
git clone https://github.com/BabulTiger/codeforge.git
cd codeforge
node --version        # must be >= 20 (developed on 24.18)
npm test              # runs scripts/run-tests.cjs
node scripts/selftest.cjs
node scripts/verify-all.cjs
```

There is nothing to install: the MCP server, CLI, splitter, writer, planner, verifier, scheduler and blueprints use only Node built-ins.

## Where things live

| Path | Purpose |
| --- | --- |
| `src/util.cjs` | low-level helpers (paths, hashing, atomic write, command runner) |
| `src/splitter.cjs` | safe chunk boundaries per language, verified reassembly |
| `src/state.cjs` | `.forge/state.json` — tasks, ledger, locks, write sessions, stats |
| `src/writer.cjs` | single + chunked (resumable, hash-verified) writes |
| `src/planner.cjs` | spec → task DAG, stack detection, task briefs |
| `src/verifier.cjs` | syntax gates, command runner, test parsers, proof chain |
| `src/scheduler.cjs` | DAG-parallel job queue with locks, retries, timeouts |
| `src/metrics.cjs` | throughput + projections |
| `src/blueprints/*.cjs` | complete stack generators (register in `blueprints/index.cjs`) |
| `src/registry.cjs` | the 24 `cf_*` MCP tools |
| `src/server.cjs` | stdio JSON-RPC MCP server |
| `bin/codeforge.cjs` | CLI entry point |
| `test/*.test.cjs` | `node:test` suites |
| `scripts/` | selftest, verify-all, linecount, test runner |
| `bench/bench.cjs` | measured benchmarks |
| `research/` | corpus builder, wiki bulk fetch, stats + report |

## Rules

1. **Zero dependencies** in runtime code (`src/`, `bin/`, `scripts/`). Built-ins only.
2. **Every bug fix starts with a failing reproducer test** in `test/`. Never weaken, skip or delete a test to make CI pass.
3. **New tool** → add it in `src/registry.cjs` with a JSON schema + handler, add a CLI entry if useful, cover it in `test/server-cli.test.cjs` and the tool sweep in `scripts/verify-all.cjs`, update `docs/TOOLS.md`.
4. **New blueprint** → export `{ id, name, description, detect, kind, language, generate }`, register it in `src/blueprints/index.cjs`, add expected files in `test/blueprints.test.cjs`, and make sure `generateBlueprint()` returns zero placeholders.
5. **Writes must stay crash-safe**: go through `src/writer.cjs`; never `fs.writeFileSync` directly onto a target path in engine code.
6. **State changes go through `ForgeState`** so they are persisted atomically and journaled.
7. **Proof over claims**: report what ran and what did not. `node scripts/verify-all.cjs` must print `VERIFY-ALL: PASS`.

## Before opening a PR

```bash
node scripts/verify-all.cjs
node bench/bench.cjs
node scripts/linecount.cjs
```

- `verify-all` green (selftest, test suite, protocol selftest, blueprint sweep, tool sweep, line gate).
- No new placeholders/TODOs in generated output.
- Keep the JSON-RPC protocol surface compatible; bump `VERSION` in `src/registry.cjs` and add a `CHANGELOG.md` entry for user-visible changes.

## Commit style

Short imperative subject lines, e.g. `writer: detect external target edits during chunked writes`.

## Reporting issues

Include: Node version, OS, exact command, expected vs actual, and the relevant output of `node scripts/verify-all.cjs`.
