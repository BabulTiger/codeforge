'use strict';
/**
 * codeforge/blueprints/index.cjs — blueprint registry and project generator.
 *
 * A blueprint turns a small spec ({name, entities, description, options}) into a complete file map.
 * generateBlueprint() validates the output (placeholders, line counts, bytes) and indexBlueprint() picks
 * the right blueprint for a stack id or free text spec.
 */
const U = require('../util.cjs');
const H = require('./helpers.cjs');

const REG = new Map();
const STACK_TO_BLUEPRINT = {
  'express-api': 'node-express-rest', 'cli-tool': 'cli-tool', 'ts-library': 'ts-library',
  'fastapi': 'python-fastapi', 'flask': 'python-fastapi',
  'react-vite': 'react-vite', 'vue-vite': 'vue-vite', 'sveltekit': 'svelte-kit', 'nextjs': 'nextjs-app', 'html-static': 'static-html',
  'go-service': 'go-service', 'rust-cli': 'rust-cli', 'django': 'django-rest',
};

function register(bp) {
  if (!bp || !bp.id) throw new Error('blueprint needs an id');
  REG.set(bp.id, bp);
  return bp;
}

for (const file of ['./express-rest.cjs', './ts-lib.cjs', './python-fastapi.cjs', './react-vite.cjs', './cli-tool.cjs', './go-service.cjs', './static-html.cjs', './vue-vite.cjs', './nextjs-app.cjs', './svelte-kit.cjs', './django-rest.cjs', './rust-cli.cjs', './docker-ci.cjs']) {
  try { register(require(file)); } catch (e) { if (!/Cannot find module/.test(e.message)) throw e; }
}

function listBlueprints() {
  return [...REG.values()].map((b) => ({ id: b.id, name: b.name, description: b.description, kind: b.kind, language: b.language }));
}

function getBlueprint(id) {
  const b = REG.get(id);
  if (!b) throw new Error(`unknown blueprint: ${id}. Available: ${[...REG.keys()].join(', ')}`);
  return b;
}

/** Choose a blueprint for a stack id (from planner.detectStack) or a free text spec. */
function pickBlueprint(stackId, text = '') {
  if (stackId && STACK_TO_BLUEPRINT[stackId] && REG.has(STACK_TO_BLUEPRINT[stackId])) return STACK_TO_BLUEPRINT[stackId];
  const t = String(text || '');
  for (const b of REG.values()) if (b.detect && b.detect.test(t)) return b.id;
  return [...REG.keys()][0];
}

/** Generate a full project file map from a blueprint + spec. */
function generateBlueprint(id, spec = {}, opts = {}) {
  const bp = getBlueprint(id);
  const started = Date.now();
  const res = bp.generate(spec, opts) || {};
  const files = (res.files || []).map((f) => { const content = U.normalizeEol(f.content === undefined ? '' : f.content); return { path: U.toPosix(f.path), content, bytes: U.byteLength(content), lines: U.countLines(content) }; });
  const placeholders = H.findPlaceholders(files);
  const lines = files.reduce((n, f) => n + f.lines, 0);
  const bytes = files.reduce((n, f) => n + f.bytes, 0);
  return {
    blueprint: bp.id, name: bp.name, kind: bp.kind, language: bp.language, project: U.slug(spec.name || (bp.id + '-app')),
    files, commands: res.commands || [], notes: res.notes || [], placeholders,
    stats: { files: files.length, lines, bytes, largest: files.slice().sort((a, b) => b.lines - a.lines).slice(0, 5).map((f) => ({ path: f.path, lines: f.lines })) },
    ms: Date.now() - started,
  };
}

/** Write a generated blueprint into `root` using the crash-safe writer (chunked for big files). */
function writeBlueprint(id, spec, root, opts = {}) {
  const writer = require('../writer.cjs');
  const state = opts.state || require('../state.cjs').open(root, { project: { name: spec.name || id, kind: 'blueprint' } });
  const gen = generateBlueprint(id, spec, opts);
  const maxChunkLines = U.clampInt(opts.maxChunkLines, 50, 5000, state.state.config.maxChunkLines || 500);
  const written = []; const skipped = []; const errors = [];
  for (const f of gen.files) {
    const target = U.safeJoin(root, f.path);
    if (U.exists(target) && opts.noOverwrite) { skipped.push(f.path); continue; }
    const r = f.lines > maxChunkLines
      ? writer.writeChunked(root, f.path, f.content, { state, maxChunkLines, taskId: opts.taskId })
      : writer.writeFile(root, f.path, f.content, { state, taskId: opts.taskId, force: true });
    if (r.ok) written.push({ path: f.path, lines: f.lines, chunks: r.chunks || 1, chunked: !!r.chunked }); else errors.push({ path: f.path, error: r.error });
  }
  return { ok: errors.length === 0, blueprint: gen.blueprint, project: gen.project, root: U.toPosix(root), written, skipped, errors, count: written.length, lines: written.reduce((n, w) => n + w.lines, 0), chunks: written.reduce((n, w) => n + w.chunks, 0), stats: gen.stats, commands: gen.commands, ms: gen.ms };
}

module.exports = { listBlueprints, getBlueprint, pickBlueprint, generateBlueprint, writeBlueprint, STACK_TO_BLUEPRINT, count: () => REG.size };
