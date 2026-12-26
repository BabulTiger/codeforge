const test = require('node:test');
const assert = require('node:assert/strict');
const EX = require('../src/extract.cjs');

test('extractSingle returns fenced content with language filter', () => {
  const result = EX.extractSingle('intro\n```js\nexport const a = 1;\n```\nbye', { language: 'javascript' });
  assert.strictEqual(result.content, 'export const a = 1;\n');
});

test('extractSingle returns raw text when no fence present', () => {
  const result = EX.extractSingle('just plain text', {});
  assert.strictEqual(result.content, 'just plain text\n');
});

test('extractFiles parses labelled multifile blocks', () => {
  const result = EX.extractFiles('### FILE: src/a.js\n```js\nexport const a = 1;\n```\n### FILE: src/b.js\n```js\nexport const b = 2;\n```');
  assert.strictEqual(result.kind, 'multifile');
  assert.strictEqual(result.files.length, 2);
  assert.strictEqual(result.files[0].path, 'src/a.js');
  assert.strictEqual(result.files[0].content, 'export const a = 1;\n');
  assert.strictEqual(result.files[1].path, 'src/b.js');
});

test('extractFiles parses JSON map output', () => {
  const result = EX.extractFiles('{"files":{"src/c.js":"export const c = 3;"}}');
  assert.strictEqual(result.kind, 'json');
  assert.strictEqual(result.files.length, 1);
  assert.strictEqual(result.files[0].path, 'src/c.js');
  assert.strictEqual(result.files[0].content, 'export const c = 3;');
});

test('stripFence removes markdown code fences', () => {
  assert.strictEqual(EX.stripFence('```js\nconst a = 1;\n```'), 'const a = 1;');
});

test('looksIncomplete detects unclosed fence with length mode', () => {
  assert.strictEqual(EX.looksIncomplete('```js\nexport function f() {\n  return 1;\n', 'length'), true);
});

test('looksIncomplete returns false for complete fenced block with stop mode', () => {
  assert.strictEqual(EX.looksIncomplete('```js\nexport function f() {\n  return 1;\n}\n```\n', 'stop'), false);
});

test('looksIncomplete returns true for empty input with stop mode', () => {
  assert.strictEqual(EX.looksIncomplete('', 'stop'), true);
});

test('braceBalance returns zero counts for balanced simple expression', () => {
  const counts = EX.braceBalance('const a = { b: 1 };');
  assert.strictEqual(counts.braces, 0);
  assert.strictEqual(counts.parens, 0);
  assert.strictEqual(counts.brackets, 0);
});

test('braceBalance counts unclosed braces', () => {
  const counts = EX.braceBalance('function f() { if (x) {');
  assert.strictEqual(counts.braces, 2);
});

test('continuePrompt includes continuation instruction and path', () => {
  const prompt = EX.continuePrompt('line one\nline two', { path: 'src/x.js' });
  assert.strictEqual(typeof prompt, 'string');
  assert.ok(prompt.includes('Continue the file'));
  assert.ok(prompt.includes('src/x.js'));
});
