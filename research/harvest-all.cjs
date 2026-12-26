// Harvest orchestrator v2 — runs a manifest of chunks through harvest-driver.cjs, survives restarts.
//
// Usage: node harvest-all.cjs <manifest.json> [--only sub1,sub2]
// Manifest: [{"urls":"rel-12.txt","sub":"rel12","extra":{...}}, ...]
//
// - lock file (harvest-all.lock) prevents a second copy from running at the same time
// - state file (harvest-all.state.json) records finished / failed chunks
// - every chunk is resumable: re-running this script skips completed chunks and resumes partial ones
const { spawn } = require("child_process");
const fs = require("fs");
const path = require("path");

const ROOT = __dirname;
const LOG = path.join(ROOT, "harvest-all.log");
const LOCK = path.join(ROOT, "harvest-all.lock");
const STATE = path.join(ROOT, "harvest-all.state.json");
const log = (s) => {
  const l = `[${new Date().toISOString().replace("T", " ").slice(0, 19)}] ${s}`;
  try { fs.appendFileSync(LOG, l + "\n"); } catch {}
  console.log(l);
};

const manifestPath = process.argv[2];
if (!manifestPath) { console.error("usage: node harvest-all.cjs <manifest.json> [--only a,b]"); process.exit(2); }
const onlyArg = process.argv.indexOf("--only");
const only = onlyArg > 0 && process.argv[onlyArg + 1] ? new Set(process.argv[onlyArg + 1].split(",")) : null;
const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));

function pidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

// ---- lock
if (fs.existsSync(LOCK)) {
  const old = Number(fs.readFileSync(LOCK, "utf8").trim());
  if (old && old !== process.pid && pidAlive(old)) { log(`another orchestrator is running (pid ${old}) — exiting`); process.exit(0); }
}
fs.writeFileSync(LOCK, String(process.pid), "utf8");
const releaseLock = () => { try { if (Number(fs.readFileSync(LOCK, "utf8").trim()) === process.pid) fs.unlinkSync(LOCK); } catch {} };
process.on("exit", releaseLock);

function runDriver(job) {
  return new Promise((resolve) => {
    const args = [path.join(ROOT, "harvest-driver.cjs"), job.urls, job.sub, String(job.chunk || 150), JSON.stringify(job.extra || {})];
    const child = spawn(process.execPath, args, { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    let tail = "";
    child.stdout.on("data", (d) => { const s = d.toString(); tail = (tail + s).slice(-2000); });
    child.stderr.on("data", (d) => { tail = (tail + d.toString()).slice(-2000); });
    child.on("exit", (code) => resolve({ code: code ?? -1, tail }));
  });
}

(async () => {
  let state = {};
  try { state = JSON.parse(fs.readFileSync(STATE, "utf8")); } catch { state = { chunks: {} }; }
  if (!state.chunks) state.chunks = {};
  let failed = 0;
  for (const job of manifest) {
    if (only && !only.has(job.sub)) continue;
    const outDir = path.join(ROOT, "harvest", `${job.sub}-p1`);
    // finished chunk: results.json present with no pending URLs
    try {
      const j = JSON.parse(fs.readFileSync(path.join(outDir, "results.json"), "utf8"));
      if (!j.pending_count) {
        state.chunks[job.sub] = { status: "done", ok: j.ok_count, total: j.total, at: new Date().toISOString() };
        fs.writeFileSync(STATE, JSON.stringify(state, null, 1));
        log(`skip ${job.sub} (done ${j.ok_count}/${j.total})`);
        continue;
      }
    } catch { /* not finished */ }
    log(`run  ${job.sub} (${job.urls})`);
    state.chunks[job.sub] = { status: "running", at: new Date().toISOString() };
    fs.writeFileSync(STATE, JSON.stringify(state, null, 1));
    const r = await runDriver(job);
    const done = r.code === 0;
    if (!done) failed++;
    let ok = null, total = null, pending = null;
    try {
      const j = JSON.parse(fs.readFileSync(path.join(outDir, "results.json"), "utf8"));
      ok = j.ok_count; total = j.total; pending = j.pending_count ?? 0;
    } catch {}
    state.chunks[job.sub] = { status: done ? "done" : `exit_${r.code}`, ok, total, pending, at: new Date().toISOString() };
    fs.writeFileSync(STATE, JSON.stringify(state, null, 1));
    log(`end  ${job.sub} exit=${r.code} ok=${ok} total=${total} pending=${pending}`);
  }
  log(`ORCHESTRATOR DONE failed=${failed}`);
  process.exit(failed ? 1 : 0);
})();
