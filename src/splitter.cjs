'use strict';
/**
 * codeforge/splitter.cjs — code-aware chunking for large files.
 *
 * Agents that emit one giant file stream get cut off (ECONNRESET) or silently truncate.
 * This module splits content into chunks of at most `maxLines` at SAFE boundaries:
 *   - bracket depth 0 (ignoring strings, template literals, comments) for C-like languages
 *   - top-level `def`/`class`/decorators for Python, headings for Markdown, top-level keys for JSON
 *   - blank-line fallback, then hard cut at maxLines when nothing better exists
 * and guarantees that concatenating the chunks returns the original text byte-for-byte.
 */
const U = require('./util.cjs');

const LANG_BY_EXT = {
  '.js': 'javascript', '.mjs': 'javascript', '.cjs': 'javascript', '.jsx': 'javascript',
  '.ts': 'typescript', '.tsx': 'typescript', '.mts': 'typescript', '.cts': 'typescript',
  '.py': 'python', '.go': 'go', '.rs': 'rust', '.java': 'java', '.kt': 'kotlin', '.cs': 'csharp',
  '.rb': 'ruby', '.php': 'php', '.swift': 'swift', '.c': 'c', '.h': 'c', '.cpp': 'cpp', '.hpp': 'cpp',
  '.css': 'css', '.scss': 'css', '.html': 'html', '.vue': 'html', '.svelte': 'html', '.xml': 'xml', '.svg': 'xml',
  '.json': 'json', '.md': 'markdown', '.mdx': 'markdown', '.yml': 'yaml', '.yaml': 'yaml', '.toml': 'toml',
  '.sh': 'shell', '.bash': 'shell', '.sql': 'sql', '.graphql': 'graphql', '.proto': 'proto', '.txt': 'text',
};
const BRACE_LANGS = new Set(['javascript', 'typescript', 'go', 'rust', 'java', 'kotlin', 'csharp', 'php', 'swift', 'c', 'cpp', 'css', 'json']);
const KEYWORD_START = /^(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:function|class|const|let|var|interface|type|enum|namespace|module|declare|abstract|public|private|protected|static)\b/;
const DECORATOR_START = /^@\w+/;

function detectLanguage(fileOrContent, content) {
  const name = String(fileOrContent || '');
  const ext = (name.includes('.') ? name.slice(name.lastIndexOf('.')) : '').toLowerCase();
  if (LANG_BY_EXT[ext]) return LANG_BY_EXT[ext];
  const c = String(content || '');
  if (/^#!.*\bpython/m.test(c)) return 'python';
  if (/^#!.*\bnode/m.test(c)) return 'javascript';
  if (/^\s*(def|class)\s+\w+/m.test(c) && /:\s*$/m.test(c)) return 'python';
  if (/^\s*(func|package)\s+\w+/m.test(c)) return 'go';
  if (/^\s*fn\s+main\s*\(/m.test(c) || /\bimpl\b/.test(c)) return 'rust';
  if (/^\s*#\s/m.test(c) && /\n##\s/.test(c)) return 'markdown';
  if (/^\s*[\{\[]/.test(c.trim())) return 'json';
  return 'text';
}

/** Remove comments and mask string interiors so bracket counting is not fooled by `{` inside strings. */
function sanitizeForDepth(line, lang, state) {
  let out = '';
  let i = 0;
  const s = line;
  while (i < s.length) {
    const ch = s[i]; const next = s[i + 1];
    if (state.inBlockComment) {
      if (ch === '*' && next === '/') { state.inBlockComment = false; i += 2; continue; }
      i++; continue;
    }
    if (state.inTemplate) {
      if (ch === '\\') { i += 2; continue; }
      if (ch === '`') { state.inTemplate = false; i++; continue; }
      i++; continue;
    }
    if (ch === '/' && next === '*') { state.inBlockComment = true; i += 2; continue; }
    if (ch === '/' && next === '/') break;
    if (lang === 'python' && ch === '#') break;
    if (ch === '`' && (lang === 'javascript' || lang === 'typescript')) { state.inTemplate = true; i++; continue; }
    if (ch === '"' || ch === "'") {
      const q = ch; i++;
      while (i < s.length) {
        if (s[i] === '\\') { i += 2; continue; }
        if (s[i] === q) { i++; break; }
        // unterminated string continues on next line only for backslash continuation
        if (i === s.length - 1 && s[i - 1] === '\\') break;
        i++;
      }
      continue;
    }
    out += ch; i++;
  }
  return out;
}

/** Build per-line metadata: bracket depth after the line, whether the line is blank/comment. */
function analyzeLines(lines, lang) {
  const state = { inBlockComment: false, inTemplate: false };
  let depth = 0; let pyIndent = 0;
  const meta = [];
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const trimmed = raw.trim();
    const sanitized = BRACE_LANGS.has(lang) || lang === 'javascript' || lang === 'typescript' ? sanitizeForDepth(raw, lang, state) : raw;
    if (BRACE_LANGS.has(lang) || lang === 'javascript' || lang === 'typescript') {
      for (const ch of sanitized) {
        if (ch === '{' || ch === '(' || ch === '[') depth++;
        else if (ch === '}' || ch === ')' || ch === ']') depth = Math.max(0, depth - 1);
      }
    }
    const blank = trimmed.length === 0;
    const comment = trimmed.startsWith('//') || trimmed.startsWith('#') || trimmed.startsWith('*') || trimmed.startsWith('/*');
    meta.push({ raw, depthAfter: depth, blank, comment, indent: raw.length - raw.trimStart().length, trimmed });
  }
  return meta;
}

/** Is this line a good boundary to START a new chunk (i.e., previous chunk can end just before it)? */
function isBoundary(meta, i, lang, lines) {
  if (i === 0) return true;
  const cur = meta[i]; const prev = meta[i - 1];
  if (cur.depthAfter !== 0) return false;
  if (lang === 'markdown') return /^#{1,3}\s/.test(cur.trimmed) || (cur.blank && i + 1 < meta.length && /^#{1,3}\s/.test(meta[i + 1].trimmed));
  if (lang === 'json') return cur.indent === 0 && /^"[^"]+"\s*:/.test(cur.trimmed) || cur.trimmed === '}' || cur.trimmed === ']';
  if (lang === 'python') {
    if (cur.trimmed && cur.indent === 0 && (/^(def|class|async def)\s/.test(cur.trimmed) || DECORATOR_START.test(cur.trimmed))) return true;
    if (cur.indent === 0 && /^[A-Z_][A-Z0-9_]*\s*=/.test(cur.trimmed)) return true;
    return false;
  }
  if (lang === 'css') return cur.trimmed.startsWith('/*') || /^[.#@a-z:\[]/.test(cur.trimmed) && cur.depthAfter === 0;
  if (lang === 'html' || lang === 'xml') return /^<(?!!)/.test(cur.trimmed) && cur.indent <= 2;
  if (lang === 'shell') return /^(function\s+\w+|\w+\s*\(\)|\w+=\S)/.test(cur.trimmed);
  if (lang === 'sql') return /^(CREATE|ALTER|INSERT|DELETE|SELECT|DROP|--|BEGIN|COMMIT)/i.test(cur.trimmed);
  if (lang === 'yaml') return /^[A-Za-z0-9_.-]+:/.test(cur.trimmed);
  // C-like languages
  if (KEYWORD_START.test(cur.trimmed) && cur.indent === 0) return true;
  if (cur.trimmed.startsWith('/*') && cur.indent === 0) return true;
  if (cur.trimmed.startsWith('// ----') || cur.trimmed.startsWith('// ====')) return true;
  if (prev.blank && cur.trimmed.startsWith('//')) return true;
  return false;
}

/**
 * Split content into chunks of at most maxLines lines, preferring safe boundaries, minLines as soft floor.
 * @returns {{ language, totalLines, totalBytes, chunks: Array<{index,startLine,endLine,lines,bytes,content,reason}>, verified: boolean }}
 */
function splitIntoChunks(content, opts = {}) {
  const original = U.normalizeEol(content);
  const rawLines = original.split('\n');
  // a trailing newline is not an extra line: pop it so an exact-multiple file stays in one chunk
  const trailingNewline = rawLines.length > 1 && rawLines[rawLines.length - 1] === '';
  const lines = trailingNewline ? rawLines.slice(0, -1) : rawLines;
  const language = opts.language || detectLanguage(opts.file, original);
  const maxLines = Math.max(5, Number(opts.maxLines) || 500);
  const minLines = Math.max(1, Math.min(maxLines, Number(opts.minLines) || Math.floor(maxLines * 0.4)));
  const meta = analyzeLines(lines, language);
  const boundaries = [];
  for (let i = 0; i < lines.length; i++) if (isBoundary(meta, i, language, lines)) boundaries.push(i);

  // candidate split points sorted; choose greedy: furthest boundary within [start+minLines, start+maxLines]
  const cuts = [0];
  let start = 0;
  while (start < lines.length) {
    const limit = Math.min(lines.length, start + maxLines);
    if (limit >= lines.length) { break; }
    let best = -1;
    for (const b of boundaries) { if (b > start && b <= limit && b - start >= Math.min(minLines, maxLines)) best = Math.max(best, b); }
    if (best < 0) {
      // fallback: blank line within window
      for (let i = limit; i > start + Math.min(minLines, maxLines); i--) { if (meta[i - 1].blank && meta[i - 1].depthAfter === 0) { best = i; break; } }
    }
    if (best < 0) best = limit; // hard cut — flagged below
    cuts.push(best);
    start = best;
  }
  cuts.push(lines.length);

  const chunks = [];
  for (let c = 0; c < cuts.length - 1; c++) {
    const a = cuts[c]; const b = cuts[c + 1];
    if (b <= a) continue;
    const slice = lines.slice(a, b);
    const text = slice.join('\n') + (b < lines.length ? '\n' : (trailingNewline ? '\n' : ''));
    const hard = b - a >= maxLines && !boundaries.includes(b);
    chunks.push({ index: chunks.length, startLine: a + 1, endLine: b, lines: b - a, bytes: U.byteLength(text), content: text, reason: c === 0 ? 'start' : (hard ? 'hard-cut' : 'safe-boundary') });
  }
  if (!chunks.length) chunks.push({ index: 0, startLine: 1, endLine: Math.max(1, lines.length), lines: lines.length, bytes: U.byteLength(original), content: original, reason: 'single' });

  // verify reassembly
  let rebuilt = '';
  for (let i = 0; i < chunks.length; i++) rebuilt += chunks[i].content;
  const verified = rebuilt === original;
  return { language, totalLines: U.countLines(original), totalBytes: U.byteLength(original), maxLines, chunkCount: chunks.length, chunks, verified, hash: U.sha256(original) };
}

function mergeChunks(chunks) { return (chunks || []).map((c) => c.content).join(''); }

/** Plan a chunked write: what each write call should contain (for tool responses / prompts). */
function planChunkedWrite(file, content, opts = {}) {
  const split = splitIntoChunks(content, { ...opts, file });
  return {
    file, language: split.language, totalLines: split.totalLines, totalBytes: split.totalBytes, chunkCount: split.chunkCount, hash: split.hash, verified: split.verified,
    chunkSizeLimit: split.maxLines,
    chunks: split.chunks.map((c) => ({ index: c.index, startLine: c.startLine, endLine: c.endLine, lines: c.lines, bytes: c.bytes, reason: c.reason, preview: U.truncate(c.content.split('\n').slice(0, 2).join(' / '), 110) })),
    advice: split.chunkCount > 1 ? `Write this file in ${split.chunkCount} chunks of ≤${split.maxLines} lines, in order. Each chunk starts on a safe boundary.` : 'Fits in a single write.',
  };
}

module.exports = { LANG_BY_EXT, detectLanguage, analyzeLines, isBoundary, splitIntoChunks, mergeChunks, planChunkedWrite };
