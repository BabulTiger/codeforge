'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { spawnSync } = require('child_process');
const BP = require(path.join(__dirname, '..', 'src', 'blueprints', 'index.cjs'));
const VF = require(path.join(__dirname, '..', 'src', 'verifier.cjs'));
const U = require(path.join(__dirname, '..', 'src', 'util.cjs'));

function tmp(t, prefix = 'cf-bp-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const TASK_ENTITY = {
  name: 'Task',
  fields: [
    { name: 'title', type: 'string', required: true },
    { name: 'done', type: 'boolean', required: false },
    { name: 'priority', type: 'integer', required: false },
  ],
};
function runNodeTest(dir) {
  // strip NODE_TEST_CONTEXT: a nested `node --test` spawned from inside node:test would otherwise
  // switch to child-reporter protocol and emit no human-readable summary lines.
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  return spawnSync(process.execPath, ['--test'], { cwd: dir, encoding: 'utf8', timeout: 60000, env });
}

test('blueprints: registry lists all thirteen generators with metadata', () => {
  const list = BP.listBlueprints();
  assert.equal(BP.count(), 13);
  assert.deepEqual(list.map((b) => b.id), ['node-express-rest', 'ts-library', 'python-fastapi', 'react-vite', 'cli-tool', 'go-service', 'static-html', 'vue-vite', 'nextjs-app', 'svelte-kit', 'django-rest', 'rust-cli', 'docker-ci']);
  for (const b of list) {
    assert.ok(b.name.length > 2);
    assert.ok(b.description.length > 10);
    assert.ok(b.language.length > 1);
    assert.ok(b.kind.length > 1);
  }
  assert.throws(() => BP.getBlueprint('nope'), /unknown blueprint: nope\. Available: /);
});

test('blueprints: every blueprint generates a complete, placeholder-free, deterministic project', () => {
  const expectedFiles = {
    'node-express-rest': ['package.json', 'src/app.js', 'src/server.js', 'src/store.js', 'src/models/item.js', 'test/item.test.js', 'Dockerfile', 'README.md'],
    'ts-library': ['package.json', 'src/index.ts', 'src/types.ts', 'test/utils.test.ts', 'tsconfig.json', 'README.md'],
    'python-fastapi': ['demo/main.py', 'demo/repository.py', 'requirements.txt', 'tests/test_item.py', 'README.md'],
    'react-vite': ['index.html', 'src/main.tsx', 'src/App.tsx', 'src/App.test.tsx', 'package.json', 'vite.config.ts'],
    'vue-vite': ['package.json', 'index.html', 'src/main.ts', 'src/App.vue', 'src/components/Counter.vue', 'src/components/Field.vue', 'src/composables/useLocalStorage.ts', 'src/components/Counter.test.ts', 'README.md'],
    'nextjs-app': ['package.json', 'tsconfig.json', 'next.config.mjs', 'app/layout.tsx', 'app/page.tsx', 'app/globals.css', 'app/api/tasks/route.ts', 'src/lib/types.ts', 'src/lib/store.ts', 'src/lib/model.ts', 'src/components/TaskList.tsx', 'src/components/Field.tsx', 'README.md'],
    'svelte-kit': ['package.json', 'svelte.config.js', 'vite.config.ts', 'src/app.html', 'src/routes/+layout.svelte', 'src/routes/+page.svelte', 'src/routes/+page.server.ts', 'src/routes/api/tasks/+server.ts', 'src/lib/store.ts', 'src/lib/components/Card.svelte', 'src/lib/components/TaskList.svelte', 'test/store.test.ts', 'README.md'],
    'django-rest': ['manage.py', 'requirements.txt', 'pyproject.toml', 'api/models.py', 'api/serializers.py', 'api/views.py', 'api/urls.py', 'api/admin.py', 'tests/test_api.py', 'README.md'],
    'rust-cli': ['Cargo.toml', 'src/main.rs', 'src/lib.rs', 'src/args.rs', 'src/output.rs', 'src/cli.rs', 'src/commands/mod.rs', 'src/commands/hello.rs', 'src/commands/count.rs', 'tests/cli_integration.rs', 'README.md'],
    'docker-ci': ['Dockerfile', '.dockerignore', 'docker-compose.yml', 'nginx/nginx.conf', 'package.json', 'src/server.js', 'test/server.test.js', '.github/workflows/ci.yml', '.github/workflows/docker.yml', 'Makefile', 'scripts/deploy.sh', 'deploy/k8s/deployment.yaml', 'deploy/k8s/service.yaml', 'deploy/k8s/configmap.yaml', 'README.md'],
    'cli-tool': ['bin/demo.js', 'src/cli.js', 'src/args.js', 'test/args.test.js', 'README.md'],
    'go-service': ['go.mod', 'cmd/server/main.go', 'internal/api/router.go', 'internal/store/item_test.go', 'Dockerfile'],
    'static-html': ['index.html', 'about.html', 'contact.html', 'styles.css', 'theme.js', 'README.md'],
  };
  for (const b of BP.listBlueprints()) {
    const gen = BP.generateBlueprint(b.id, { name: 'demo' });
    assert.ok(gen.stats.files >= 5, `${b.id}: only ${gen.stats.files} files`);
    assert.ok(gen.stats.lines >= 150, `${b.id}: only ${gen.stats.lines} lines`);
    assert.deepEqual(gen.placeholders, [], `${b.id} has placeholders: ${JSON.stringify(gen.placeholders)}`);
    assert.equal(gen.project, 'demo');
    for (const f of gen.files) {
      assert.ok(f.lines > 0, `${b.id}/${f.path} is empty`);
      assert.ok(!f.content.includes('TODO') && !f.content.includes('FIXME'), `${b.id}/${f.path} has TODO/FIXME`);
    }
    const paths = gen.files.map((f) => f.path);
    for (const want of expectedFiles[b.id]) assert.ok(paths.includes(want), `${b.id} missing ${want} (got ${paths.join(', ')})`);
    assert.ok(gen.commands.length >= 1 || b.id === 'static-html', `${b.id} should declare commands`);
    const again = BP.generateBlueprint(b.id, { name: 'demo' });
    const hash1 = U.sha256(gen.files.map((f) => f.path + '\0' + f.content).join('\0'));
    const hash2 = U.sha256(again.files.map((f) => f.path + '\0' + f.content).join('\0'));
    assert.equal(hash1, hash2, `${b.id} generation is not deterministic`);
  }
});

test('blueprints: pickBlueprint maps stack ids and falls back to text detection', () => {
  assert.equal(BP.pickBlueprint('express-api'), 'node-express-rest');
  assert.equal(BP.pickBlueprint('fastapi'), 'python-fastapi');
  assert.equal(BP.pickBlueprint('flask'), 'python-fastapi');
  assert.equal(BP.pickBlueprint('vue-vite'), 'vue-vite');
  assert.equal(BP.pickBlueprint('nextjs'), 'nextjs-app');
  assert.equal(BP.pickBlueprint('sveltekit'), 'svelte-kit');
  assert.equal(BP.pickBlueprint('django'), 'django-rest');
  assert.equal(BP.pickBlueprint('rust-cli'), 'rust-cli');
  assert.equal(BP.pickBlueprint(undefined, 'set up docker compose with kubernetes manifests'), 'docker-ci');
  assert.equal(BP.pickBlueprint('django'), 'django-rest');
  assert.equal(BP.pickBlueprint('html-static'), 'static-html');
  assert.equal(BP.pickBlueprint('go-service'), 'go-service');
  assert.equal(BP.pickBlueprint('rust-cli'), 'rust-cli');
  assert.equal(BP.pickBlueprint('ts-library'), 'ts-library');
  assert.equal(BP.pickBlueprint('cli-tool'), 'cli-tool');
  assert.equal(BP.pickBlueprint(undefined, 'please build a command line tool for notes'), 'cli-tool');
  assert.equal(BP.pickBlueprint(undefined, 'no keywords at all'), 'node-express-rest');
});

test('blueprints: entity spec flows into express-rest files and generated tests pass', (t) => {
  const dir = tmp(t);
  const spec = { name: 'task-api', entities: [TASK_ENTITY] };
  const gen = BP.generateBlueprint('node-express-rest', spec);
  const paths = gen.files.map((f) => f.path);
  for (const p of ['src/models/task.js', 'src/routes/task.js', 'test/task.test.js']) assert.ok(paths.includes(p), `missing ${p}`);
  const model = gen.files.find((f) => f.path === 'src/models/task.js').content;
  assert.match(model, /export const FIELDS/);
  assert.match(model, /title/);
  assert.match(model, /createTask/);
  const routes = gen.files.find((f) => f.path === 'src/routes/task.js').content;
  assert.match(routes, /router\.post\('\/'/);
  assert.match(routes, /export default router/);
  assert.match(gen.files.find((f) => f.path === 'src/app.js').content, /\/api\/tasks/);

  const written = BP.writeBlueprint('node-express-rest', spec, dir, { noOverwrite: true });
  assert.equal(written.ok, true);
  assert.equal(written.count, gen.stats.files);
  assert.equal(written.lines, gen.stats.lines);
  for (const f of written.written.filter((w) => /\.js$/.test(w.path))) {
    const c = VF.syntaxCheck(dir, f.path);
    assert.equal(c.ok, true, `syntax ${f.path}: ${c.error}`);
  }
  const res = runNodeTest(dir);
  assert.equal(res.status, 0, `generated tests failed:\n${res.stdout}\n${res.stderr}`);
  const parsed = VF.parseTestOutput(res.stdout);
  assert.equal(parsed.runner, 'node:test');
  assert.ok(parsed.pass >= 4, `expected >=4 passing tests, got ${parsed.pass}`);
  assert.equal(parsed.fail, 0);
});

test('blueprints: cli-tool write passes its own tests and the generated CLI executes', (t) => {
  const dir = tmp(t);
  const r = BP.writeBlueprint('cli-tool', { name: 'demo' }, dir, { noOverwrite: true });
  assert.equal(r.ok, true);
  assert.equal(r.count, 11);
  const res = runNodeTest(dir);
  assert.equal(res.status, 0, `cli-tool tests failed:\n${res.stdout}\n${res.stderr}`);
  const parsed = VF.parseTestOutput(res.stdout);
  assert.equal(parsed.fail, 0);
  assert.ok(parsed.pass >= 6);
  const help = spawnSync(process.execPath, ['bin/demo.js', '--help'], { cwd: dir, encoding: 'utf8', timeout: 15000 });
  assert.equal(help.status, 0, help.stderr);
  assert.ok(help.stdout.length > 10);
  const hello = spawnSync(process.execPath, ['bin/demo.js', 'hello', '--name', 'Asha'], { cwd: dir, encoding: 'utf8', timeout: 15000 });
  assert.equal(hello.status, 0, hello.stderr);
  assert.ok(hello.stdout.includes('Asha'));
  const count = spawnSync(process.execPath, ['bin/demo.js', 'count', 'one two three'], { cwd: dir, encoding: 'utf8', timeout: 15000 });
  assert.equal(count.status, 0, count.stderr);
  assert.ok(count.stdout.trim().length > 0);
  const bad = spawnSync(process.execPath, ['bin/demo.js', 'nope'], { cwd: dir, encoding: 'utf8', timeout: 15000 });
  assert.equal(bad.status, 1);
});

test('blueprints: writeBlueprint honours noOverwrite and keeps an accurate ledger', (t) => {
  const dir = tmp(t);
  const first = BP.writeBlueprint('cli-tool', { name: 'demo' }, dir, { noOverwrite: true });
  assert.equal(first.ok, true);
  assert.equal(first.count, 11);
  assert.ok(first.chunks >= 11);
  fs.writeFileSync(path.join(dir, 'README.md'), '# changed by user\n');
  const second = BP.writeBlueprint('cli-tool', { name: 'demo' }, dir, { noOverwrite: true });
  assert.equal(second.ok, true);
  assert.equal(second.count, 0);
  assert.equal(second.skipped.length, 11);
  assert.ok(second.skipped.includes('README.md'));
  assert.equal(fs.readFileSync(path.join(dir, 'README.md'), 'utf8'), '# changed by user\n');
  const gen = BP.generateBlueprint('cli-tool', { name: 'demo' });
  const third = BP.writeBlueprint('cli-tool', { name: 'demo' }, dir, {});
  assert.equal(third.ok, true);
  assert.equal(third.count, 11);
  assert.equal(fs.readFileSync(path.join(dir, 'README.md'), 'utf8'), gen.files.find((f) => f.path === 'README.md').content);
  assert.equal(fs.readFileSync(path.join(dir, 'src', 'args.js'), 'utf8'), gen.files.find((f) => f.path === 'src/args.js').content);
  const state = JSON.parse(fs.readFileSync(path.join(dir, '.forge', 'state.json'), 'utf8'));
  assert.equal(Object.keys(state.files).length, 11);
  assert.equal(state.files['README.md'].lines, U.countLines(fs.readFileSync(path.join(dir, 'README.md'), 'utf8')));
  assert.ok(state.files['README.md'].lines > 20);
});

test('blueprints: static-html site has linked pages and shared theme files', (t) => {
  const dir = tmp(t);
  const r = BP.writeBlueprint('static-html', { name: 'acme' }, dir, { noOverwrite: true });
  assert.equal(r.ok, true);
  const index = fs.readFileSync(path.join(dir, 'index.html'), 'utf8');
  assert.match(index, /<!doctype html>/i);
  assert.match(index, /styles\.css/);
  assert.match(index, /about\.html/);
  assert.match(index, /contact\.html/);
  assert.match(fs.readFileSync(path.join(dir, 'about.html'), 'utf8'), /<h1/i);
  assert.match(fs.readFileSync(path.join(dir, 'styles.css'), 'utf8'), /--[a-z-]+:/);
  const theme = VF.syntaxCheck(dir, 'theme.js');
  assert.equal(theme.ok, true, theme.error);
});

test('blueprints: every generated JavaScript file passes syntax check', (t) => {
  const dir = tmp(t);
  const checked = [];
  for (const b of BP.listBlueprints()) {
    const gen = BP.generateBlueprint(b.id, { name: 'demo', entities: [TASK_ENTITY] });
    for (const f of gen.files) {
      if (!/\.(c?js|mjs)$/.test(f.path)) continue;
      const target = U.safeJoin(dir, `${b.id}/${f.path}`);
      U.atomicWrite(target, f.content);
      const c = VF.syntaxCheck(dir, `${b.id}/${f.path}`);
      assert.equal(c.ok, true, `${b.id}/${f.path}: ${c.error}`);
      checked.push(`${b.id}/${f.path}`);
    }
  }
  assert.ok(checked.length >= 15, `checked only ${checked.length} JS files`);
});
