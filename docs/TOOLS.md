# codeforge MCP Tools — Reference (`docs/TOOLS.md`)

All 24 tools are exposed by `src/server.cjs` over MCP stdio and by `codeforge call <tool> '<json>'`.
Every tool accepts an optional `root` (workspace directory, default `process.cwd()`); state lives in `<root>/.forge/`.

Common conventions:
- Paths are workspace-relative and passed through `safeJoin` (traversal rejected with `refusing path outside root`).
- Tools return plain JSON objects; the MCP server wraps them as `content[0].text` (pretty JSON) and `structuredContent`.
- Failures inside a tool become MCP `isError: true` results with the message; the server never crashes.

## Quick index (32 tools)

| # | Tool | One-liner |
| ---: | --- | --- |
| 29 | `cf_ai_providers` | list AI providers + auto-detected one (no secrets) |
| 30 | `cf_ai_probe` | few-second speed probe → recommended worker count (auto-tune) |
| 31 | `cf_ai_generate` | parallel AI file generation (continuation, verify, self-repair, resume, auto-tune) |
| 32 | `cf_ai_build` | full project build: waves → AI → verify → AI fix rounds → proof + report |
| 25 | `cf_write_parallel` | write many files at once in parallel (worker pool, chunk assembly, hash verify) |
| 26 | `cf_depgraph` | module dependency graph: edges, cycles, topo order, orphans |
| 27 | `cf_codemetrics` | LOC/functions/classes/complexity/TODOs per file + workspace totals |
| 28 | `cf_semver` | semantic versioning: parse, compare, bump, satisfies, sort, maxSatisfying |
| 1 | `cf_info` | server info: version, tool count, blueprints |
| 2 | `cf_doctor` | workspace/environment checks |
| 3 | `cf_plan` | spec → deterministic task DAG (+ save to state) |
| 4 | `cf_tasks` | list tasks from state |
| 5 | `cf_task_next` | tasks ready to run now |
| 6 | `cf_task_update` | update a task status/result/proof |
| 7 | `cf_task_brief` | self-contained worker brief for a task |
| 8 | `cf_split` | plan safe ≤N-line chunks for content |
| 9 | `cf_write` | write a file (single, or auto-chunked) / continue a session |
| 10 | `cf_write_begin` | start a resumable chunked write session |
| 11 | `cf_write_chunk` | append one chunk; auto-finalize on `last` |
| 12 | `cf_write_resume` | show where a session stands (or list open sessions) |
| 13 | `cf_write_abort` | discard a session + its partial file |
| 14 | `cf_write_many` | write many files (allow-list, no-overwrite) |
| 15 | `cf_blueprints` | list built-in stack generators |
| 16 | `cf_blueprint` | generate (and optionally write) a full project |
| 17 | `cf_state` | workspace snapshot |
| 18 | `cf_resume` | resume info: open writes, ready tasks, recent files |
| 19 | `cf_verify` | syntax gates + commands → hash-chained proof |
| 20 | `cf_syntax` | fast per-file syntax check |
| 21 | `cf_proofs` | recent proof records |
| 22 | `cf_schedule` | dependency waves + wall-time estimate |
| 23 | `cf_metrics` | workspace throughput or a projection |
| 24 | `cf_jobs_plan` | saved tasks → scheduler DAG jobs |

---

## 1. `cf_info`
No arguments.
Returns: `{ name: "codeforge", version, tools, blueprints: [ids], description, node }`.

## 2. `cf_doctor`
Args: `root?`
Checks: node ≥ 20, git available, root exists, root writable, forge state present.
Returns: `{ ok, root, checks: [{name, ok, detail}] }`.

## 3. `cf_plan`
Args:
- `spec?` — object `{name, goal, stack, features[], entities[{name, fields[]}], files[]}`
- `text?` — markdown/plain spec (alternative to `spec`)
- `stack?` — force a stack id (13 available, see `planner.STACKS`)
- `save?` — save tasks into `.forge/state.json` (default `true`)
- `project?` — project name override

Spec text format:
```
name: task-api
stack: express rest api
## Features
- create tasks
## Entities
- entity: Task: title:string, done:boolean, due:date
## Files
- file: src/lib/extra.js
```
Returns: `{ project, recommendedBlueprint, stats, phases, tasks[{id,title,kind,path,phase,dependsOn,estimateLines}], writeEstimate{maxChunkLines, estimatedChunks}, projection }`.

## 4. `cf_tasks`
Args: `root?`, `status?` (`pending|running|done|failed|blocked`)
Returns: `{ summary: {total, byStatus, donePct}, tasks[{id,title,status,path,dependsOn,attempts,estimateLines}] }`.

## 5. `cf_task_next`
Args: `root?`, `limit?` (default 10)
Returns: `{ summary, ready[{id,title,kind,path,estimateLines,files}] }` — tasks whose dependencies are all `done` (failed tasks with done deps are re-offered).

## 6. `cf_task_update`
Args: `root?`, `id` (required), `status?`, `result?`, `proof?`, `error?`
Side effects: `status:"running"` bumps `attempts`; `status:"done"` increments `stats.tasksDone`; `status:"failed"` increments `stats.tasksFailed`.
Returns: `{ task{id,status,attempts,result,proof}, summary }`.

## 7. `cf_task_brief`
Args: `root?`, `id` (required), `owner?`, `maxChunkLines?`, `text?`
Returns: `{ id, brief }` — a self-contained markdown brief: task title, project/stack, owner, deps, file path, line estimate with chunk count, contract (exclusive file ownership, chunked writer usage), done criteria, entity fields if any.

## 8. `cf_split`
Args: `content` (required), `path?` (for language detection), `language?`, `maxLines?` (default 500), `minLines?`, `preview?`
Returns: `{ language, totalLines, totalBytes, chunkCount, verified, hash, chunks[{index,startLine,endLine,lines,bytes,reason, content? or preview?}] }`.
`preview` defaults to true when totalBytes > 50 KB; `preview: false` returns full chunk contents.

## 9. `cf_write`
Args: `root?`, `path?`, `content` (required — full content, or the next chunk when continuing), `maxLines?`, `expectedLines?`, `expectedHash?`, `taskId?`, `session?`, `index?`, `last?`, `dryRun?`, `force?`
Behaviour:
- content ≤ `maxLines` and no `expectedLines` → single atomic write.
- larger → auto-split via the splitter and written chunk-by-chunk through a session in the same call.
- `session` + `content` → continues that session (equivalent to `cf_write_chunk`).
Returns: `{ ok, path, lines, bytes, hash, mode, chunked, chunks, ... }` or `{ ok:false, error }`.

## 10. `cf_write_begin`
Args: `root?`, `path` (required), `expectedLines?`, `expectedHash?` (sha256 of the full content, verified at finalize), `maxChunkLines?`, `taskId?`
Snapshots the current target hash (`baseHash`) for conflict detection.
Returns: `{ ok, sessionId, path, partPath }`.

## 11. `cf_write_chunk`
Args: `root?`, `session` (required), `content` (required), `index?` (default: `nextIndex`), `last?`, `allowOversize?`
Rejects: unknown session, closed session, out-of-order index, chunk over the session limit.
Auto-finalizes when `last: true` or `linesSoFar >= expectedLines`.
Finalize checks: `expectedLines` → `line mismatch: expected X, wrote Y`; `expectedHash` → `hash mismatch`; target changed since begin → `conflict: target changed while chunks were being written`; then atomic rename + ledger + cleanup.
Returns: `{ ok, done:false, sessionId, chunkIndex, linesInChunk, chunksDone, linesSoFar }` or `{ ok, done:true, chunks, lines, bytes, hash, mode:"chunked" }` or `{ ok:false, error }`.

## 12. `cf_write_resume`
Args: `root?`, `session?`
Without `session`: lists open sessions. With `session`: `{ ok, sessionId, path, status, nextIndex, chunksDone, linesSoFar, bytesSoFar, expectedLines, maxChunkLines }`.

## 13. `cf_write_abort`
Args: `root?`, `session` (required)
Deletes the partial file and clears the session. Returns `{ ok, aborted: sessionId }`.

## 14. `cf_write_many`
Args: `root?`, `files` (required: `{path: content}` or `[{path, content}]`), `only?` (array of substrings — only matching paths), `noOverwrite?`, `taskId?`
Returns: `{ ok, written[{path,lines,bytes}], skipped[paths], errors[], count, lines }`.

## 15. `cf_blueprints`
No arguments. Returns `{ count, blueprints[{id,name,description,kind,language}] }`.

## 16. `cf_blueprint`
Args: `blueprint` (required), `spec?` (`{name, description, entities:[{name, fields:[{name,type,required}]}], commands}`), `write?` (default false), `root?`, `noOverwrite?`, `maxChunkLines?`
Without `write`: returns `{ blueprint, name, project, stats{files,lines,bytes,largest}, commands, notes, placeholders, files[{path,lines,bytes}], contents{path: content} }`.
With `write: true`: writes through the crash-safe writer (chunked for files > `maxChunkLines`) into `root` and returns `{ ok, count, lines, chunks, written, skipped, errors }`.

## 17. `cf_state`
Args: `root?`
Returns: `{ root, project, config, tasks{total,byStatus,donePct}, files (count), locks, pendingWrites, stats, updatedAt, recentJournal }`.

## 18. `cf_resume`
Args: `root?`
Returns: `{ snapshot, openWrites[], readyTasks[], files[] (last 30 ledger entries) }`.

## 19. `cf_verify`
Args: `root?`, `files?` (syntax-check list; default all ledger files), `commands?` (array of strings or `{name, cmd, timeoutMs}`), `task?`, `concurrency?` (default 3)
Behaviour: runs syntax gates (JS: CommonJS via in-process `vm.Script`, ESM via `node --input-type=module --check` on stdin, module kind from the nearest `package.json`; JSON parse; Python `py_compile`) and the given commands in parallel; appends a hash-chained proof to `.forge/proofs.jsonl`.
Returns the proof record + `{ syntax, ms }`: `{ id, ts, verdict: "PASS"|"FAIL", passed, failed, total, checks[], prevHash, hash, summary }`.

## 20. `cf_syntax`
Args: `root?`, `files` (required array)
Returns: `{ ok, checked, failed[], results[{ok,path,kind,error?}] }`.

## 21. `cf_proofs`
Args: `root?`, `limit?` (default 10)
Returns: `{ proofs[] }` — newest last.

## 22. `cf_schedule`
Args: `root?`, `concurrency?`, `secondsPerChunk?` (default 45), `maxChunkLines?` (default 500)
Computes dependency waves over saved tasks (or the minimal plan) and a wall-time projection.
Returns: `{ concurrency, waves[[ids]], waveCount, totalLines, chunks, secondsPerChunk, projectedWallSeconds, projectedWallHuman, blockedOrCyclic[], effectiveLinesPerSec }`.

## 23. `cf_metrics`
Args: `root?`, `totalLines?` (projection mode), `maxLines?`, `concurrency?`, `secondsPerChunk?`
With `totalLines`: `{ projection: { chunks, workers, waves, wallSeconds, wallHuman, effectiveLinesPerSec, sequentialSeconds, speedup, tokenEstimate } }`.
Otherwise: `{ workspace: { lines, chunks, linesPerSec, linesPerMin, chunksPerMin, perWorkerLinesPerSec, tasks, files, elapsedMs }, projectionExample }` (100k example).

## 24. `cf_jobs_plan`
Args: `root?`
Returns: `{ jobCount, jobs[{id,title,deps,files,kind}] }` — saved tasks converted to scheduler jobs with completed deps already stripped.

---

## 25. `cf_write_parallel`
Args: `root?`, `files` (required: `{path: content}` map or `[{path, content}]`), `concurrency?` (default 8, max 64), `maxChunkLines?` (default 500, max 5000), `only?`, `noOverwrite?`, `taskId?`
Behaviour: async worker pool; each file is split at safe boundaries, assembled in `.forge/tmp/<sid>.part` through a file handle, sha256 + line-count verified, atomically renamed, ledger updated in one batch at the end. A failing file is returned in `failed[]` without blocking others.
Returns: `{ ok, total, count, skipped[], failed[], files[{path,hash,lines,bytes,chunks,ms}], lines, bytes, chunks, workers, maxChunkLines, ms, slowestFileMs, linesPerSec, filesPerSec }`.

## 26. `cf_depgraph`
Args: `root?`, `files?` (workspace-relative list; default all JS/TS/Python/Go files)
Returns: `{ root, stats{files,edges,externalPackages,cycles,orphans,unresolved}, external[{name,uses}], cycles[[files…]], orphans[], unresolved[{from,spec,resolvedBase}], topoOrder[] (dependencies first), edges[{from,to}] }`.

## 27. `cf_codemetrics`
Args: `root?`, `files?`, `top?` (default 15), `includeFiles?`
Returns: `{ totals{files,lines,code,comment,blank,functions,classes,decisions,todos,longLines}, averages{linesPerFile,codePerFile,functionsPerFile,commentRatio}, byLanguage, byDir, largest[], complex[], withTodos[], files? }`.
Note: parsing is regex/line based (fast, language-agnostic); complexity is a decision-point proxy, good for dashboards and gates, not a compiler.

## 28. `cf_semver`
Args: `op` (required: `parse|compare|bump|satisfies|sort|maxSatisfying`), `version?`, `other?`, `versions?`, `range?`, `type?` (bump type), `preid?`
Ranges: `^ ~ >= <= > < = * x` (space = AND, `||` = OR, `1.2.3 - 2.0.0` hyphen). Prereleases only satisfy ranges that mention a prerelease.
Returns: op-specific `{ parsed, result, next, satisfies, sorted, descending, max }`.

## 29. `cf_ai_providers`
No args. Returns `{ detected, providers[{provider, label, baseUrl, envKey, configured, keyPresent, defaultModel, fallbackModels, disableThinking}], env[] }`. Keys are never returned — only env variable names.

## 30. `cf_ai_probe`
Args: `root?`, `provider?`, `model?`, `baseUrl?`, `maxWorkers?` (default 16), `sampleTokens?` (default 64), `force?`, `ttlMin?` (default 30; 0 disables cache).
Runs 1 single request + parallel bursts (4, then 8 if healthy and still scaling) of small code answers; detects 429 and saturation; caches in memory + `.forge/autotune.json`.
Returns `{ ok, single{tokPerSec, latencyMs, model}, levels[{concurrency, ok, failed, rateLimited, tokPerSec, scaling}], recommendedWorkers, estTokensPerSec, estLinesPerSec, estParallelSpeedup, rateLimited, saturated, normalAgent{...}, probeCalls, probeMs, cached, summary }`.

## 31. `cf_ai_generate`
Args: `root?`, `tasks` (array or `{path: prompt}` map) | `manifest`, `workers?` (omit = auto-tune), `maxWorkers?` (16), `maxRepair?` (2), `maxContinuations?` (8), `maxChunkLines?` (2000), `verify?` (true), `resume?` (true), `forceProbe?`, `provider?`, `model?`, `baseUrl?`, `maxOutputTokens?` (16000), `temperature?`, `timeoutMs?`, `context?`.
Returns a compact summary: `{ ok, aborted, total, done, skipped, failed, pending, lines, bytes, repaired, continued, calls, tokensIn, tokensOut, workers, wallMs, effectiveParallelism, linesPerSec, tune, failedTasks, tasks[{path,status,lines,ms,calls,repairs,continuations,model,error}], client{provider,model,stats} }`.

## 32. `cf_ai_build`
Args: `root?`, `manifest` | `manifestPath`, `workers?` (omit = auto-tune), `maxWorkers?`, `maxRepair?`, `maxFixRounds?` (1), `verifyCommands?[]`, `resume?`, `forceProbe?`, `provider?`, `model?`, `baseUrl?`, `maxOutputTokens?`, `temperature?`, `timeoutMs?`.
Returns the megabuild report: `{ name, status: PASS|FAIL|aborted|unverified, tasks, waves, verification{ok, commands, checks[], proof}, fixRounds[], metrics{wallMs, lines, linesPerSec, calls, tokensIn/Out, repaired, continued, sumTaskMs, effectiveParallelism, avgCallMs, normalAgent{speedupVsNormal, estNormalMs, normalLinesPerCall}, est100kMinutesAtThisRate}, tune, client, taskResults[] }` and writes `.forge/megabuild-report.json`.

Full engine documentation: [`docs/AI-ENGINE.md`](AI-ENGINE.md).

## Error messages you may see (and what they mean)

| Message | Cause / fix |
| --- | --- |
| `refusing path outside root` | Path contained `..` or escaped the workspace root — use a relative path inside the root. |
| `conflict: file changed since last read` | `expectedHash` doesn't match the file on disk — re-read the file and retry (or `force: true`). |
| `content has N lines (> M); use chunked write` | Single write exceeds `maxLines` with oversize not allowed — use `cf_write_begin`/`cf_write_chunk` or call `cf_write` without a small `maxLines`. |
| `out-of-order chunk: expected index N, got M` | Call `cf_write_resume` and send chunks in order. |
| `chunk has N lines (limit M) — split further` | Split the chunk smaller than the session's `maxChunkLines`. |
| `line mismatch: expected X, wrote Y` | Add missing lines or fix `expectedLines`; the partial file remains for `abort`/resume. |
| `hash mismatch: assembled content differs from expected` | Content doesn't match `expectedHash` — check what was sent or re-begin the session. |
| `conflict: target changed while chunks were being written` | Someone edited the target during the session — re-read it and redo, or pass `force` on a fresh session. |
| `unknown write session: wr_…` | Session finalized/aborted, or wrong `root` (state is per-root `.forge/`). |
| `unknown task: <id>` | Task not in state — call `cf_plan` with `save: true` first. |
| `unknown blueprint: <id>` | See `cf_blueprints` for the 7 valid ids. |
