# Chunked, Crash-Safe Writes (`docs/CHUNK-WRITE.md`)

The problem codeforge was built for:

- agents/models get cut off when a single write is long (provider stream reset: `ECONNRESET`), and many agents impose their own 100–300 line write cap;
- a 20,000+ line request then becomes dozens of fragile calls with no resume, no verification, and no proof that what landed on disk is what was meant.

codeforge turns this into a deterministic protocol.

## 1. The splitter (`src/splitter.cjs`)

`splitIntoChunks(content, { file, language, maxLines = 500, minLines })`

1. Detects the language from the extension (`.js .cjs .mjs .ts .tsx .jsx .py .go .rs .json .md .css .html .sql .yml .yaml .sh` …) or content heuristics.
2. Walks lines tracking bracket depth, ignoring braces inside strings, template literals and comments.
3. Marks a line as a **safe boundary** per language:
   - JavaScript / TypeScript: top-level `export`, `function`, `class`, `const/let/var` declarations at depth 0, and top-level comments/blank lines.
   - Python: top-level `def`, `class`, decorators, imports, and blank lines.
   - Markdown: headings (`#`, `##`, …).
   - JSON: lines starting a top-level key (`  "key": …`) and the closing brace.
   - Generic: blank lines.
4. Emits chunks ≤ `maxLines`, cutting at the last safe boundary inside the window. If none exists, the chunk is **hard-cut** at `maxLines` (reason `hard-cut`).
5. Re-joins all chunks and compares to the original string — `verified: true` only when byte-identical. `hash` is the sha256 of the original.

`planChunkedWrite(file, content, opts)` returns the chunk list with previews (no full content echoed) and a one-line `advice` string.

## 2. The writer (`src/writer.cjs`)

### Single write — `writeFile(root, rel, content, opts)`

- `safeJoin` rejects traversal (`..`, absolute escapes).
- `expectedHash` = sha256 of the file you last read → refuses to clobber if the file changed on disk (override only with `force: true`).
- `maxLines` refuses content that is too large (`use chunked write`) unless `allowOversize`.
- `dryRun` validates and returns the hash/lines without touching disk.
- Writes through `atomicWrite` (temp file in the same directory + rename) → no partial target.
- Records ledger entry (`state.recordFile`) and stats (`chunksWritten`, `linesWritten`, `bytesWritten`).

### Chunked session — `beginWrite` → `writeChunk` → `finalizeWrite`

| Step | Call | What happens |
| --- | --- | --- |
| begin | `cf_write_begin {root, path, expectedLines?, expectedHash?, maxChunkLines?}` | Creates `.forge/tmp/<sessionId>.part`; snapshots `baseHash` of the current target; registers the session in `state.writes`. Returns `sessionId`. |
| chunk | `cf_write_chunk {root, session, content, index?, last?}` | Rejects out-of-order `index` (must equal `nextIndex`) and chunks larger than the session limit. Appends to the `.part` file, updates `nextIndex`/`linesSoFar`, adds stats. If `last: true` or `linesSoFar >= expectedLines` → finalize. |
| finalize | (automatic) | Verifies `expectedLines` (line mismatch) and `expectedHash` (hash mismatch); verifies the target still matches `baseHash` (`conflict: target changed while chunks were being written`); atomically renames `.part` → target; records the ledger with `chunks`; clears the session; deletes `.part`. |
| resume | `cf_write_resume {root, session?}` | With `session`: `{nextIndex, chunksDone, linesSoFar, bytesSoFar, expectedLines}`. Without: list of all open sessions. |
| abort | `cf_write_abort {root, session}` | Deletes the `.part` file and clears the session. |

A failure **never** leaves a half-written target: until finalize succeeds, the target path is untouched. After a crash, reopening the workspace and calling `cf_write_resume` gives `nextIndex`; continue from there.

### Convenience — `writeChunked(root, rel, content, opts)`

Splits and writes every chunk in one call (used by `cf_write` for large content and by blueprints for files > `maxChunkLines`). Returns `{ok, chunked, chunks, lines, hash, totalLines}`.

### Multi-file — `writeMany(root, files, opts)`

Accepts `{path: content}` or `[{path, content}]`; `only` (substring allow-list), `noOverwrite`, `onFile` callback; returns `{ok, written, skipped, errors, count, lines}`.

## 3. MCP call sequence (agent view)

```
cf_write_begin  { root: "C:/app", path: "src/big.js", expectedLines: 1300, maxChunkLines: 500 }
  → { ok: true, sessionId: "wr_…" }

cf_write_chunk  { root: "C:/app", session: "wr_…", content: "<chunk 0: ≤500 lines>" }
  → { ok: true, done: false, chunkIndex: 0, linesInChunk: 498, chunksDone: 1, linesSoFar: 498 }

cf_write_chunk  { root: "C:/app", session: "wr_…", content: "<chunk 1: ≤500 lines>" }
  → { ok: true, done: false, chunkIndex: 1, chunksDone: 2, linesSoFar: 995 }

cf_write_chunk  { root: "C:/app", session: "wr_…", content: "<chunk 2: ≤500 lines>", last: true }
  → { ok: true, done: true, chunks: 3, lines: 1300, hash: "…", mode: "chunked" }
```

If the connection drops after chunk 1:

```
cf_write_resume { root: "C:/app", session: "wr_…" }
  → { ok: true, nextIndex: 2, chunksDone: 2, linesSoFar: 995, expectedLines: 1300 }
cf_write_chunk  { root: "C:/app", session: "wr_…", content: "<chunk 2>", last: true }
  → done ✓
```

## 4. CLI equivalent

```bash
# Show where a file would be split
codeforge split path/to/file.js --max 500

# One-shot write (splits automatically when > max)
codeforge write src/big.js --from path/to/content.js

# Interactive session
codeforge call cf_write_begin '{"root":"C:/app","path":"src/big.js","expectedLines":1300}'
codeforge call cf_write_chunk '{"root":"C:/app","session":"wr_…","content":"…"}'
```

## 5. Guarantees checklist (verified by tests)

- [x] Split reassembly is byte-identical (`splitter` `verified: true`; test + selftest).
- [x] JS / Python / Markdown / JSON split at safe boundaries, never inside braces or strings.
- [x] Unbroken content falls back to hard cut and still reassembles.
- [x] Out-of-order chunk index rejected (`out-of-order chunk: expected index N, got M`).
- [x] Oversize chunk rejected (`chunk has N lines (limit L)`).
- [x] `line mismatch` / `hash mismatch` finalize failures leave no target file.
- [x] External edit to the target during a session → `conflict: target changed while chunks were being written`.
- [x] Abort deletes `.part` and clears the session.
- [x] Reopening the workspace resumes `nextIndex` and finishes with a hash match (see `examples/chunk-demo.cjs`).

## 6. Limits (honest)

- A single line longer than `maxLines`-equivalent bytes cannot be broken safely — it stays in one chunk (`hard-cut` only cuts between lines). Minified single-line bundles are therefore not splittable; write them with a build step.
- The splitter is regex/state-machine based (not a full AST parser): a brace inside an unusual template expression could confuse depth tracking for that file, which only affects boundary *quality*, never correctness — reassembly is still verified byte-identical.
- Chunk limits are enforced per chunk; content is never silently truncated.
