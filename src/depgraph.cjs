'use strict';
/**
 * codeforge/depgraph.cjs — module dependency graph across JS/TS, Python and Go sources.
 *
 * Extracts imports / requires / re-exports, resolves relative edges to workspace files,
 * reports external packages, detects cycles (Tarjan SCC), produces a topological order
 * (dependencies first) and lists orphans (files nothing imports and that are not entry points).
 *
 *   const dg = require('./depgraph.cjs');
 *   const g = dg.buildGraph(root, { files?: [rel...] });
 *   g = { nodes, edges, external, cycles, topoOrder, orphans, unresolved, stats }
 */
const fs = require('fs');
const path = require('path');
const U = require('./util.cjs');

const JS_EXT = ['.js', '.cjs', '.mjs', '.ts', '.tsx', '.jsx', '.vue', '.svelte'];
const RESOLVE_EXT = ['', '.js', '.cjs', '.mjs', '.ts', '.tsx', '.jsx', '.json', '/index.js', '/index.ts', '/index.cjs', '/index.tsx'];
const ENTRY_BASENAMES = new Set(['index.js', 'index.ts', 'index.cjs', 'index.mjs', 'main.js', 'main.ts', 'main.py', 'app.js', 'app.ts', 'app.py', 'server.js', 'server.ts', 'server.py', 'main.go', 'cli.js', 'cli.ts']);

/** Strip comments and string contents won't be needed: import statements are matched on raw lines carefully. */
function stripBlockComments(src) { return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1'); }

function extractJsImports(src) {
  const out = [];
  const text = stripBlockComments(src);
  // import ... from 'x' | import 'x' | export ... from 'x'
  const re1 = /(?:^|\n)\s*(?:import|export)\s+(?:[^'";]*?\s+from\s+)?['"]([^'"]+)['"]/g;
  let m;
  while ((m = re1.exec(text)) !== null) out.push(m[1]);
  // require('x') / import('x')
  const re2 = /\b(?:require|import)\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
  while ((m = re2.exec(text)) !== null) out.push(m[1]);
  return out;
}

function extractPythonImports(src) {
  const out = [];
  const text = src.replace(/'''[\s\S]*?'''/g, '').replace(/"""[\s\S]*?"""/g, '');
  for (const line of text.split(/\r?\n/)) {
    let m = /^\s*from\s+(\.*[\w.]+)\s+import\s+/.exec(line);
    if (m) { out.push(m[1]); continue; }
    m = /^\s*import\s+([\w.]+(?:\s*,\s*[\w.]+)*)/.exec(line);
    if (m) for (const part of m[1].split(',')) out.push(part.trim().split(/\s+as\s+/)[0]);
  }
  return out;
}

function extractGoImports(src) {
  const out = [];
  const pushQuoted = (text) => { const re = /"([^"]+)"/g; let mm; while ((mm = re.exec(text)) !== null) out.push(mm[1]); };
  let inBlock = false;
  for (const line of String(src || '').split(/\r?\n/)) {
    if (inBlock) { pushQuoted(line); if (line.includes(')')) inBlock = false; continue; }
    if (/^\s*import\s*\(/.test(line)) {
      const rest = line.slice(line.indexOf('(') + 1);
      pushQuoted(rest);
      if (!rest.includes(')')) inBlock = true;
      continue;
    }
    const single = /^\s*import\s+(?:[\w.]+\s+)?"([^"]+)"/.exec(line);
    if (single) out.push(single[1]);
  }
  return out;
}

function langOf(rel) {
  const ext = path.extname(rel).toLowerCase();
  if (JS_EXT.includes(ext)) return 'js';
  if (ext === '.py') return 'python';
  if (ext === '.go') return 'go';
  return null;
}

/** Resolve a relative JS import from `fromRel` to a workspace-relative file path (or null). */
function resolveJs(root, fromRel, spec, knownSet) {
  if (!spec.startsWith('.')) return { external: true, target: null };
  const baseDir = path.posix.dirname(fromRel);
  const base = path.posix.normalize(path.posix.join(baseDir, spec));
  for (const ext of RESOLVE_EXT) {
    const cand = (base + ext).replace(/^\.\//, '');
    if (knownSet.has(cand)) return { external: false, target: cand };
  }
  // TypeScript ESM style: import './x.js' where the file is x.ts
  const jsToTs = base.replace(/\.js$/, '.ts');
  if (knownSet.has(jsToTs)) return { external: false, target: jsToTs };
  const jsToTsx = base.replace(/\.js$/, '.tsx');
  if (knownSet.has(jsToTsx)) return { external: false, target: jsToTsx };
  return { external: false, target: null, unresolved: base };
}

function resolvePython(fromRel, spec, knownSet) {
  const lead = /^\.+/.exec(spec);
  const dots = lead ? lead[0].length : 0;
  const rest = spec.slice(dots).replace(/\./g, '/');
  let baseDir = path.posix.dirname(fromRel);
  for (let i = 1; i < dots; i++) baseDir = path.posix.dirname(baseDir);
  const base = path.posix.normalize(path.posix.join(baseDir === '.' ? '' : baseDir, rest || ''));
  const candidates = [base ? base + '.py' : '', base ? base + '/__init__.py' : ''];
  for (const c of candidates) if (c && knownSet.has(c)) return { external: false, target: c };
  if (dots === 0) {
    const dotted = spec.replace(/\./g, '/');
    for (const c of [`${dotted}.py`, `${dotted}/__init__.py`, `src/${dotted}.py`, `src/${dotted}/__init__.py`]) if (knownSet.has(c)) return { external: false, target: c };
    return { external: true, target: null, pkg: spec.split('.')[0] };
  }
  return { external: false, target: null, unresolved: base };
}

function resolveGo(fromRel, spec, knownSet) {
  // standard library = first segment without a dot; third-party = contains a dot in first segment
  const first = spec.split('/')[0];
  if (!first.includes('.') ) return { external: true, target: null, std: true, pkg: spec };
  return { external: true, target: null, pkg: spec };
}

function stronglyConnected(nodes, edges) {
  // Tarjan's SCC over the internal edge map
  let index = 0; const indices = new Map(); const low = new Map(); const onStack = new Set(); const stack = []; const sccs = [];
  const strong = (v) => {
    indices.set(v, index); low.set(v, index); index++; stack.push(v); onStack.add(v);
    for (const w of edges.get(v) || []) {
      if (!indices.has(w)) { strong(w); low.set(v, Math.min(low.get(v), low.get(w))); }
      else if (onStack.has(w)) low.set(v, Math.min(low.get(v), indices.get(w)));
    }
    if (low.get(v) === indices.get(v)) {
      const comp = []; let w;
      do { w = stack.pop(); onStack.delete(w); comp.push(w); } while (w !== v);
      sccs.push(comp);
    }
  };
  for (const v of nodes) if (!indices.has(v)) strong(v);
  return sccs;
}

/** Tarjan gives SCCs in reverse topological order for a graph where edges point from importer to imported. */
function buildGraph(root, opts = {}) {
  const files = (opts.files || U.listFiles(root, { ext: [...JS_EXT, '.py', '.go'], skip: ['node_modules', '.git', '.forge', 'dist', 'build', 'coverage'] })).map((f) => U.toPosix(path.relative(root, f)));
  const known = new Set(files);
  const nodes = files.slice().sort();
  const edges = new Map(); // file -> [imported workspace files]
  const external = new Map(); // package -> count
  const unresolved = [];
  const rawImports = new Map();
  for (const rel of nodes) {
    const lang = langOf(rel);
    if (!lang) { edges.set(rel, []); continue; }
    const src = U.readText(path.join(root, rel), '');
    const specs = lang === 'js' ? extractJsImports(src) : lang === 'python' ? extractPythonImports(src) : extractGoImports(src);
    rawImports.set(rel, specs);
    const out = [];
    for (const spec of specs) {
      if (lang === 'js') {
        const r = resolveJs(root, rel, spec, known);
        if (r.target) out.push(r.target);
        else if (r.unresolved) unresolved.push({ from: rel, spec, resolvedBase: r.unresolved });
        else { const pkg = spec.startsWith('@') ? spec.split('/').slice(0, 2).join('/') : spec.split('/')[0].replace(/^node:/, ''); external.set(pkg, (external.get(pkg) || 0) + 1); }
      } else if (lang === 'python') {
        const r = resolvePython(rel, spec, known);
        if (r.target) out.push(r.target);
        else if (r.unresolved) unresolved.push({ from: rel, spec, resolvedBase: r.unresolved });
        else { external.set(r.pkg, (external.get(r.pkg) || 0) + 1); }
      } else {
        const r = resolveGo(rel, spec, known);
        external.set(r.pkg, (external.get(r.pkg) || 0) + 1);
      }
    }
    edges.set(rel, [...new Set(out)]);
  }
  const sccs = stronglyConnected(nodes, edges);
  // cycles = SCCs with size > 1, or a self-loop
  const cycles = sccs.filter((c) => c.length > 1 || (c.length === 1 && (edges.get(c[0]) || []).includes(c[0]))).map((c) => c.sort());
  // Tarjan emits each SCC only after all SCCs it points to (its dependencies), so sccs is already
  // dependencies-first topological order for the importer -> imported edge direction.
  const topoOrder = [];
  for (let i = 0; i < sccs.length; i++) for (const n of sccs[i].slice().sort()) topoOrder.push(n);
  const importedBy = new Map(nodes.map((n) => [n, []]));
  for (const [from, tos] of edges) for (const to of tos) importedBy.get(to).push(from);
  const orphans = nodes.filter((n) => (importedBy.get(n) || []).length === 0 && !ENTRY_BASENAMES.has(path.posix.basename(n)) && !(rawImports.get(n) || []).length && !/\.(test|spec)\.[a-z]+$/.test(n));
  const uninvolved = nodes.filter((n) => (importedBy.get(n) || []).length === 0);
  const edgeList = [];
  for (const [from, tos] of edges) for (const to of tos) edgeList.push({ from, to });
  const maxExternal = [...external.entries()].sort((a, b) => b[1] - a[1]).slice(0, 20).map(([name, uses]) => ({ name, uses }));
  return {
    root: U.toPosix(root), nodes, edges: edgeList, edgeMap: Object.fromEntries(edges), importedBy: Object.fromEntries(importedBy),
    external: maxExternal, externalCount: external.size, cycles, topoOrder, orphans, uninvolved, unresolved,
    stats: { files: nodes.length, edges: edgeList.length, externalPackages: external.size, cycles: cycles.length, orphans: orphans.length, unresolved: unresolved.length },
  };
}

module.exports = { buildGraph, extractJsImports, extractPythonImports, extractGoImports, resolveJs, resolvePython, stronglyConnected, langOf };
