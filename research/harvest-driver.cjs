// Background harvest driver v2 — resume-safe, self-healing (pairs with WebHarvest engine v2.2.0).
//
// Usage: node harvest-driver.cjs <urls-file> <out-subdir> [chunkSize] [extraJson]
//
// What it guarantees now (v1 problems fixed):
//   * a crashed / killed / restarted run resumes: the engine appends every finished URL to
//     <outDir>/pages.partial.jsonl and a re-run with the same output_dir skips finished pages;
//   * pending URLs (deadline exceeded, circuit wait exhausted, transient errors) are re-queued
//     automatically in follow-up rounds until the chunk is complete (bounded by HARVEST_MAX_ROUNDS);
//   * the engine child process is restarted automatically if it exits mid-call;
//   * every chunk gets a merged results.json (all rounds) so downstream tools see one complete job.
const { spawn } = require("child_process");
const fs = require("fs");
const path = require("path");

const EXE = process.env.WEBHARVEST_EXE || "C:\\Users\\Sushant Sing\\.config\\opencode\\mcp\\webharvest\\webharvest.exe";
const ROOT = __dirname;
const HARV = path.join(ROOT, "harvest");
const LOG = path.join(ROOT, "harvest.log");
const log = (s) => {
  const l = `[${new Date().toISOString().slice(11, 19)}] ${s}`;
  try { fs.appendFileSync(LOG, l + "\n"); } catch {}
  console.log(l);
};

const URLS_FILE = process.argv[2];
const SUB = process.argv[3] || "s1";
const CHUNK = Number(process.argv[4] || 150);
const EXTRA = process.argv[5] ? JSON.parse(process.argv[5]) : {};
const MAX_ROUNDS = Number(process.env.HARVEST_MAX_ROUNDS || 8);
const DEFAULTS = { include_links: false, concurrency: 128, timeout_ms: 15000, deadline_ms: 180000 };

if (!URLS_FILE) { console.error("usage: node harvest-driver.cjs <urls-file> <out-subdir> [chunkSize] [extraJson]"); process.exit(2); }
const urls = fs.readFileSync(URLS_FILE, "utf8").split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
fs.mkdirSync(HARV, { recursive: true });

// ---------------------------------------------------------------- JSON-RPC child (auto-restart)
class Rpc {
  constructor(exe) { this.exe = exe; this.child = null; this.buf = ""; this.pending = new Map(); this.nextId = 1; this.inited = null; }
  start() {
    if (this.child) return this.child;
    const child = spawn(this.exe, [], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    this.child = child;
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      this.buf += chunk;
      let idx;
      while ((idx = this.buf.indexOf("\n")) >= 0) {
        const line = this.buf.slice(0, idx).trim();
        this.buf = this.buf.slice(idx + 1);
        if (!line) continue;
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        if (msg.id !== undefined && this.pending.has(msg.id)) {
          const p = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          clearTimeout(p.timer);
          p.resolve(msg);
        }
      }
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (d) => { if (/error|exception|panic/i.test(d)) log("stderr: " + d.trim().slice(0, 220)); });
    child.on("exit", (code, sig) => {
      if (this.child === child) this.child = null;
      this.inited = null;
      for (const [, p] of this.pending) { clearTimeout(p.timer); p.reject(new Error(`engine exited (${code ?? sig}) mid-call`)); }
      this.pending.clear();
    });
    return child;
  }
  call(method, params, timeoutMs) {
    this.start();
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          try { this.child && this.child.kill(); } catch {}
          this.child = null; this.inited = null;
          reject(new Error(`rpc timeout ${method} after ${timeoutMs}ms`));
        }
      }, timeoutMs || 600000);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      } catch (e) {
        clearTimeout(timer); this.pending.delete(id); this.child = null; this.inited = null; reject(e);
      }
    });
  }
  async ensureInit() {
    this.start();
    if (this.inited === this.child) return;
    const r = await this.call("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "chanakya-driver", version: "2.0" } }, 60000);
    if (r && r.error) throw new Error("initialize failed: " + JSON.stringify(r.error).slice(0, 200));
    this.inited = this.child;
  }
  async tool(name, args, timeoutMs) {
    await this.ensureInit();
    const r = await this.call("tools/call", { name, arguments: args }, timeoutMs);
    if (r && r.error) throw new Error(`tools/call ${name} error: ${JSON.stringify(r.error).slice(0, 240)}`);
    let info = {};
    try { info = JSON.parse(r.result?.content?.[0]?.text || "{}"); } catch {}
    if (!info || typeof info !== "object") info = {};
    return info;
  }
  stop() { try { if (this.child) this.child.stdin.end(); } catch {} }
}

// ---------------------------------------------------------------- result merging
function readPartial(outDir) {
  const map = new Map();
  const file = path.join(outDir, "pages.partial.jsonl");
  if (!fs.existsSync(file)) return map;
  for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const m = JSON.parse(line);
      if (m && typeof m.requested_url === "string") map.set(m.requested_url, m);
    } catch { /* torn line from a hard kill: ignore */ }
  }
  return map;
}

function mergeResults(outDir, order, lastInfo) {
  // order: array of normalized requested_urls in original input order (from the first round job)
  const map = readPartial(outDir);
  const resPath = path.join(outDir, "results.json");
  let base = {};
  try { base = JSON.parse(fs.readFileSync(resPath, "utf8")); } catch {}
  const pages = [];
  const pending = [];
  for (let i = 0; i < order.length; i++) {
    const u = order[i];
    const m = map.get(u);
    if (m) {
      pages.push({ ...m, index: i });
      if (!m.ok && /deadline|circuit|timeout|request failed|socket|HTTP status 5\d\d|HTTP status 429/i.test(m.error || "")) pending.push(u);
    } else {
      pending.push(u);
    }
  }
  const okCount = pages.filter((p) => p.ok).length;
  const merged = {
    ...base,
    total: order.length,
    ok_count: okCount,
    failed_count: pages.length - okCount,
    total_bytes: pages.reduce((s, p) => s + (p.bytes || 0), 0),
    pages,
    pending_urls: pending,
    pending_count: pending.length,
    merged_by_driver: true,
    engine: lastInfo.engine || base.engine || "",
  };
  const tmp = resPath + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(merged, null, 2), "utf8");
  fs.renameSync(tmp, resPath);
  return merged;
}

// ---------------------------------------------------------------- chunk processing
async function harvestChunk(rpc, rpcIndex, slice, outDir, extra, part) {
  fs.mkdirSync(outDir, { recursive: true });
  const deadline = Number(extra.deadline_ms ?? DEFAULTS.deadline_ms);
  const callTimeout = Math.max(300000, deadline + 180000);

  let batch = slice;
  let round = 0;
  let order = null; // normalized URL order (set from round-1 job pages)
  let lastInfo = {};
  let totalOk = 0, totalFailed = 0, pending = [];

  // if an earlier run left a partial job without results.json, the engine resumes from pages.partial.jsonl
  const hadPartial = fs.existsSync(path.join(outDir, "pages.partial.jsonl"));

  while (batch.length > 0 && round < MAX_ROUNDS) {
    round++;
    const args = {
      urls: batch,
      output_dir: outDir,
      report: round === 1 && part === 1,
      ...DEFAULTS,
      ...extra,
      resume: true,
    };
    const t0 = Date.now();
    log(`${SUB} part ${part} round ${round} start urls=${batch.length}${round === 1 && hadPartial ? " (resume)" : ""}`);
    let info;
    try {
      info = await rpc.tool("webharvest_urls", args, callTimeout);
    } catch (e) {
      // engine died / timed out: restart and resume next round from pending
      log(`${SUB} part ${part} round ${round} engine error: ${String(e.message || e).slice(0, 160)} — restarting engine`);
      rpcIndex.failures = (rpcIndex.failures || 0) + 1;
      if (rpcIndex.failures > 12) { log(`${SUB} part ${part} too many engine failures, aborting chunk`); return { ok: 0, failed: batch.length, pending: batch, total: slice.length }; }
      await new Promise((r) => setTimeout(r, 1500));
      if (round === 1) order = null;
      // on a failed call nothing new was learned: retry the same batch, but never loop forever
      if (round >= MAX_ROUNDS) break;
      round--; // doesn't count as a data round, but the failure counter caps the loops
      continue;
    }
    lastInfo = info;
    if (round === 1) {
      order = (info.pages || []).map((p) => p.url);
      if (order.length !== slice.length) order = null; // fallback: derive from partial at merge time
    }
    const ok = Number(info.ok || 0);
    const pendingUrls = Array.isArray(info.pending_urls) ? info.pending_urls : [];
    log(`${SUB} part ${part} round ${round} done ok=${ok} resumed=${info.resumed_count || 0} failed=${info.failed} pending=${pendingUrls.length} ${Math.round((Date.now() - t0) / 1000)}s engine=${info.engine}`);
    if (round === 1) { totalOk = ok; totalFailed = Number(info.failed || 0); }
    else { totalOk += ok; }
    pending = pendingUrls;
    if (pending.length === 0) break;
    if (pending.length === batch.length && round > 1 && ok === 0) {
      // no progress at all this round: avoid burning rounds on a dead host
      log(`${SUB} part ${part} no progress on ${pending.length} pending URLs — stopping after round ${round}`);
      break;
    }
    batch = pending;
    await new Promise((r) => setTimeout(r, 400));
  }

  // merge all rounds into one results.json for this chunk
  if (order) {
    const merged = mergeResults(outDir, order, lastInfo);
    log(`${SUB} part ${part} merged ok=${merged.ok_count}/${merged.total} pending=${merged.pending_count} engine=${merged.engine}`);
    return { ok: merged.ok_count, failed: merged.failed_count, pending: merged.pending_urls || [], total: merged.total };
  }
  return { ok: totalOk, failed: totalFailed, pending, total: slice.length };
}

(async () => {
  const rpc = new Rpc(EXE);
  const rpcIndex = { failures: 0 };
  log(`driver v2 start urls=${urls.length} sub=${SUB} chunk=${CHUNK} exe=${path.basename(EXE)}`);
  let parts = 0;
  let sumOk = 0, sumFailed = 0, sumPending = 0, sumTotal = 0;
  for (let i = 0, part = 0; i < urls.length; i += CHUNK) {
    part++;
    parts++;
    const slice = urls.slice(i, i + CHUNK);
    const outDir = path.join(HARV, `${SUB}-p${part}`);
    const resPath = path.join(outDir, "results.json");
    if (fs.existsSync(resPath)) {
      // complete from an earlier run: skip; a results.json with pending URLs is resumed below
      try {
        const j = JSON.parse(fs.readFileSync(resPath, "utf8"));
        if (!j.pending_count) { log(`skip ${SUB}-p${part} (done ${j.ok_count}/${j.total})`); sumOk += j.ok_count || 0; sumTotal += j.total || slice.length; sumFailed += j.failed_count || 0; continue; }
      } catch { /* unreadable results.json: fall through and redo */ }
    }
    const r = await harvestChunk(rpc, rpcIndex, slice, outDir, EXTRA, part);
    sumOk += r.ok; sumFailed += r.failed; sumPending += (r.pending || []).length; sumTotal += r.total;
    // mark leftover work for the orchestrator / next run
    if (r.pending && r.pending.length) fs.writeFileSync(path.join(outDir, "pending.txt"), r.pending.join("\n") + "\n", "utf8");
    else { try { fs.unlinkSync(path.join(outDir, "pending.txt")); } catch {} }
  }
  log(`ALL DONE sub=${SUB} parts=${parts} total=${sumTotal} ok=${sumOk} failed=${sumFailed} pending=${sumPending}`);
  rpc.stop();
  setTimeout(() => process.exit(sumPending > 0 ? 3 : 0), 600);
})().catch((e) => { log("FATAL " + (e && e.stack ? e.stack : e)); process.exit(1); });
