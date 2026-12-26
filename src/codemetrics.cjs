'use strict';
/**
 * codeforge/codemetrics.cjs — code quality metrics with zero dependencies.
 *
 *   analyzeText(content, { language })      -> single-file metrics (no disk)
 *   analyzeFile(root, rel)                   -> metrics for one workspace file
 *   analyzeWorkspace(root, { files, maxFiles, top, filesOnly }) -> aggregate report
 *
 * Metrics: lines / code / comment / blank, functions, classes, decision points (cyclomatic proxy),
 * complexity per function (approx), TODOs, lines > 120 chars, longest line, comment ratio.
 * Parsing is line/regex based (fast, language-agnostic) — good for dashboards and gates, not a compiler.
 */
const path = require('path');
const U = require('./util.cjs');

const CODE_EXT = ['.js', '.cjs', '.mjs', '.ts', '.tsx', '.jsx', '.py', '.go', '.rs', '.java', '.rb', '.php', '.cs', '.sql', '.sh', '.css', '.html', '.vue', '.svelte'];
const HASH_COMMENT = new Set(['.py', '.sh', '.rb', '.yaml', '.yml', '.toml', '.r', '.ps1']);

function languageFromExt(rel) {
  const ext = path.extname(rel).toLowerCase();
  const map = { '.js': 'javascript', '.cjs': 'javascript', '.mjs': 'javascript', '.jsx': 'javascript', '.ts': 'typescript', '.tsx': 'typescript', '.py': 'python', '.go': 'go', '.rs': 'rust', '.java': 'java', '.rb': 'ruby', '.php': 'php', '.cs': 'csharp', '.sql': 'sql', '.sh': 'shell', '.css': 'css', '.html': 'html', '.vue': 'vue', '.svelte': 'svelte', '.json': 'json', '.md': 'markdown' };
  return map[ext] || 'text';
}

function countRegex(text, re) { const m = text.match(re); return m ? m.length : 0; }

/** Decision points used as a cyclomatic-complexity proxy: language-aware keyword + operator scan. */
function decisionPoints(codeLines, language) {
  let n = 0;
  for (const raw of codeLines) {
    const line = raw.trim();
    if (!line || line.startsWith('//') || line.startsWith('#') || line.startsWith('*') || line.startsWith('/*')) continue;
    if (language === 'python') {
      n += countRegex(line, /\b(if|elif|for|while|except|and|or)\b/g);
      n += countRegex(line, /\bif\b\s+[^:]+?\s+else\b/g); // ternary: if x else y
    } else if (language === 'go') {
      n += countRegex(line, /\b(if|for|case|select)\b/g);
      n += countRegex(line, /&&|\|\|/g);
    } else if (language === 'rust') {
      n += countRegex(line, /\b(if|match|while|for|loop)\b/g);
      n += countRegex(line, /&&|\|\|/g);
    } else {
      n += countRegex(line, /\b(if|for|while|case|catch)\b/g);
      n += countRegex(line, /&&|\|\||\?\?|\?(?!\?)\s*[^:]+:/g);
    }
  }
  return n;
}

/** Function + class detection per language family (regex, counts declarations). */
function countUnits(text, language) {
  let functions = 0; let classes = 0;
  if (language === 'python') {
    functions += countRegex(text, /^\s*(?:async\s+)?def\s+[A-Za-z_]\w*\s*\(/gm);
    classes += countRegex(text, /^\s*class\s+[A-Za-z_]\w*/gm);
  } else if (language === 'go') {
    functions += countRegex(text, /^\s*func\s+(?:\([^)]*\)\s*)?[A-Za-z_]\w*\s*\(/gm);
    classes += countRegex(text, /^\s*type\s+\w+\s+struct\s*\{/gm);
  } else if (language === 'rust') {
    functions += countRegex(text, /^\s*(?:pub\s+)?(?:async\s+)?fn\s+[A-Za-z_]\w*/gm);
    classes += countRegex(text, /^\s*(?:pub\s+)?(?:struct|enum|trait)\s+[A-Za-z_]\w*/gm);
  } else if (language === 'ruby') {
    functions += countRegex(text, /^\s*def\s+[A-Za-z_]\w*[?!]?/gm);
    classes += countRegex(text, /^\s*(?:class|module)\s+[A-Z]\w*/gm);
  } else if (language === 'sql') {
    functions += countRegex(text, /\b(create\s+(?:or\s+replace\s+)?(?:function|procedure|view)|create\s+table)\b/gi);
  } else if (language === 'javascript' || language === 'typescript' || language === 'vue' || language === 'svelte') {
    functions += countRegex(text, /\bfunction\s*\*?\s*[A-Za-z_$][\w$]*\s*\(/g);
    functions += countRegex(text, /\bfunction\s*\(/g);
    functions += countRegex(text, /\b(?:export\s+)?(?:const|let|var)\s+[A-Za-z_$][\w$]*\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/g);
    // class/object methods: name(...) { at the start of a line — skip control-flow keywords
    const KEYWORDS = new Set(['if', 'for', 'while', 'switch', 'catch', 'function', 'return', 'else', 'do', 'try', 'with']);
    const methodLines = text.match(/^\s*(?:static\s+)?(?:async\s+)?([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*\{/gm) || [];
    for (const ml of methodLines) {
      const nm = /([A-Za-z_$][\w$]*)\s*\(/.exec(ml);
      if (nm && !KEYWORDS.has(nm[1])) functions++;
    }
    classes += countRegex(text, /\bclass\s+[A-Za-z_$][\w$]*/g);
  } else if (language === 'java' || language === 'csharp') {
    functions += countRegex(text, /^\s*(?:public|private|protected|static|final|async|\s)*[\w<>\[\],.]+\s+[A-Za-z_]\w*\s*\([^)]*\)\s*(?:throws\s+[\w,\s]+)?\{/gm);
    classes += countRegex(text, /\b(?:class|interface|enum|record)\s+[A-Za-z_]\w*/g);
  } else if (language === 'php') {
    functions += countRegex(text, /\bfunction\s+[A-Za-z_]\w*\s*\(/g);
    classes += countRegex(text, /\bclass\s+[A-Za-z_]\w*/g);
  }
  if (functions < 0) functions = 0;
  return { functions, classes };
}

/** Approximate cyclomatic complexity per function by splitting blocks on declaration lines. */
function functionComplexities(codeLines, language) {
  const out = [];
  let curName = null; let curScore = 0;
  const declRe = language === 'python' ? /^\s*(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/
    : language === 'go' ? /^\s*func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)\s*\(/
      : language === 'rust' ? /^\s*(?:pub\s+)?(?:async\s+)?fn\s+([A-Za-z_]\w*)/
        : /^\s*(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(|^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s+)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/;
  for (const raw of codeLines) {
    const m = declRe.exec(raw);
    if (m) {
      if (curName) out.push({ name: curName, complexity: curScore + 1 });
      curName = m[1] || m[2] || 'anonymous'; curScore = 0;
    }
    if (curName) curScore += decisionPoints([raw], language);
  }
  if (curName) out.push({ name: curName, complexity: curScore + 1 });
  return out;
}

function analyzeText(content, opts = {}) {
  const text = U.normalizeEol(content === undefined || content === null ? '' : content);
  const language = opts.language || languageFromExt(opts.path || '');
  const hashComments = HASH_COMMENT.has(path.extname(opts.path || '').toLowerCase()) || language === 'python' || language === 'shell' || language === 'ruby';
  const rawLines = text.split('\n');
  const lines = rawLines.length - (text.endsWith('\n') ? 1 : 0);
  let code = 0; let comment = 0; let blank = 0; let inBlock = false;
  let todos = 0; let longLines = 0; let longestLine = 0;
  const codeLines = [];
  for (const raw of rawLines) {
    const len = raw.length;
    if (len > longestLine) longestLine = len;
    if (len > 120) longLines++;
    const t = raw.trim();
    if (/\b(TODO|FIXME|HACK|XXX)\b/.test(raw)) todos++;
    if (!t) { blank++; continue; }
    if (inBlock) { comment++; if (t.includes('*/')) inBlock = false; continue; }
    if (t.startsWith('/*')) { comment++; if (!t.includes('*/')) inBlock = true; continue; }
    if (t.startsWith('//') || (hashComments && t.startsWith('#')) || (language === 'sql' && t.startsWith('--'))) { comment++; continue; }
    if (language === 'html' && t.startsWith('<!--')) { comment++; continue; }
    code++; codeLines.push(raw);
  }
  const units = countUnits(text, language);
  const decisions = decisionPoints(codeLines, language);
  const fnList = functionComplexities(codeLines, language);
  const maxFunctionComplexity = fnList.reduce((m, f) => Math.max(m, f.complexity), 0);
  const avgFunctionComplexity = fnList.length ? Number((fnList.reduce((n, f) => n + f.complexity, 0) / fnList.length).toFixed(1)) : 0;
  const top = fnList.slice().sort((a, b) => b.complexity - a.complexity).slice(0, 5);
  return {
    path: opts.path ? U.toPosix(opts.path) : null, language,
    lines, code, comment, blank, commentRatio: code + comment ? Number((comment / (code + comment)).toFixed(3)) : 0,
    functions: units.functions, classes: units.classes, decisions,
    complexity: decisions + 1, maxFunctionComplexity, avgFunctionComplexity, topComplexFunctions: top,
    todos, longLines, longestLine,
  };
}

function analyzeFile(root, rel) {
  const abs = U.safeJoin(root, rel);
  const content = U.readText(abs, null);
  if (content === null) throw new Error(`cannot read file: ${rel}`);
  return analyzeText(content, { path: rel, language: languageFromExt(rel) });
}

function analyzeWorkspace(root, opts = {}) {
  const files = (opts.files || U.listFiles(root, { ext: CODE_EXT, skip: ['node_modules', '.git', '.forge', 'dist', 'build', 'coverage', 'out', 'examples'] }));
  const rels = files.map((f) => U.toPosix(path.relative(root, f))).sort();
  const limited = opts.maxFiles ? rels.slice(0, opts.maxFiles) : rels;
  const perFile = [];
  const byLanguage = {};
  const byDir = {};
  const totals = { files: 0, lines: 0, code: 0, comment: 0, blank: 0, functions: 0, classes: 0, decisions: 0, todos: 0, longLines: 0 };
  for (const rel of limited) {
    let m;
    try { m = analyzeFile(root, rel); } catch { continue; }
    perFile.push(m);
    totals.files++; totals.lines += m.lines; totals.code += m.code; totals.comment += m.comment; totals.blank += m.blank;
    totals.functions += m.functions; totals.classes += m.classes; totals.decisions += m.decisions; totals.todos += m.todos; totals.longLines += m.longLines;
    const L = byLanguage[m.language] || (byLanguage[m.language] = { files: 0, lines: 0, code: 0 });
    L.files++; L.lines += m.lines; L.code += m.code;
    const dir = path.posix.dirname(rel) || '.';
    const D = byDir[dir] || (byDir[dir] = { files: 0, lines: 0, code: 0 });
    D.files++; D.lines += m.lines; D.code += m.code;
  }
  const topN = opts.top || 15;
  const largest = perFile.slice().sort((a, b) => b.lines - a.lines).slice(0, topN).map((f) => ({ path: f.path, lines: f.lines, code: f.code, functions: f.functions, complexity: f.complexity }));
  const complex = perFile.slice().sort((a, b) => b.maxFunctionComplexity - a.maxFunctionComplexity).slice(0, topN).map((f) => ({ path: f.path, maxFunctionComplexity: f.maxFunctionComplexity, top: f.topComplexFunctions[0] || null }));
  const withTodos = perFile.filter((f) => f.todos > 0).map((f) => ({ path: f.path, todos: f.todos }));
  const averages = {
    linesPerFile: totals.files ? Math.round(totals.lines / totals.files) : 0,
    codePerFile: totals.files ? Math.round(totals.code / totals.files) : 0,
    functionsPerFile: totals.files ? Number((totals.functions / totals.files).toFixed(1)) : 0,
    commentRatio: totals.code + totals.comment ? Number((totals.comment / (totals.code + totals.comment)).toFixed(3)) : 0,
  };
  return { root: U.toPosix(root), totals, averages, byLanguage: Object.fromEntries(Object.entries(byLanguage).sort((a, b) => b[1].lines - a[1].lines)), byDir: Object.fromEntries(Object.entries(byDir).sort((a, b) => b[1].lines - a[1].lines)), largest, complex, withTodos, files: opts.includeFiles ? perFile : undefined };
}

module.exports = { CODE_EXT, languageFromExt, decisionPoints, countUnits, functionComplexities, analyzeText, analyzeFile, analyzeWorkspace };
