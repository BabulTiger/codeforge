#!/usr/bin/env node
'use strict';
/** Cross-platform test runner: runs every test/*.test.cjs with explicit file paths. */
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const ROOT = path.resolve(__dirname, '..');
const TEST_DIR = path.join(ROOT, 'test');
const files = fs.existsSync(TEST_DIR) ? fs.readdirSync(TEST_DIR).filter((f) => /\.test\.c?js$/.test(f)).sort().map((f) => path.join('test', f)) : [];
if (!files.length) { console.error('no test files in test/'); process.exit(1); }
console.log(`running ${files.length} test file(s): ${files.map((f) => path.basename(f)).join(', ')}`);
const r = spawnSync(process.execPath, ['--test', ...files], { cwd: ROOT, stdio: 'inherit' });
process.exit(r.status === null ? 1 : r.status);
