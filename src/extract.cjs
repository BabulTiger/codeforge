'use strict';
/**
 * codeforge/extract.cjs — turn raw model output into files, and judge whether the answer is complete.
 *
 * Supported shapes:
 *   1. one fenced block:              ```js ... ```
 *   2. several blocks, each labelled: ### FILE: src/a.js  (or "// FILE: path", "=== path ===", "## path")
 *   3. JSON file map:                 {"files": {"src/a.js": "...", "src/b.js": "..."}} or [{path, content}]
 *
 * Also provides truncation detection: `looksIncomplete(text)` checks fence/brace/bracket balance and
 * `continuePrompt()` builds the "continue where you stopped" instruction used by the continuation loop.
 */
const path = require('path');

const FENCE_RE = /```([A-Za-z0-9_+-]*)\s*\n?([\s\S]*?)```/g;
const LABEL_RE = /^(?:#{1,4}\s*)?(?:FILE|File)\s*:\s*`?([^\s`]+)`?\s*$/;
const LABEL_EQ_RE = /^={2,}\s*([^\s=]+)\s*={2,}\s*$/;
const LABEL_HASH_RE = /^##\s+`?([\w./@-]+\.[A-Za-z0-9]+)`?\s*$/;

/** Count net open/close for { } chars outside of string literals and comments (heuristic, language-light). */
function braceBalance(text) {
  const src = String(text || '');
  let depth = 0; let parens = 0; let brackets = 0;
  let inStr = null; let esc = false; let lineComment = false; let blockComment = false;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i]; const next = src[i + 1];
    if (lineComment) { if (ch === '\n') lineComment = false; continue; }
    if (blockComment) { if (ch === '*' && next === '/') { blockComment = false; i++; } continue; }
    if (inStr) {
      if (esc) { esc = false; continue; }
      if (ch === '\\') { esc = true; continue; }
      if (ch === inStr) inStr = null;
      continue;
    }
    if (ch === '/' && next === '/') { lineComment = true; i++; continue; }
    if (ch === '/' && next === '*') { blockComment = true; i++; continue; }
    if (ch === '"' || ch === "'" || ch === '`') { inStr = ch; continue; }
    if (ch === '{') depth++; else if (ch === '}') depth--;
    else if (ch === '(') parens++; else if (ch === ')') parens--;
    else if (ch === '[') brackets++; else if (ch === ']') brackets--;
  }
  return { braces: depth, parens, brackets, openString: !!inStr, openBlockComment: blockComment };
}

/** Heuristic: is the code cut off mid-way? */
function looksIncomplete(text, finishReason) {
  const src = String(text || '');
  if (!src.trim()) return true;
  const fenceCount = (src.match(/```/g) || []).length;
  if (fenceCount % 2 === 1) return true;
  const b = braceBalance(src);
  if (b.braces > 0 || b.brackets > 0 || b.openString || b.openBlockComment) return true;
  if (finishReason === 'length') return true;
  return false;
}

/** Remove the outer fence of a single code block if present. */
function stripFence(text) {
  const src = String(text || '').trim();
  const m = /^```[A-Za-z0-9_+-]*\s*\n([\s\S]*?)\n?```$/.exec(src);
  if (m) return m[1];
  const onlyFence = /^```[A-Za-z0-9_+-]*\s*\n?([\s\S]*?)```\s*$/i.exec(src);
  if (onlyFence && (src.match(/```/g) || []).length === 2) return onlyFence[1];
  return src;
}

function looksLikePath(s) {
  return /^[\w./@+-]+\.(?:[A-Za-z0-9]{1,8})$/.test(s) && !s.startsWith('..');
}

function fromJson(text) {
  const raw = String(text || '').trim();
  const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(raw);
  const candidates = [raw, fence ? fence[1].trim() : null].filter(Boolean);
  for (const cand of candidates) {
    let value = null;
    try { value = JSON.parse(cand); } catch { /* try brace scan */ }
    if (value === null) {
      const start = cand.indexOf('{'); const end = cand.lastIndexOf('}');
      if (start >= 0 && end > start) { try { value = JSON.parse(cand.slice(start, end + 1)); } catch { value = null; } }
    }
    if (!value || typeof value !== 'object') continue;
    const list = [];
    if (Array.isArray(value.files)) {
      for (const f of value.files) if (f && f.path && typeof f.content === 'string') list.push({ path: f.path, content: f.content });
    } else if (Array.isArray(value)) {
      for (const f of value) if (f && f.path && typeof f.content === 'string') list.push({ path: f.path, content: f.content });
    } else if (value.files && typeof value.files === 'object') {
      for (const [p, c] of Object.entries(value.files)) if (typeof c === 'string') list.push({ path: p, content: c });
    } else if (typeof value.content === 'string' && value.path) {
      list.push({ path: value.path, content: value.content });
    }
    if (list.length) return list.map((f) => ({ path: path.posix.normalize(String(f.path).replace(/\\/g, '/')), content: f.content }));
  }
  return null;
}

/**
 * Extract files from a model reply.
 * @returns {{ files: Array<{path?:string, lang?:string, content:string}>, kind: 'fenced'|'multifile'|'json'|'raw' }}
 */
function extractFiles(text) {
  const raw = String(text || '').trim();
  if (!raw) return { files: [], kind: 'raw' };
  const jsonFiles = fromJson(raw);
  if (jsonFiles && jsonFiles.length) return { files: jsonFiles, kind: 'json' };

  // label + fence, or label + raw code until the next label
  const lines = raw.split('\n');
  const files = [];
  let curPath = null; let curLang = ''; let buf = []; let inFence = false; let fenceLang = '';
  const flush = () => {
    const content = buf.join('\n').replace(/^\n+|\n+$/g, '');
    if (content.trim()) {
      const entry = { content: content + '\n' };
      if (curPath) entry.path = path.posix.normalize(curPath.replace(/\\/g, '/'));
      if (curLang || fenceLang) entry.lang = curLang || fenceLang;
      files.push(entry);
    }
    buf = []; curPath = null; curLang = ''; fenceLang = '';
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fence = /^```([A-Za-z0-9_+-]*)\s*$/.exec(line.trim());
    if (fence) {
      if (!inFence) {
        inFence = true; fenceLang = fence[1] || '';
        // anonymous block: prose written before the opening fence is not part of the code
        if (!curPath) { buf = []; curLang = ''; }
        continue;
      }
      // closing fence
      inFence = false;
      if (curPath) { flush(); continue; }
      // anonymous fence: collect as its own file
      const content = buf.join('\n').replace(/^\n+|\n+$/g, '');
      if (content.trim()) files.push({ lang: fenceLang || curLang || undefined, content: content + '\n' });
      buf = []; fenceLang = ''; curLang = '';
      continue;
    }
    let m;
    if (!inFence && ((m = LABEL_RE.exec(line)) || (m = LABEL_EQ_RE.exec(line)) || (m = LABEL_HASH_RE.exec(line))) && looksLikePath(m[1])) {
      if (curPath) flush();
      else if (buf.join('').trim()) flush();
      curPath = m[1];
      continue;
    }
    buf.push(line);
  }
  // flush a labelled raw block, or raw content when no fences/labels were found at all; ignore trailing prose
  if (curPath) flush();
  else if (files.length === 0 && buf.join('').trim()) flush();
  if (!files.length) return { files: [{ content: stripFence(raw) + (raw.endsWith('\n') ? '' : '\n') }], kind: 'raw' };
  const labelled = files.some((f) => f.path);
  return { files, kind: labelled ? 'multifile' : 'fenced' };
}

/** Choose the best single-file content from a reply (prefer the largest block, or a block whose lang matches). */
function extractSingle(text, opts = {}) {
  const { files } = extractFiles(text);
  if (!files.length) return { content: '', lang: undefined };
  const want = (opts.language || '').toLowerCase();
  const langAliases = { javascript: ['js', 'javascript', 'mjs', 'cjs'], typescript: ['ts', 'typescript'], python: ['py', 'python'], rust: ['rs', 'rust'], go: ['go'], json: ['json'] };
  const wanted = langAliases[want] || [want];
  let best = null; let bestScore = -1;
  for (const f of files) {
    let score = f.content.length;
    if (f.lang && wanted.includes(String(f.lang).toLowerCase())) score += 1e9;
    if (score > bestScore) { bestScore = score; best = f; }
  }
  return { content: best ? best.content : '', lang: best ? best.lang : undefined };
}

/** Prompt asking the model to continue a truncated file from the last complete line. */
function continuePrompt(partialContent, opts = {}) {
  const text = String(partialContent || '');
  const tail = text.split('\n').slice(-12).join('\n');
  return [
    'Your previous answer was cut off because the output limit was reached.',
    'Continue the file from EXACTLY where it stopped. Do not repeat any earlier line, do not add commentary, do not reopen the file.',
    'Output only the remaining raw code (no markdown fences unless the original started with one).',
    opts.path ? `File being continued: ${opts.path}` : '',
    'Last lines already written (do not repeat them):',
    '---',
    tail,
    '---',
  ].filter(Boolean).join('\n');
}

module.exports = { braceBalance, looksIncomplete, stripFence, extractFiles, extractSingle, continuePrompt, looksLikePath };
