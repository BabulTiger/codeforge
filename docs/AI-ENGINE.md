# Parallel AI Code-Generation Engine (`docs/AI-ENGINE.md`)

v0.3.0 turns codeforge from a code *writer* into a parallel AI *code generator*: many real LLM workers write 3,000+ line files at once, check their own output, repair their own mistakes, resume after a crash/disconnect, and auto-tune the worker count from a few-second speed probe — no manual tuning.

## Pipeline

```
manifest {tasks:[{path, prompt, contract, targetLines, deps}], verify:{commands}, context}
        │
        ▼
 megabuild.runMegaBuild
        │  waveSort(tasks) → dependency waves (deps first)
        │
        ├─► autotune.probeAndTune(client)          ← only when `workers` is not set explicitly
        │       step 1: 1 request (64 tokens)      → single-stream tok/s + latency
        │       step 2: burst of 4 parallel        → aggregate tok/s, scaling vs single
        │       step 3: burst of 8 parallel        → only if burst 4 was healthy and still scaling
        │       decision:  429/failure → half of that level (rate-limit safe)
        │                   scaling < 1.3× → saturation, keep the last healthy level
        │                   still scaling → extrapolate ×2 up to maxWorkers (default 16)
        │       cache: per-client memory + .forge/autotune.json (TTL 30 min)
        │
        ▼
 aigen.generateFiles (worker pool = tuned worker count)
        per task (one file):
          1. prompt  = system (codegen contract) + user (path, language, target length, contract, deps, context)
          2. llm.chat → OpenAI-compatible /chat/completions (thinking off for NVIDIA)
          3. extract → fenced code block / labelled multifile / JSON map
          4. CONTINUATION loop  — while output is cut off (finish_reason=length or odd number of ``` fences):
                                  "Continue the file from EXACTLY where it stopped…" + join; up to maxContinuations (8)
          5. write   → writer.writeChunked (temp .part → verify → atomic rename, safe ≤ maxChunkLines chunks)
          6. verify  → verifier.syntaxCheck (JS: vm.Script CJS + stdin --input-type=module ESM; JSON; Python)
                       or balanced-brace gate for TS/TSX/Vue/Svelte/Go/Rust
          7. SELF-REPAIR — on failure the error + previous code go back to the model ("REPAIR ROUND n…");
                           the corrected file is re-written and re-verified; up to maxRepair (2) rounds
          8. state   → .forge/aigen-state.json (atomic after every transition)
                       resume: done+hash-matching files are skipped; crashed "running" tasks are retried
        │
        ▼
 verification: syntax gate on all generated files + manifest/override commands (parallel, node --test, …)
        │  if FAIL and maxFixRounds > 0:
        │     AI FIX PASS — failing output + current file contents → model returns labelled files
        │     (### FILE: path + complete code block) → only manifest paths accepted → write → re-verify
        ▼
 proof (hash-chained, .forge/proofs.jsonl) + report (.forge/megabuild-report.json) + metrics
```

## Auto-tune (no manual tuning)

- Runs **automatically** at the start of `cf_ai_generate`, `cf_ai_build` and `codeforge ai generate|build` whenever `workers`/`concurrency` is omitted (or `"auto"`).
- Costs a handful of tiny requests (1 + 4 [+ 8] calls of 64 output tokens ≈ a few seconds).
- **Cache:** in-memory per client + `.forge/autotune.json` keyed by `provider|model|maxWorkers`, TTL 30 min (force with `forceProbe: true` / `--force`).
- **Rate-limit safe:** any 429/failure in a burst stops probing and halves that level.
- **Saturation aware:** if aggregate tok/s does not grow ≥ 1.3× over the previous level, it keeps the last healthy level instead of piling on workers.
- Result fields: `recommendedWorkers`, `estTokensPerSec`, `estLinesPerSec`, `estParallelSpeedup`, `rateLimited`, `saturated`, `levels[]`, `probeMs`, `cached`.
- Explicit `workers: N` skips the probe and uses exactly N (clamped 1–64).

## Provider configuration (secrets never logged or returned)

| Env | Purpose |
| --- | --- |
| `CODEFORGE_AI_PROVIDER` | `nvidia` (default when `NVIDIA_API_KEY` exists) · `openrouter` · `openai` · `deepseek` · `groq` · `ollama` · `lmstudio` · `custom` |
| `CODEFORGE_AI_API_KEY` / `NVIDIA_API_KEY` / `OPENAI_API_KEY` / `OPENROUTER_API_KEY` / … | API key (read from env only; MCP tool args never carry keys) |
| `CODEFORGE_AI_MODEL` | model override |
| `CODEFORGE_AI_FALLBACK_MODELS` | comma-separated fallback chain |
| `CODEFORGE_AI_BASE_URL` | custom OpenAI-compatible base URL |

NVIDIA preset: base `https://integrate.api.nvidia.com/v1`, default model `nvidia/nemotron-3.5-super-vl-120b-a12b`, fallbacks `nvidia/nemotron-3.5-lightning-30b-a3b`, `nvidia/nemotron-3-nano-omni-30b-a3b-reasoning`, `chat_template_kwargs.enable_thinking=false` (code instead of hidden reasoning). Delivery: timeout per request, retries on 429/5xx/network with `Retry-After` + exponential backoff, immediate model switch on 404/410/DEGRADED/unsupported-parameter, one polite retry on content-safety 422 then next model, empty reasoning-only answers retried.

## Manifest format

```json
{
  "name": "ledgerkit",
  "context": "Shared project description injected into every prompt",
  "tasks": [
    { "path": "src/money.js", "prompt": "What this file must do…", "contract": "exports: parseMoney(str) → {cents,currency}; formatMoney(m) …", "targetLines": 180 },
    { "path": "src/ledger.js", "prompt": "…", "contract": "imports { parseMoney } from './money.js'; exports createLedger()…", "deps": ["src/money.js"] }
  ],
  "verify": { "commands": ["node --test"] }
}
```

Also accepted: a plain task array, `{tasks:[…]}`, `{files:[…]}`, or a `{path: prompt}` map.

## MCP tools (32 total)

| Tool | Purpose |
| --- | --- |
| `cf_ai_providers` | list providers + env key names (no secrets) + which provider is auto-detected |
| `cf_ai_probe` | run the speed probe now (`force`, `maxWorkers`, `sampleTokens`); returns tuning + summary line |
| `cf_ai_generate` | parallel AI file generation from `tasks`/`manifest` (auto-tune, continuation, verify, repair, resume) |
| `cf_ai_build` | full project: waves → generate → verify → AI fix rounds → proof + report with speedup metrics |

## CLI

```bash
codeforge ai providers
codeforge ai probe [--force] [--max-workers 16]
codeforge ai generate manifest.json [--workers N] [--root dir] [--model m] [--max-repair 2]
codeforge ai build manifest.json [--workers N] [--root dir] [--max-fix 1] [--max-output 16000]
```

## Metrics in the report

- `wallMs`, `lines`, `linesPerSec = lines / (wallMs/1000)`, `filesDone`, `failedTasks`
- `calls`, `tokensIn`, `tokensOut`, `repaired` (syntax repairs), `continued` (continuation calls), `fixRounds`
- `sumTaskMs` (sum of per-task wall time), `effectiveParallelism = sumTaskMs / wallMs`
- `normalAgent.speedupVsNormal` = estimated time a normal single agent needs for the same lines (writing `normalLinesPerCall` ≈ 250-line files sequentially at the measured `avgCallMs` per call) divided by the measured wall time. The baseline assumptions are in the report next to the number.
- `est100kMinutesAtThisRate` = 100,000 / measured lines/s / 60.

## Crash / disconnect safety

- `.forge/aigen-state.json`: `{tasks: {path: {status, attempts, repairs, continuations, calls, tokensIn/Out, ms, lines, hash, model, error}}, runs[]}` — written atomically after every state change.
- On restart with `resume: true` (default): `done` + on-disk hash match → skipped (0 model calls); missing file → regenerated; `running`/`pending` → retried; `failed` → retried.
- Every file write goes through the crash-safe writer (`writer.writeChunked`), so a drop between calls never leaves a half-written target.

## Verification & tests

- `test/llm.autotune.test.cjs` (12): request shape, retries on 500/429 + Retry-After, model fallback on 404/DEGRADED, timeouts, reasoning-only retry, safety 422, chatJSON, resolveConfig/detect/mask, parseJsonLoose, probe healthy/rate-limited/saturated/failure, evaluate table, formatTune.
- `test/aigen.test.cjs` (7): parallel generation + ledger/state, self-repair loop, failed-after-repair, continuation assembly, resume/skip/crashed-task retry, auto-tune integration + cache + explicit-workers skip, prompt contract.
- `test/megabuild.test.cjs` (6): manifest normalization, waves + proof + report, AI fix pass with labelled files, honest FAIL report, auto-tune in megabuild, registry tools against a mock provider.
- `test/helpers/mock-llm.cjs`: local OpenAI-compatible HTTP server for deterministic tests (never used for proof runs).

## Honest limits

- Offline syntax gates exist for JS/CJS/MJS/JSON/Python; TS/TSX/Vue/Svelte/Go/Rust get a balanced-brace gate (no compiler in the loop unless a verify command is provided, e.g. `tsc --noEmit`, `cargo check`).
- Continuation quality depends on the model; a file bigger than ~1,500 lines needs several continuation calls (each capped by the model's output limit).
- `normalAgent` speedup is an estimate from the manifest baseline and measured call latency; the measured parts are `wallMs`, `sumTaskMs`, `effectiveParallelism` and `linesPerSec`.
- Real-provider throughput depends on the free-tier rate limits; the probe detects 429s and backs off.
