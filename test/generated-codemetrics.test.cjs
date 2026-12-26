const test = require('node:test');
const assert = require('node:assert/strict');
const CM = require('../src/codemetrics.cjs');

test('languageFromExt maps known extensions', () => {
  assert.strictEqual(CM.languageFromExt('x.py'), 'python');
  assert.strictEqual(CM.languageFromExt('x.tsx'), 'typescript');
  assert.strictEqual(CM.languageFromExt('x.cjs'), 'javascript');
  assert.strictEqual(CM.languageFromExt('x.unknown'), 'text');
});

test('analyzeText counts JS function and decision', () => {
  const m = CM.analyzeText('export function f(x) {\n  if (x) {\n    return 1;\n  }\n  return 0;\n}\n', { path: 'f.js' });
  assert.strictEqual(m.language, 'javascript');
  assert.strictEqual(m.functions, 1);
  assert.strictEqual(m.code, 6);
  assert.strictEqual(m.comment, 0);
  assert.strictEqual(m.blank, 1);
  assert.strictEqual(m.decisions, 1);
  assert.strictEqual(m.complexity, 2);
  assert.strictEqual(m.todos, 0);
  assert.strictEqual(m.lines, 6);
});

test('analyzeText counts comments, blanks, code, and TODOs', () => {
  const c = CM.analyzeText('// note\nconst a = 1;\n\nconst b = 2; // TODO later\n', { path: 'a.js' });
  assert.strictEqual(c.comment, 1);
  assert.strictEqual(c.code, 2);
  assert.strictEqual(c.blank, 2);
  assert.strictEqual(c.todos, 1);
  assert.strictEqual(c.lines, 4);
});

test('analyzeText counts Python class and function', () => {
  const p = CM.analyzeText('class A:\n    def m(self, x):\n        if x:\n            return 1\n        return 0\n', { path: 'a.py' });
  assert.strictEqual(p.language, 'python');
  assert.strictEqual(p.classes, 1);
  assert.strictEqual(p.functions, 1);
  assert.ok(p.decisions >= 1);
});
