'use strict';
/**
 * codeforge/llm.cjs — OpenAI-compatible chat client for the parallel AI codegen engine.
 *
 * Design goals:
 *   - zero dependencies (global fetch + AbortSignal.timeout / AbortSignal.any);
 *   - provider presets (nvidia, openrouter, openai, deepseek, groq, ollama, lmstudio, custom) resolved
 *     from explicit options → environment variables → preset order; secrets are never logged;
 *   - robust delivery: per-request timeout, retries on 429/5xx/network with exponential backoff and
 *     Retry-After support, automatic fallback across a model chain on model-level failures
 *     (404 / 410 / "degraded" / "unsupported" / "end of life"), content-safety retry handling;
 *   - "thinking off" by default for NVIDIA NIM models (chat_template_kwargs.enable_thinking=false) so
 *     the whole token budget goes to code instead of hidden reasoning;
 *   - aggregate usage stats for the orchestrator (tokens, calls, retries, model switches).
 */
const U = require('./util.cjs');

const PRESETS = {
  nvidia: {
    id: 'nvidia', label: 'NVIDIA NIM', baseUrl: 'https://integrate.api.nvidia.com/v1',
    apiKeyEnv: ['NVIDIA_API_KEY', 'CODEFORGE_AI_API_KEY'], apiKeyOptional: false,
    defaultModel: 'nvidia/nemotron-3.5-super-vl-120b-a12b',
    fallbackModels: ['nvidia/nemotron-3.5-lightning-30b-a3b', 'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning'],
    disableThinking: true,
  },
  openrouter: {
    id: 'openrouter', label: 'OpenRouter', baseUrl: 'https://openrouter.ai/api/v1',
    apiKeyEnv: ['OPENROUTER_API_KEY', 'CODEFORGE_AI_API_KEY'], apiKeyOptional: false,
    defaultModel: 'nvidia/nemotron-3.5-super-vl:free', fallbackModels: [], disableThinking: false,
  },
  openai: {
    id: 'openai', label: 'OpenAI', baseUrl: 'https://api.openai.com/v1',
    apiKeyEnv: ['OPENAI_API_KEY', 'CODEFORGE_AI_API_KEY'], apiKeyOptional: false,
    defaultModel: 'gpt-4o-mini', fallbackModels: [], disableThinking: false,
  },
  deepseek: {
    id: 'deepseek', label: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1',
    apiKeyEnv: ['DEEPSEEK_API_KEY', 'CODEFORGE_AI_API_KEY'], apiKeyOptional: false,
    defaultModel: 'deepseek-chat', fallbackModels: [], disableThinking: false,
  },
  groq: {
    id: 'groq', label: 'Groq', baseUrl: 'https://api.groq.com/openai/v1',
    apiKeyEnv: ['GROQ_API_KEY', 'CODEFORGE_AI_API_KEY'], apiKeyOptional: false,
    defaultModel: 'llama-3.3-70b-versatile', fallbackModels: [], disableThinking: false,
  },
  ollama: {
    id: 'ollama', label: 'Ollama', baseUrl: 'http://127.0.0.1:11434/v1',
    apiKeyEnv: ['OLLAMA_API_KEY', 'CODEFORGE_AI_API_KEY'], apiKeyOptional: true,
    defaultModel: 'llama3.1', fallbackModels: [], disableThinking: false,
  },
  lmstudio: {
    id: 'lmstudio', label: 'LM Studio', baseUrl: 'http://127.0.0.1:1234/v1',
    apiKeyEnv: ['CODEFORGE_AI_API_KEY'], apiKeyOptional: true,
    defaultModel: 'local-model', fallbackModels: [], disableThinking: false,
  },
  custom: {
    id: 'custom', label: 'Custom OpenAI-compatible', baseUrl: '',
    apiKeyEnv: ['CODEFORGE_AI_API_KEY'], apiKeyOptional: true,
    defaultModel: '', fallbackModels: [], disableThinking: false,
  },
};

const PRESET_ORDER = ['nvidia', 'openrouter', 'openai', 'deepseek', 'groq', 'ollama', 'lmstudio'];
const DEFAULT_MAX_OUTPUT_TOKENS = 16000;

function maskSecret(secret) {
  const s = String(secret || '');
  if (!s) return '(none)';
  if (s.length <= 8) return '••••';
  return '••••' + s.slice(-4);
}

function firstEnv(env, keys) {
  for (const k of keys || []) if (env && env[k] && String(env[k]).trim()) return { name: k, value: String(env[k]).trim() };
  return null;
}

/** Which provider would resolveConfig() pick with this environment? (no network) */
function detectProvider(env = process.env) {
  const forced = env.CODEFORGE_AI_PROVIDER && String(env.CODEFORGE_AI_PROVIDER).trim().toLowerCase();
  if (forced) return PRESETS[forced] || PRESETS.custom;
  if (env.CODEFORGE_AI_BASE_URL) return PRESETS.custom;
  for (const id of PRESET_ORDER) {
    const p = PRESETS[id];
    if (firstEnv(env, p.apiKeyEnv)) return p;
  }
  return null;
}

/** Resolve a full client configuration. Explicit opts win over environment. */
function resolveConfig(opts = {}, env = process.env) {
  let providerId = String(opts.provider || env.CODEFORGE_AI_PROVIDER || '').trim().toLowerCase();
  let preset;
  if (providerId) {
    preset = PRESETS[providerId];
    if (!preset) throw new Error(`unknown provider: ${providerId}. Known: ${Object.keys(PRESETS).join(', ')}`);
  } else {
    preset = detectProvider(env);
    if (!preset) {
      if (opts.baseUrl || env.CODEFORGE_AI_BASE_URL) preset = PRESETS.custom;
      else throw new Error('no AI provider configured: set CODEFORGE_AI_PROVIDER + CODEFORGE_AI_API_KEY (or a provider key such as NVIDIA_API_KEY / OPENAI_API_KEY / OPENROUTER_API_KEY), or pass { baseUrl, apiKey, model }');
    }
  }
  const baseUrl = String(opts.baseUrl || env.CODEFORGE_AI_BASE_URL || preset.baseUrl || '').replace(/\/+$/, '');
  if (!baseUrl) throw new Error(`provider ${preset.id} needs a baseUrl (set CODEFORGE_AI_BASE_URL or opts.baseUrl)`);
  const envKey = firstEnv(env, preset.apiKeyEnv);
  const apiKey = opts.apiKey || (envKey && envKey.value) || env.CODEFORGE_AI_API_KEY || '';
  if (!apiKey && !preset.apiKeyOptional && !opts.allowNoKey) throw new Error(`provider ${preset.id} needs an API key (env ${preset.apiKeyEnv.join(' or ')})`);
  const model = String(opts.model || env.CODEFORGE_AI_MODEL || preset.defaultModel || '').trim();
  if (!model) throw new Error(`provider ${preset.id} needs a model (opts.model or CODEFORGE_AI_MODEL)`);
  const envFallbacks = env.CODEFORGE_AI_FALLBACK_MODELS ? String(env.CODEFORGE_AI_FALLBACK_MODELS).split(',').map((s) => s.trim()).filter(Boolean) : null;
  const fallbackModels = (Array.isArray(opts.fallbackModels) ? opts.fallbackModels : envFallbacks || preset.fallbackModels || []).filter((m) => m && m !== model);
  return {
    provider: preset.id, label: preset.label, baseUrl, apiKey, model, fallbackModels,
    maxTokens: U.clampInt(opts.maxTokens, 64, DEFAULT_MAX_OUTPUT_TOKENS, 4000),
    maxOutputTokens: U.clampInt(opts.maxOutputTokens, 256, DEFAULT_MAX_OUTPUT_TOKENS, DEFAULT_MAX_OUTPUT_TOKENS),
    temperature: opts.temperature === undefined ? 0.2 : Number(opts.temperature),
    timeoutMs: U.clampInt(opts.timeoutMs, 50, 1800000, 180000),
    retries: U.clampInt(opts.retries, 0, 8, 2),
    backoffMs: U.clampInt(opts.backoffMs, 50, 60000, 800),
    disableThinking: opts.thinking === true ? false : !!preset.disableThinking,
    jsonMode: opts.jsonMode !== false && preset.id !== 'nvidia' ? { type: 'json_object' } : undefined,
    headers: opts.headers || {},
    allowNoKey: !!opts.allowNoKey,
  };
}

function parseJsonLoose(text) {
  const raw = String(text || '').trim();
  if (!raw) return { ok: false, error: 'empty response' };
  const candidates = [raw];
  const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(raw);
  if (fence) candidates.push(fence[1].trim());
  for (const cand of candidates) {
    try { return { ok: true, value: JSON.parse(cand) }; } catch { /* try next */ }
  }
  // brace scan (respects strings/escapes) for the first complete JSON object or array
  for (const base of candidates) {
    const startObj = base.indexOf('{'); const startArr = base.indexOf('[');
    let start = -1;
    if (startObj >= 0 && (startArr < 0 || startObj < startArr)) start = startObj;
    else if (startArr >= 0) start = startArr;
    if (start < 0) continue;
    const open = base[start]; const close = open === '{' ? '}' : ']';
    let depth = 0; let inStr = false; let esc = false;
    for (let i = start; i < base.length; i++) {
      const ch = base[i];
      if (inStr) { if (esc) esc = false; else if (ch === '\\') esc = true; else if (ch === '"') inStr = false; continue; }
      if (ch === '"') { inStr = true; continue; }
      if (ch === open) depth++;
      else if (ch === close) { depth--; if (depth === 0) { try { return { ok: true, value: JSON.parse(base.slice(start, i + 1)) }; } catch { break; } } }
    }
  }
  return { ok: false, error: 'no parseable JSON found' };
}

function isModelLevelError(status, bodyText) {
  if (status === 404 || status === 410) return true;
  const t = String(bodyText || '').toLowerCase();
  if (/end[- ]of[- ]life|eol|deprecated|decommission/.test(t)) return true;
  if (/degraded/.test(t)) return true;
  if (/model.*(not found|does not exist|unavailable|removed|invalid)/.test(t)) return true;
  if (/unsupported (parameter|model|value)/.test(t) && /model|parameter/.test(t)) return true;
  return false;
}

function isSafetyError(status, bodyText) {
  const t = String(bodyText || '').toLowerCase();
  return /safety|content filter|moderation|flagged/.test(t) && (status === 422 || status === 400 || status === 503);
}

/**
 * Create a chat client.
 * @returns {{config:object, stats:object, chat:Function, chatJSON:Function, models:string[]}}
 */
function createClient(opts = {}, env = process.env) {
  const config = opts.config && opts.config.baseUrl ? opts.config : resolveConfig(opts, env);
  const models = [config.model, ...config.fallbackModels];
  const stats = { calls: 0, ok: 0, failed: 0, retries: 0, modelSwitches: 0, safetyRetries: 0, tokensIn: 0, tokensOut: 0, msTotal: 0, byModel: {} };
  const fetchImpl = opts.fetch || fetch;

  function recordModel(model, ok, usage) {
    const m = stats.byModel[model] || (stats.byModel[model] = { calls: 0, ok: 0, failed: 0, tokensOut: 0 });
    m.calls++; if (ok) m.ok++; else m.failed++;
    if (usage && usage.completionTokens) m.tokensOut += usage.completionTokens;
  }

  async function requestOnce(modelName, payload, timeoutMs, externalSignal) {
    const url = config.baseUrl + '/chat/completions';
    const headers = { 'content-type': 'application/json', ...config.headers };
    if (config.apiKey) headers.authorization = 'Bearer ' + config.apiKey;
    const body = { model: modelName, messages: payload.messages, max_tokens: payload.maxTokens, temperature: payload.temperature };
    if (payload.json && config.jsonMode) body.response_format = config.jsonMode;
    if (config.disableThinking && payload.thinking !== true) body.chat_template_kwargs = { enable_thinking: false };
    if (payload.extra) Object.assign(body, payload.extra);
    const signals = [AbortSignal.timeout(timeoutMs)];
    if (externalSignal) signals.push(externalSignal);
    const signal = signals.length > 1 && typeof AbortSignal.any === 'function' ? AbortSignal.any(signals) : signals[0];
    const t0 = Date.now();
    let res; let text = '';
    try {
      res = await fetchImpl(url, { method: 'POST', headers, body: JSON.stringify(body), signal });
      text = await res.text();
    } catch (e) {
      const isAbort = e && (e.name === 'AbortError' || e.name === 'TimeoutError');
      const isExternal = externalSignal && externalSignal.aborted;
      return { ok: false, kind: isExternal ? 'aborted' : (isAbort ? 'timeout' : 'network'), error: isAbort ? `timeout after ${timeoutMs}ms` : String(e && e.message ? e.message : e), ms: Date.now() - t0 };
    }
    const ms = Date.now() - t0;
    let data = null; try { data = JSON.parse(text); } catch { /* non-json body */ }
    if (res.status === 200 && data && data.choices && data.choices[0]) {
      const choice = data.choices[0];
      const message = choice.message || {};
      const content = typeof message.content === 'string' ? message.content : '';
      const usage = data.usage ? { promptTokens: data.usage.prompt_tokens || 0, completionTokens: data.usage.completion_tokens || 0 } : { promptTokens: 0, completionTokens: 0 };
      if (!content && !content.trim()) {
        return { ok: false, kind: 'empty', error: 'empty content (reasoning-only response)', ms, usage, status: 200, retryAfterMs: 0 };
      }
      return { ok: true, text: content, finishReason: choice.finish_reason || null, usage, ms, model: modelName, status: 200 };
    }
    const retryAfter = Number(res.headers && res.headers.get ? res.headers.get('retry-after') : 0) || 0;
    const bodyText = text.slice(0, 400);
    let kind = 'http';
    if (res.status === 429) kind = 'rate_limit';
    else if (res.status >= 500) kind = 'server';
    else if (res.status === 422) kind = 'safety';
    if (isSafetyError(res.status, bodyText)) kind = 'safety';
    if (isModelLevelError(res.status, bodyText) || (res.status === 400 && /model/.test(bodyText.toLowerCase()))) kind = 'model';
    return { ok: false, kind, status: res.status, error: `HTTP ${res.status}: ${bodyText.replace(/\s+/g, ' ').slice(0, 200)}`, retryAfterMs: retryAfter * 1000, ms, raw: data };
  }

  /**
   * Chat completion with fallback + retries. Returns { ok:true, text, model, finishReason, usage, ms, attempts } or throws.
   * Errors carry err.lastStatus / err.kinds for the caller to decide.
   */
  async function chat(params = {}) {
    const messages = params.messages || [];
    if (!Array.isArray(messages) || !messages.length) throw new Error('chat: messages[] is required');
    const maxTokens = U.clampInt(params.maxTokens === undefined ? config.maxTokens : params.maxTokens, 16, config.maxOutputTokens, config.maxTokens);
    const temperature = params.temperature === undefined ? config.temperature : Number(params.temperature);
    const timeoutMs = U.clampInt(params.timeoutMs === undefined ? config.timeoutMs : params.timeoutMs, 50, 1800000, config.timeoutMs);
    const retries = params.retries === undefined ? config.retries : U.clampInt(params.retries, 0, 8, config.retries);
    const payload = { messages, maxTokens, temperature, json: !!params.json, thinking: params.thinking, extra: params.extra };
    const candidates = params.model ? [params.model, ...models.filter((m) => m !== params.model)] : models;
    const t0 = Date.now();
    stats.calls++;
    let lastError = null; let attempts = 0; let switched = 0;
    for (let mi = 0; mi < candidates.length; mi++) {
      const modelName = candidates[mi];
      for (let attempt = 0; attempt <= retries; attempt++) {
        attempts++;
        const r = await requestOnce(modelName, payload, timeoutMs, params.signal);
        if (r.ok) {
          stats.ok++; stats.tokensIn += r.usage.promptTokens; stats.tokensOut += r.usage.completionTokens;
          const totalMs = Date.now() - t0; stats.msTotal += totalMs;
          recordModel(modelName, true, r.usage);
          return { ok: true, text: r.text, model: modelName, finishReason: r.finishReason, usage: r.usage, ms: totalMs, callMs: r.ms, attempts, modelSwitched: switched > 0, textBytes: Buffer.byteLength(r.text, 'utf8') };
        }
        if (r.usage) { stats.tokensIn += r.usage.promptTokens; stats.tokensOut += r.usage.completionTokens; }
        lastError = r;
        if (r.kind === 'aborted') { stats.failed++; recordModel(modelName, false); const err = new Error('chat aborted by caller'); err.kind = 'aborted'; throw err; }
        if (r.kind === 'model') { stats.modelSwitches++; switched++; recordModel(modelName, false, r.usage); break; } // next model immediately
        if (r.kind === 'safety') {
          stats.safetyRetries++;
          if (attempt >= 1) { stats.modelSwitches++; switched++; recordModel(modelName, false, r.usage); break; } // one polite retry, then next model
          await U.sleep(((r.retryAfterMs || 600) + 300) * (attempt + 1));
          continue;
        }
        if (attempt < retries) {
          stats.retries++;
          const base = r.kind === 'rate_limit' ? (r.retryAfterMs || 1500) : Math.min(15000, config.backoffMs * Math.pow(2, attempt));
          await U.sleep(Math.max(200, base) + Math.floor(Math.random() * 200));
          continue;
        }
        recordModel(modelName, false, r.usage);
        if (attempt >= retries) { stats.modelSwitches++; switched++; }
      }
    }
    stats.failed++;
    const err = new Error(`chat failed after ${attempts} attempt(s) across ${candidates.length} model(s): ${lastError ? lastError.error : 'unknown error'}`);
    err.kind = lastError ? lastError.kind : 'unknown';
    err.status = lastError ? lastError.status : null;
    err.attempts = attempts;
    err.models = candidates;
    err.ms = Date.now() - t0;
    throw err;
  }

  /** Chat that must return a JSON value; retries once if the first answer is not parseable. */
  async function chatJSON(params = {}) {
    const messages = params.messages || [];
    const first = await chat({ ...params, json: true });
    const parsed = parseJsonLoose(first.text);
    if (parsed.ok) return { ...first, value: parsed.value };
    const retryMessages = [...messages, { role: 'assistant', content: first.text.slice(0, 4000) }, { role: 'user', content: 'Your previous reply was not valid JSON. Reply again with ONLY the JSON value, no prose, no code fences.' }];
    const second = await chat({ ...params, messages: retryMessages, json: true });
    const parsed2 = parseJsonLoose(second.text);
    if (!parsed2.ok) throw new Error(`chatJSON: model did not return valid JSON (${parsed2.error})`);
    return { ...second, value: parsed2.value };
  }

  return { config, stats, models, chat, chatJSON };
}

/** List providers and whether they look configured (names + base URLs only; never secrets). */
function discoverProviders(env = process.env) {
  return Object.values(PRESETS).map((p) => {
    const key = firstEnv(env, p.apiKeyEnv);
    const baseUrl = p.id === (env.CODEFORGE_AI_PROVIDER || '').trim().toLowerCase() && env.CODEFORGE_AI_BASE_URL ? env.CODEFORGE_AI_BASE_URL : p.baseUrl;
    return { provider: p.id, label: p.label, baseUrl, envKey: key ? key.name : null, configured: !!(key || p.apiKeyOptional), keyPresent: !!key, defaultModel: p.defaultModel, fallbackModels: p.fallbackModels, disableThinking: !!p.disableThinking };
  });
}

module.exports = { PRESETS, PRESET_ORDER, DEFAULT_MAX_OUTPUT_TOKENS, maskSecret, detectProvider, resolveConfig, parseJsonLoose, createClient, discoverProviders, isModelLevelError, isSafetyError };
