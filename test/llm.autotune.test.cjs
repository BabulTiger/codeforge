'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const ROOT = path.join(__dirname, '..');
const LLM = require(path.join(ROOT, 'src', 'llm.cjs'));
const TA = require(path.join(ROOT, 'src', 'autotune.cjs'));
const { createMockServer } = require('./helpers/mock-llm.cjs');

function tmp(t) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-llm-'));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
}

/* ================================================================== llm config */
test('llm: resolveConfig resolves provider, key, model, fallbacks from opts + env', () => {
  const env = { NVIDIA_API_KEY: 'nv-test-key-1234567890' };
  const c = LLM.resolveConfig({}, env);
  assert.equal(c.provider, 'nvidia');
  assert.equal(c.baseUrl, 'https://integrate.api.nvidia.com/v1');
  assert.equal(c.apiKey, 'nv-test-key-1234567890');
  assert.equal(c.model, 'nvidia/nemotron-3.5-super-vl-120b-a12b');
  assert.deepEqual(c.fallbackModels, ['nvidia/nemotron-3.5-lightning-30b-a3b', 'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning']);
  assert.equal(c.disableThinking, true);
  assert.equal(c.maxOutputTokens, 16000);

  const envCustom = { NVIDIA_API_KEY: 'nv-key', CODEFORGE_AI_MODEL: 'm1', CODEFORGE_AI_FALLBACK_MODELS: 'm2, m3', CODEFORGE_AI_MAX_TOKENS: '900' };
  const c2 = LLM.resolveConfig({ model: 'x1', maxOutputTokens: 8000, temperature: 0.5, timeoutMs: 5000 }, envCustom);
  assert.equal(c2.model, 'x1');
  assert.equal(c2.maxOutputTokens, 8000);
  assert.equal(c2.temperature, 0.5);
  assert.equal(c2.timeoutMs, 5000);

  assert.throws(() => LLM.resolveConfig({}, {}), /no AI provider configured/);
  assert.throws(() => LLM.resolveConfig({ provider: 'nope' }, {}), /unknown provider: nope/);
  assert.throws(() => LLM.resolveConfig({ provider: 'openai', model: 'gpt-test' }, {}), /needs an API key/);
  const customNoKey = LLM.resolveConfig({ provider: 'custom', baseUrl: 'http://x/v1', model: 'm' }, {});
  assert.equal(customNoKey.apiKey, '');
  const custom = LLM.resolveConfig({ provider: 'custom', baseUrl: 'http://localhost:9/v1/', apiKey: 'k', model: 'm' }, {});
  assert.equal(custom.baseUrl, 'http://localhost:9/v1');
  assert.equal(LLM.detectProvider({ OPENROUTER_API_KEY: 'k' }).id, 'openrouter');
  assert.equal(LLM.detectProvider({ CODEFORGE_AI_PROVIDER: 'deepseek' }).id, 'deepseek');
  assert.equal(LLM.detectProvider({}), null);
  assert.equal(LLM.maskSecret('nvapi-1234567890abcdef'), '••••cdef');
  assert.equal(LLM.maskSecret(''), '(none)');
});

test('llm: parseJsonLoose handles fences, prose, arrays and garbage', () => {
  assert.deepEqual(LLM.parseJsonLoose('{"a":1}'), { ok: true, value: { a: 1 } });
  assert.deepEqual(LLM.parseJsonLoose('```json\n{"files":{"a.js":"x"}}\n```').value, { files: { 'a.js': 'x' } });
  assert.deepEqual(LLM.parseJsonLoose('Here is the result: {"ok":true,"n":[1,2]} — done').value, { ok: true, n: [1, 2] });
  assert.deepEqual(LLM.parseJsonLoose('prefix [1, {"x":"}"}] suffix').value, [1, { x: '}' }]);
  assert.equal(LLM.parseJsonLoose('no json here').ok, false);
  assert.equal(LLM.parseJsonLoose('').ok, false);
});

/* ================================================================== llm client against mock server */
test('llm: chat sends nvidia request shape (thinking off) and returns text + usage', async (t) => {
  const srv = await createMockServer(() => ({ content: 'PONG', completionTokens: 3 }));
  t.after(() => srv.close());
  const client = LLM.createClient({ provider: 'nvidia', baseUrl: srv.url, apiKey: 'k', model: 'primary-model', fallbackModels: ['backup-model'], retries: 0, backoffMs: 50 });
  const r = await client.chat({ messages: [{ role: 'user', content: 'hi' }], maxTokens: 64, temperature: 0 });
  assert.equal(r.ok, true);
  assert.equal(r.text, 'PONG');
  assert.equal(r.model, 'primary-model');
  assert.equal(r.finishReason, 'stop');
  assert.equal(r.usage.completionTokens, 3);
  const call = srv.calls[0];
  assert.equal(call.model, 'primary-model');
  assert.equal(call.maxTokens, 64);
  assert.equal(call.body.chat_template_kwargs.enable_thinking, false);
  assert.equal(client.stats.ok, 1);
  assert.equal(client.stats.tokensOut, 3);
});

test('llm: retries 500 and 429 then succeeds; honours retry-after', async (t) => {
  let n = 0;
  const srv = await createMockServer(() => {
    n++;
    if (n === 1) return { status: 500, error: 'boom' };
    if (n === 2) return { status: 429, error: 'slow down', headers: { 'retry-after': '0' } };
    return { content: 'done', completionTokens: 2 };
  });
  t.after(() => srv.close());
  const client = LLM.createClient({ provider: 'custom', baseUrl: srv.url, apiKey: 'k', model: 'm', retries: 3, backoffMs: 30 });
  const r = await client.chat({ messages: [{ role: 'user', content: 'x' }], maxTokens: 32 });
  assert.equal(r.text, 'done');
  assert.ok(r.attempts >= 3);
  assert.ok(client.stats.retries >= 2);
  assert.equal(client.stats.failed, 0);
});

test('llm: model-level failure (404/DEGRADED) switches to the fallback model immediately', async (t) => {
  const srv = await createMockServer((ctx) => {
    if (ctx.model === 'primary') return { status: 404, error: 'model not found' };
    if (ctx.model === 'second') return { status: 400, rawBody: JSON.stringify({ error: 'DEGRADED function cannot be invoked' }) };
    return { content: 'from-third', completionTokens: 2 };
  });
  t.after(() => srv.close());
  const client = LLM.createClient({ provider: 'custom', baseUrl: srv.url, apiKey: 'k', model: 'primary', fallbackModels: ['second', 'third'], retries: 1, backoffMs: 20 });
  const r = await client.chat({ messages: [{ role: 'user', content: 'x' }], maxTokens: 32 });
  assert.equal(r.text, 'from-third');
  assert.equal(r.model, 'third');
  assert.equal(r.modelSwitched, true);
  assert.equal(srv.calls.length, 3, 'one attempt per model, no retries on model-level errors');
  assert.ok(client.stats.modelSwitches >= 2);
});

test('llm: timeouts and empty (reasoning-only) answers are retried then fail loudly', async (t) => {
  let emptyOnce = 0;
  const srv = await createMockServer((ctx) => {
    if (ctx.userText.includes('slow')) return { delayMs: 400, content: 'late', completionTokens: 1 };
    if (ctx.userText.includes('empty one') && emptyOnce++ < 1) return { contentNull: true, completionTokens: 10 };
    return { content: 'ok-answer', completionTokens: 2 };
  });
  t.after(() => srv.close());
  const client = LLM.createClient({ provider: 'custom', baseUrl: srv.url, apiKey: 'k', model: 'm', retries: 0, timeoutMs: 120, backoffMs: 20 });
  await assert.rejects(() => client.chat({ messages: [{ role: 'user', content: 'slow please' }], maxTokens: 16 }), /chat failed after 1 attempt/);
  const retryClient = LLM.createClient({ provider: 'custom', baseUrl: srv.url, apiKey: 'k', model: 'm', retries: 1, backoffMs: 20 });
  const emptyRetry = await retryClient.chat({ messages: [{ role: 'user', content: 'empty one' }], maxTokens: 16 });
  assert.equal(emptyRetry.text, 'ok-answer');
  assert.equal(emptyRetry.attempts, 2, 'reasoning-only answer retried once');
  assert.ok(retryClient.stats.retries >= 1);
  const slowOk = LLM.createClient({ provider: 'custom', baseUrl: srv.url, apiKey: 'k', model: 'm', retries: 0, timeoutMs: 1500 });
  const r = await slowOk.chat({ messages: [{ role: 'user', content: 'slow please' }], maxTokens: 16 });
  assert.equal(r.text, 'late');
});

test('llm: safety 422 retries once then moves to next model; chatJSON retries on non-JSON', async (t) => {
  const srv = await createMockServer((ctx) => {
    if (ctx.messages.some((m) => m.role === 'user' && /JSON please|valid JSON/i.test(String(m.content || '')))) {
      if (ctx.assistantHistory === 0) return { content: 'not json at all', completionTokens: 3 };
      return { content: '{"value": 42}', completionTokens: 4 };
    }
    if (ctx.model === 'safe-a') return { status: 422, rawBody: JSON.stringify({ error: 'input rejected by content safety screening' }) };
    return { content: 'from-safe-b', completionTokens: 2 };
  });
  t.after(() => srv.close());
  const client = LLM.createClient({ provider: 'custom', baseUrl: srv.url, apiKey: 'k', model: 'safe-a', fallbackModels: ['safe-b'], retries: 1, backoffMs: 20 });
  const r = await client.chat({ messages: [{ role: 'user', content: 'hello' }], maxTokens: 16 });
  assert.equal(r.text, 'from-safe-b');
  assert.equal(r.model, 'safe-b');
  const j = await client.chatJSON({ messages: [{ role: 'user', content: 'JSON please' }], maxTokens: 32 });
  assert.deepEqual(j.value, { value: 42 });
});

/* ================================================================== autotune */
test('autotune: healthy scaling → recommends extrapolated workers (up to maxWorkers) and estimates speedup', async (t) => {
  // every call takes ~80ms and returns 64 tokens → aggregate throughput scales with concurrency
  const srv = await createMockServer(() => ({ delayMs: 80, content: 'x'.repeat(256), completionTokens: 64 }));
  t.after(() => srv.close());
  const client = LLM.createClient({ provider: 'custom', baseUrl: srv.url, apiKey: 'k', model: 'm', retries: 0 });
  const root = tmp(t);
  const tune = await TA.probeAndTune(client, { root, maxWorkers: 16, sampleTokens: 64, levels: [4, 8] });
  assert.equal(tune.ok, true);
  assert.equal(tune.levels.length, 3);
  assert.equal(tune.levels[1].concurrency, 4);
  assert.equal(tune.levels[1].ok, 4);
  assert.equal(tune.levels[2].concurrency, 8);
  assert.equal(tune.levels[2].ok, 8);
  assert.equal(tune.recommendedWorkers, 16, 'scaling at 8 → extrapolate to 16');
  assert.equal(tune.saturated, false);
  assert.equal(tune.rateLimited, false);
  assert.ok(tune.estParallelSpeedup > 4, `speedup ${tune.estParallelSpeedup}`);
  assert.ok(tune.estLinesPerSec > 0);
  assert.ok(tune.probeCalls === 1 + 4 + 8);
  assert.ok(tune.probeMs >= 150);
  // cache: second call on the same client makes no new requests
  const callsBefore = srv.calls.length;
  const again = await TA.probeAndTune(client, { root, maxWorkers: 16 });
  assert.equal(again.cached, true);
  assert.equal(again.recommendedWorkers, 16);
  assert.equal(srv.calls.length, callsBefore, 'cached probe must not call the provider');
});

test('autotune: rate limit (429) on the burst → backs off to half and marks rateLimited', async (t) => {
  const srv = await createMockServer((ctx) => {
    if (ctx.concurrent >= 3) return { status: 429, error: 'too many requests' };
    return { delayMs: 40, content: 'x'.repeat(200), completionTokens: 50 };
  });
  t.after(() => srv.close());
  const client = LLM.createClient({ provider: 'custom', baseUrl: srv.url, apiKey: 'k', model: 'm', retries: 0 });
  const tune = await TA.probeAndTune(client, { root: tmp(t), maxWorkers: 16 });
  assert.equal(tune.ok, true);
  assert.equal(tune.rateLimited, true);
  assert.equal(tune.recommendedWorkers, 2, 'half of the failing burst level (4)');
  assert.ok(tune.levels[1].failed >= 1);
});

test('autotune: saturation (no throughput gain as concurrency grows) → stops scaling and keeps the healthy level', async (t) => {
  // responses get slower as concurrency grows → aggregate throughput stays flat → saturated
  const srv = await createMockServer((ctx) => ({ delayMs: 200 * Math.max(1, ctx.concurrent), content: 'x'.repeat(200), completionTokens: 50 }));
  t.after(() => srv.close());
  const client = LLM.createClient({ provider: 'custom', baseUrl: srv.url, apiKey: 'k', model: 'm', retries: 0 });
  const tune = await TA.probeAndTune(client, { root: tmp(t), maxWorkers: 16 });
  assert.equal(tune.ok, true);
  assert.equal(tune.saturated, true);
  assert.ok(tune.recommendedWorkers < 16, `saturated pool must not extrapolate to maxWorkers (got ${tune.recommendedWorkers})`);
  assert.ok(tune.recommendedWorkers >= 1 && tune.recommendedWorkers <= 4);
  assert.equal(tune.levels.length, 3, 'probe ran single + burst 4 + burst 8');
  // evaluate(): saturation at burst 4 stops before burst 8 (decision table)
  const d = TA.evaluate([{ concurrency: 1, ok: 1, failed: 0, tokPerSec: 50 }, { concurrency: 4, ok: 4, failed: 0, tokPerSec: 58 }], { minWorkers: 1, maxWorkers: 16 });
  assert.equal(d.saturated, true);
  assert.equal(d.recommendedWorkers, 1);
});

test('autotune: probe failure returns ok:false with safe worker count 1', async (t) => {
  const srv = await createMockServer(() => ({ status: 500, error: 'down' }));
  t.after(() => srv.close());
  const client = LLM.createClient({ provider: 'custom', baseUrl: srv.url, apiKey: 'k', model: 'm', retries: 0 });
  const tune = await TA.probeAndTune(client, { root: tmp(t), maxWorkers: 16 });
  assert.equal(tune.ok, false);
  assert.equal(tune.recommendedWorkers, 1);
  assert.ok(/chat failed/.test(tune.error));
});

test('autotune: evaluate() decision table + formatTune summary', () => {
  const single = (tps) => ({ concurrency: 1, ok: 1, failed: 0, tokPerSec: tps });
  // burst failure without rate limit → back off to last healthy level
  const a = TA.evaluate([single(50), { concurrency: 4, ok: 3, failed: 1, tokPerSec: 120, rateLimited: false }], { minWorkers: 1, maxWorkers: 16 });
  assert.equal(a.recommendedWorkers, 1);
  // healthy 4 but saturation at 8 → keep 4
  const b = TA.evaluate([single(50), { concurrency: 4, ok: 4, failed: 0, tokPerSec: 180 }, { concurrency: 8, ok: 8, failed: 0, tokPerSec: 190 }], { minWorkers: 1, maxWorkers: 16 });
  assert.equal(b.recommendedWorkers, 4);
  assert.equal(b.saturated, true);
  // cap by maxWorkers
  const c = TA.evaluate([single(50), { concurrency: 4, ok: 4, failed: 0, tokPerSec: 190 }, { concurrency: 8, ok: 8, failed: 0, tokPerSec: 360 }], { minWorkers: 1, maxWorkers: 12 });
  assert.equal(c.recommendedWorkers, 12);
  const line = TA.formatTune({ ok: true, single: { tokPerSec: 50 }, levels: [{ concurrency: 1, tokPerSec: 50 }, { concurrency: 4, tokPerSec: 190, failed: 0 }], recommendedWorkers: 8, estLinesPerSec: 20, estParallelSpeedup: 5.2, rateLimited: false, cached: false, probeMs: 900, probeCalls: 5 });
  assert.match(line, /workers 8/);
  assert.match(line, /auto-tune/);
  assert.match(TA.formatTune({ ok: false, error: 'down' }), /unavailable/);
});
