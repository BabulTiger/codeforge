const test = require('node:test');
const assert = require('node:assert/strict');
const SV = require('../src/semver.cjs');

test('SV.valid returns normalized version or null', () => {
  assert.strictEqual(SV.valid('v1.2.3'), '1.2.3');
  assert.strictEqual(SV.valid('1.2'), null);
  assert.strictEqual(SV.valid('1.2.3'), '1.2.3');
  assert.strictEqual(SV.valid('not-a-version'), null);
});

test('SV.parse returns parsed object or null', () => {
  assert.deepStrictEqual(SV.parse('1.2.3-beta.1+build.5'), {
    major: 1,
    minor: 2,
    patch: 3,
    prerelease: ['beta', 1],
    build: ['build', '5'],
    raw: '1.2.3-beta.1+build.5',
  });
  assert.strictEqual(SV.parse('nope'), null);
  assert.deepStrictEqual(SV.parse('2.0.0'), {
    major: 2,
    minor: 0,
    patch: 0,
    prerelease: [],
    build: [],
    raw: '2.0.0',
  });
});

test('SV.compare orders versions correctly', () => {
  assert.strictEqual(SV.compare('1.2.3', '1.10.0'), -1);
  assert.strictEqual(SV.compare('2.0.0', '1.9.9'), 1);
  assert.strictEqual(SV.compare('1.0.0-alpha', '1.0.0'), -1);
  assert.strictEqual(SV.compare('1.0.0-1', '1.0.0-alpha'), -1);
  assert.strictEqual(SV.compare('1.0.0', '1.0.0'), 0);
});

test('SV.bump increments major/minor/patch', () => {
  assert.strictEqual(SV.bump('1.2.3', 'major'), '2.0.0');
  assert.strictEqual(SV.bump('1.2.3', 'minor'), '1.3.0');
  assert.strictEqual(SV.bump('1.2.3', 'patch'), '1.2.4');
});

test('SV.bump handles pre-release bumps', () => {
  assert.strictEqual(SV.bump('1.2.3', 'premajor'), '2.0.0-beta.1');
  assert.strictEqual(SV.bump('1.2.3-beta.1', 'prerelease'), '1.2.3-beta.2');
});

test('SV.satisfies handles caret ranges', () => {
  assert.strictEqual(SV.satisfies('1.5.0', '^1.2.0'), true);
  assert.strictEqual(SV.satisfies('2.0.0', '^1.2.0'), false);
  assert.strictEqual(SV.satisfies('0.2.5', '^0.2.3'), true);
  assert.strictEqual(SV.satisfies('0.3.0', '^0.2.3'), false);
});

test('SV.satisfies handles tilde ranges', () => {
  assert.strictEqual(SV.satisfies('1.2.9', '~1.2.3'), true);
  assert.strictEqual(SV.satisfies('1.3.0', '~1.2.3'), false);
});

test('SV.satisfies handles wildcard and compound ranges', () => {
  assert.strictEqual(SV.satisfies('3.0.0', '*'), true);
  assert.strictEqual(SV.satisfies('1.5.0', '>=1.2.0 <2.0.0'), true);
  assert.strictEqual(SV.satisfies('2.0.0', '>=1.2.0 <2.0.0'), false);
  assert.strictEqual(SV.satisfies('2.5.0', '^1.0.0 || ^2.0.0'), true);
});

test('SV.maxSatisfying returns highest matching version or null', () => {
  assert.strictEqual(SV.maxSatisfying(['1.0.0', '1.4.0', '2.0.0'], '^1.0.0'), '1.4.0');
  assert.strictEqual(SV.maxSatisfying(['1.0.0'], '>2.0.0'), null);
});

test('SV.sortVersions sorts versions ascending', () => {
  assert.deepStrictEqual(SV.sortVersions(['1.10.0', '1.2.0', '0.9.9']), ['0.9.9', '1.2.0', '1.10.0']);
});
