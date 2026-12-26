'use strict';
/**
 * codeforge/autotune.cjs — automatic speed probe + worker-count decision.
 *
 * Runs at the start of every AI generation (MCP or CLI) unless the caller explicitly sets a worker count:
 *
 *   step 1  SINGLE   one small code request (default 64 output tokens) → per-stream tokens/sec + latency
 *   step 2  BURST 4  four parallel identical-size requests → aggregate tokens/sec, scaling vs single, errors
 *   step 3  BURST 8  eight parallel requests — only when burst 4 was healthy and still scaling
 *
 * Decision:
 *   - any 429 / failure at a burst level  → back off to half of that level (rate-limit safe) and stop probing
 *   - burst scaling < 1.3x over the previous level → saturation reached: keep the previous healthy level
 *   - every probed level healthy and still scaling → extrapolate x2 up to maxWorkers (default 16)
 *   - result = recommendedWorkers in [1, maxWorkers], plus estimated lines/sec and 100k-line projection
 *
 * The whole probe costs a handful of tiny requests (a few seconds) and is cached per client (memory) and per
 * workspace (`.forge/autotune.json`, TTL 30 min) so repeated MCP calls do not re-probe.
 */
const fs = require('fs');
const path = require('path');
const U = require('./util.cjs');

const PROBE_PROMPTS = [
  'Write a JavaScript function sum(a, b) that returns a + b. Reply with one short fenced js code block only.',
  'Write a JavaScript function isEven(n) that returns true for even numbers. Reply with one short fenced js code block only.',
  'Write a JavaScript function firstItem(list) that returns the first element or null. Reply with one short fenced js code block only.',
  'Write a JavaScript function clamp(n, min, max) . Reply with one short fenced js code block only.',
  'Write a JavaScript function titleCase(s) that capitalises each word. Reply with one short fenced js code block only.',
  'Write a JavaScript function lastItem(list) that returns the last element or null. Reply with one short fenced js code block only.',
  'Write a JavaScript function square(n) that returns n * n. Reply with one short fenced js code block only.',
  'Write a JavaScript function reverseString(s) . Reply with one short fenced js code block only.',
];
const TOKENS_PER_LINE = 16;
const NORMAL_CHUNK_LINES = 250;
const DEFAULT_TTL_MS = 30 * 60 * 1000;

function cachePath(root) { return path.join(path.resolve(root), '.forge', 'autotune.json'); }
function cacheKey(client, maxWorkers) { return `${client.config.provider}|${client.config.model}|${maxWorkers}`; }

function readCache(root, key, ttlMs) {
  if (!root) return null;
  try {
    const all = U.readJson(cachePath(root), null);
    const hit = all && all[key];
    if (hit && Date.now() - hit.ts < ttlMs) return hit.result;
  } catch { /* ignore */ }
  return null;
}
function writeCache(root, key, result) {
  if (!root) return;
  try {
    const file = cachePath(root);
    const all = U.readJson(file, {}) || {};
    all[key] = { ts: Date.now(), result };
    U.writeJson(file, all);
  } catch { /* cache failures never break generation */ }
}

async function burst(client, n, prompt, sampleTokens, timeoutMs, signal) {
  const t0 = Date.now();
  const calls = Array.from({ length: n }, () => client.chat({
    messages: [{ role: 'user', content: prompt }], maxTokens: sampleTokens, temperature: 0, retries: 0, timeoutMs, signal,
  }).then((r) => ({ ok: true, tokens: r.usage.completionTokens, ms: r.ms, model: r.model }))
    .catch((e) => ({ ok: false, kind: (e && e.kind) || 'error', error: String(e && e.message).slice(0, 200), ms: 0 })));
  const settled = await Promise.all(calls);
  const wallMs = Math.max(1, Date.now() - t0);
  const ok = settled.filter((r) => r.ok);
  const failed = settled.filter((r) => !r.ok);
  const tokens = ok.reduce((n, r) => n + (r.tokens || 0), 0);
  const rateLimited = failed.some((r) => r.kind === 'rate_limit');
  return {
    concurrency: n, ok: ok.length, failed: failed.length, rateLimited,
    errors: failed.slice(0, 3).map((r) => `${r.kind}:${(r.error || '').slice(0, 80)}`),
    tokens, wallMs, tokPerSec: Number((tokens / (wallMs / 1000)).toFixed(2)),
    avgCallMs: ok.length ? Math.round(ok.reduce((m, r) => m + r.ms, 0) / ok.length) : 0,
    model: ok.length ? ok[0].model : null,
  };
}

function clampWorkers(n, minWorkers, maxWorkers) { return Math.max(minWorkers, Math.min(maxWorkers, Math.round(Number(n) || 1))); }

function evaluate(levels, opts) {
  const minWorkers = opts.minWorkers; const maxWorkers = opts.maxWorkers;
  const single = levels[0];
  const singleTps = single.tokPerSec || 0.1;
  let recommended = 1; let saturated = false; let rateLimited = false; let stop = false;
  let lastHealthy = single; let prevTps = singleTps;
  for (let i = 1; i < levels.length && !stop; i++) {
    const lv = levels[i];
    if (lv.failed > 0 || lv.ok < lv.concurrency) {
      if (lv.rateLimited) rateLimited = true;
      // back off: half of the failing level (never above the last healthy level)
      recommended = clampWorkers(Math.max(1, Math.min(lastHealthy.concurrency, Math.floor(lv.concurrency / 2))), minWorkers, maxWorkers);
      if (lv.rateLimited) recommended = clampWorkers(Math.floor(lv.concurrency / 2), minWorkers, maxWorkers);
      stop = true;
      break;
    }
    const scaling = lv.tokPerSec / Math.max(0.01, prevTps);
    lv.scaling = Number(scaling.toFixed(2));
    if (scaling >= 1.3) { recommended = lv.concurrency; lastHealthy = lv; prevTps = lv.tokPerSec; }
    else { saturated = true; recommended = lastHealthy.concurrency; stop = true; }
  }
  if (!stop && lastHealthy.concurrency > 1) {
    // every probed level healthy and still scaling → extrapolate one doubling, bounded by maxWorkers
    recommended = Math.min(maxWorkers, lastHealthy.concurrency * 2);
  } else if (!stop) {
    recommended = lastHealthy.concurrency;
  }
  recommended = clampWorkers(recommended, minWorkers, maxWorkers);
  // estimated aggregate throughput at the recommended worker count
  const bestLevel = levels.slice(1).filter((l) => l.ok === l.concurrency && l.failed === 0).sort((a, b) => b.concurrency - a.concurrency)[0];
  let estTokensPerSec;
  if (bestLevel && recommended <= bestLevel.concurrency) {
    // linear interpolation between single stream and the measured level
    const linear = singleTps + (bestLevel.tokPerSec - singleTps) * ((recommended - 1) / Math.max(1, bestLevel.concurrency - 1));
    estTokensPerSec = Math.max(singleTps, linear);
  } else if (bestLevel) {
    // extrapolate: measured tok/s per worker at the best level × recommended
    const perWorker = bestLevel.tokPerSec / bestLevel.concurrency;
    estTokensPerSec = perWorker * recommended;
  } else {
    estTokensPerSec = singleTps * (1 + (recommended - 1) * 0.5);
  }
  const estParallelSpeedup = Number((estTokensPerSec / Math.max(0.01, singleTps)).toFixed(2));
  const estLinesPerSec = Number((estTokensPerSec / TOKENS_PER_LINE).toFixed(2));
  const normalSingleLinesPerSec = singleTps / TOKENS_PER_LINE;
  const normalSmallChunkTokPerSec = normalSingleLinesPerSec;
  const tenKMinutes = Number((100000 / Math.max(0.01, estLinesPerSec) / 60).toFixed(1));
  return {
    recommendedWorkers: recommended, saturated, rateLimited,
    estTokensPerSec: Number(estTokensPerSec.toFixed(1)),
    estLinesPerSec,
    estParallelSpeedup,
    normalAgent: {
      tokensPerLine: TOKENS_PER_LINE, normalChunkLines: NORMAL_CHUNK_LINES,
      singleStreamLinesPerSec: Number(normalSingleLinesPerSec.toFixed(2)),
      estSpeedupVsNormalSingle: estParallelSpeedup,
      est100kMinutesIfNormalSequential: Number((100000 / Math.max(0.01, normalSingleLinesPerSec) / 60).toFixed(1)),
      est100kMinutesWithPool: tenKMinutes,
    },
  };
}

/**
 * Probe the provider once and return a worker recommendation.
 * @param {object} client LLM client from src/llm.cjs
 * @param {object} [opts] { root?, maxWorkers?=16, minWorkers?=1, sampleTokens?=64, levels?=[4,8], timeoutMs?=30000, force?=false, ttlMs?=30min, signal?, onEvent? }
 */
async function probeAndTune(client, opts = {}) {
  const t0 = Date.now();
  const maxWorkers = U.clampInt(opts.maxWorkers, 1, 64, 16);
  const minWorkers = U.clampInt(opts.minWorkers, 1, Math.max(1, maxWorkers), 1);
  const sampleTokens = U.clampInt(opts.sampleTokens, 16, 512, 64);
  const timeoutMs = U.clampInt(opts.timeoutMs, 2000, 300000, 30000);
  const levels = (Array.isArray(opts.levels) ? opts.levels : [4, 8]).map((n) => U.clampInt(n, 2, 64, 4)).filter((n, i, a) => a.indexOf(n) === i).sort((a, b) => a - b);
  const ttlMs = opts.ttlMs === undefined ? DEFAULT_TTL_MS : Number(opts.ttlMs);
  const emit = opts.onEvent || (() => {});
  const force = !!opts.force || opts.ttlMs === 0;

  const key = cacheKey(client, maxWorkers);
  if (!force) {
    if (client.__autotune && client.__autotune.key === key && Date.now() - client.__autotune.ts < ttlMs) {
      return { ...client.__autotune.result, cached: true };
    }
    const fileHit = readCache(opts.root, key, ttlMs);
    if (fileHit) { client.__autotune = { key, ts: Date.now(), result: fileHit }; return { ...fileHit, cached: true }; }
  }

  const base = { provider: client.config.provider, model: client.config.model, fallbackModels: client.config.fallbackModels, sampleTokens, maxWorkers, minWorkers };
  let single;
  try {
    const r = await client.chat({ messages: [{ role: 'user', content: PROBE_PROMPTS[0] }], maxTokens: sampleTokens, temperature: 0, retries: 0, timeoutMs, signal: opts.signal });
    const tok = r.usage.completionTokens || Math.max(1, Math.round(r.textBytes / 4));
    const callMs = Math.max(1, r.callMs || r.ms);
    single = { concurrency: 1, ok: 1, failed: 0, rateLimited: false, errors: [], tokens: tok, wallMs: callMs, tokPerSec: Number((tok / (callMs / 1000)).toFixed(2)), avgCallMs: callMs, model: r.model, latencyMs: r.ms };
  } catch (e) {
    return { ok: false, ...base, error: String(e && e.message ? e.message : e).slice(0, 300), probeMs: Date.now() - t0, recommendedWorkers: 1, cached: false };
  }
  const allLevels = [single];
  emit({ type: 'probe', phase: 'single', tokPerSec: single.tokPerSec, ms: single.wallMs, model: single.model, tokens: single.tokens });
  if (maxWorkers > 1) {
    for (const n of levels) {
      if (n > maxWorkers) break;
      if (opts.signal && opts.signal.aborted) break;
      const lv = await burst(client, n, PROBE_PROMPTS[(n + levels.indexOf(n)) % PROBE_PROMPTS.length], sampleTokens, timeoutMs, opts.signal);
      lv.scaling = Number((lv.tokPerSec / Math.max(0.01, single.tokPerSec)).toFixed(2));
      allLevels.push(lv);
      emit({ type: 'probe', phase: 'burst', concurrency: n, ok: lv.ok, failed: lv.failed, tokPerSec: lv.tokPerSec, scaling: lv.scaling, rateLimited: lv.rateLimited, ms: lv.wallMs });
      if (lv.failed > 0 || lv.rateLimited) break;          // stop probing after a failure
      if (lv.scaling !== undefined && lv.scaling < 1.3 && n !== levels[0]) break; // saturation
    }
  }
  const decision = evaluate(allLevels, { minWorkers, maxWorkers });
  const probeMs = Date.now() - t0;
  const result = {
    ok: true, ...base, probeMs, cached: false,
    single: { tokPerSec: single.tokPerSec, latencyMs: single.latencyMs, callMs: single.wallMs, tokens: single.tokens, model: single.model },
    levels: allLevels.map((l) => ({ concurrency: l.concurrency, ok: l.ok, failed: l.failed, rateLimited: l.rateLimited, tokens: l.tokens, wallMs: l.wallMs, tokPerSec: l.tokPerSec, scaling: l.scaling === undefined ? null : l.scaling, avgCallMs: l.avgCallMs || 0 })),
    ...decision,
    probeCalls: allLevels.reduce((n, l) => n + (l.concurrency || 1), 0),
    probeTokens: allLevels.reduce((n, l) => n + (l.tokens || 0), 0),
  };
  client.__autotune = { key, ts: Date.now(), result };
  writeCache(opts.root, key, result);
  return result;
}

/** Compact single-line summary for logs/CLI. */
function formatTune(t) {
  if (!t || !t.ok) return `auto-tune: unavailable (${t && t.error ? t.error.slice(0, 80) : 'no result'})`;
  const lv = (t.levels || []).map((l) => `c${l.concurrency}:${l.tokPerSec}t/s${l.failed ? '(fail' + l.failed + ')' : ''}`).join(' ');
  return `auto-tune: ${t.single.tokPerSec} tok/s single · ${lv} → workers ${t.recommendedWorkers} · est ${t.estLinesPerSec} lines/s · ${t.estParallelSpeedup}x parallel${t.rateLimited ? ' · RATE-LIMIT detected' : ''}${t.cached ? ' · cached' : ''} (${t.probeMs} ms, ${t.probeCalls} probe calls)`;
}

module.exports = { probeAndTune, evaluate, formatTune, TOKENS_PER_LINE, NORMAL_CHUNK_LINES, PROBE_PROMPTS };
