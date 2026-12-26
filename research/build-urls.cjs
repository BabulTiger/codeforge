// Build the codeforge research URL corpus: 10,000+ pages about programming, software engineering,
// web development, algorithms, tooling and code generation. Sources:
//   1) Wikipedia API search (40+ topic queries, paginated 50/page)
//   2) Wikipedia category members for ~36 CS / software / web categories (cmcontinue up to 2000 per cat)
//   3) Curated official documentation pages (MDN, Node, React, Python, Go, Rust, Docker, Git, ...)
// Output: urls-all.txt, sources-list.json, shard files r1..r4.txt (for 4 parallel harvest drivers), corpus-manifest.json
const fs = require('fs');
const path = require('path');
const OUT = __dirname;
const UA = 'CodeforgeResearchBot/1.0 (code generation engine research; local)';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const seen = new Set();
const items = [];
function add(url, src) {
  if (!url) return false;
  url = String(url).trim();
  if (!url.startsWith('http')) return false;
  if (seen.has(url)) return false;
  seen.add(url);
  items.push({ url, src });
  return true;
}
const enc = (t) => encodeURIComponent(String(t).replace(/ /g, '_'));
const wikiUrl = (title) => 'https://en.wikipedia.org/wiki/' + enc(title);

async function getJSON(url, tries = 4) {
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'application/json' }, signal: AbortSignal.timeout(25000) });
      if (r.ok) return await r.json();
      if (r.status === 429 || r.status >= 500) { await sleep(900 * (i + 1)); continue; }
      await sleep(300);
    } catch (e) { await sleep(600); }
  }
  return null;
}
const wikiApi = (params) => 'https://en.wikipedia.org/w/api.php?' + new URLSearchParams({ format: 'json', ...params }).toString();

const TARGET = 10200;

/* ------------------------------------------------------------------ 1) Wikipedia search queries */
const QUERIES = [
  'programming language', 'compiler', 'interpreter computing', 'type system', 'functional programming', 'object-oriented programming',
  'design pattern software', 'software architecture', 'software design', 'software testing', 'unit testing', 'test-driven development',
  'continuous integration', 'version control', 'git', 'code review', 'refactoring', 'source code', 'code generation', 'program synthesis',
  'large language model', 'artificial intelligence coding', 'static code analysis', 'lint software', 'debugging', 'profiling computer programming',
  'algorithm', 'data structure', 'sorting algorithm', 'graph algorithm', 'dynamic programming', 'big O notation', 'computational complexity',
  'database', 'relational database', 'SQL', 'NoSQL', 'database schema', 'query optimization', 'ORM', 'transaction database',
  'web development', 'HTML', 'CSS', 'JavaScript', 'TypeScript', 'web framework', 'single-page application', 'server-side rendering',
  'REST API', 'GraphQL', 'HTTP', 'JSON', 'WebAssembly', 'Web Components', 'DOM', 'asynchronous programming', 'promise computing',
  'Node.js', 'React software', 'Angular framework', 'Vue.js', 'Svelte software', 'Next.js', 'Django framework', 'Flask framework',
  'FastAPI', 'Spring Framework', 'Ruby on Rails', 'Laravel', 'Express.js', 'ASP.NET', 'Rust programming language', 'Go programming language',
  'Python programming language', 'Java programming language', 'C++', 'C programming language', 'C Sharp', 'Kotlin', 'Swift programming language',
  'PHP', 'Ruby programming language', 'Scala programming language', 'Elixir programming language', 'Haskell', 'Lua programming language',
  'containerization', 'Docker software', 'Kubernetes', 'microservices', 'serverless computing', 'cloud computing', 'DevOps', 'observability software',
  'API design', 'open API specification', 'JSON schema', 'regular expression', 'command-line interface', 'Unix shell', 'build automation',
  'package manager', 'npm', 'semantic versioning', 'monorepo', 'code coverage', 'mutation testing', 'fuzzing', 'property-based testing',
  'performance optimization', 'memory management', 'garbage collection', 'concurrency computing', 'parallel computing', 'async/await',
  'message queue', 'event-driven architecture', 'caching', 'content delivery network', 'web accessibility', 'web performance', 'Core Web Vitals',
  'web security', 'OWASP', 'Cross-site scripting', 'SQL injection', 'authentication', 'OAuth', 'JSON Web Token', 'encryption',
  'operating system', 'Linux', 'kernel operating system', 'file system', 'network protocol', 'TCP/IP', 'DNS', 'TLS', 'HTTP/2', 'HTTP/3',
  'git branching model', 'GitHub', 'GitLab', 'open-source software', 'software license', 'documentation', 'technical documentation',
  'developer experience', 'Integrated development environment', 'Visual Studio Code', 'JetBrains', 'Vim', 'Emacs', 'terminal emulator',
  'JSON-RPC', 'Model Context Protocol', 'AI agent', 'prompt engineering', 'retrieval-augmented generation', 'vector database', 'embedding machine learning',
  'code completion', 'language server', 'abstract syntax tree', 'parser', 'lexical analysis', 'formal verification', 'sat solver',
  'machine learning', 'deep learning', 'neural network', 'transformer model', 'natural language processing', 'information retrieval',
  'distributed computing', 'load balancing', 'replication computing', 'consistency model', 'CAP theorem', 'raft algorithm', 'paxos',
];

/* ------------------------------------------------------------------ 2) Wikipedia categories */
const CATEGORIES = [
  'Programming languages', 'Programming language theory', 'Compilers', 'Algorithms', 'Data structures', 'Design patterns',
  'Software architecture', 'Software engineering', 'Software testing', 'Software development', 'Version control', 'Build automation',
  'Source code', 'Web development', 'Web frameworks', 'JavaScript', 'TypeScript', 'Python (programming language)', 'Java (programming language)',
  'C++', 'Rust (programming language)', 'Go (programming language)', 'Databases', 'SQL', 'NoSQL', 'Query languages', 'Distributed computing',
  'Cloud computing', 'Containerization', 'DevOps', 'Operating systems', 'Computer networking', 'Computer security', 'Web security',
  'Cryptography', 'Machine learning', 'Natural language processing', 'Large language models', 'Artificial intelligence', 'Computer science',
  'Integrated development environments', 'Text editors', 'Command shells', 'Package management systems', 'Technical documentation',
  'Open-source software', 'Software licenses', 'Web standards', 'HTML', 'CSS', 'Web accessibility',
];

/* ------------------------------------------------------------------ 3) Curated documentation */
const DOCS = [
  // MDN
  'https://developer.mozilla.org/en-US/docs/Learn_web_development', 'https://developer.mozilla.org/en-US/docs/Web/HTML', 'https://developer.mozilla.org/en-US/docs/Web/CSS',
  'https://developer.mozilla.org/en-US/docs/Web/JavaScript', 'https://developer.mozilla.org/en-US/docs/Web/API', 'https://developer.mozilla.org/en-US/docs/Web/HTTP',
  'https://developer.mozilla.org/en-US/docs/Web/Accessibility', 'https://developer.mozilla.org/en-US/docs/Web/Security', 'https://developer.mozilla.org/en-US/docs/Web/Performance',
  'https://developer.mozilla.org/en-US/docs/Web/Progressive_web_apps', 'https://developer.mozilla.org/en-US/docs/WebAssembly', 'https://developer.mozilla.org/en-US/docs/Web/JavaScript/Guide',
  'https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Promise', 'https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Statements/async_function',
  'https://developer.mozilla.org/en-US/docs/Web/API/Fetch_API', 'https://developer.mozilla.org/en-US/docs/Web/API/Intersection_Observer_API', 'https://developer.mozilla.org/en-US/docs/Web/API/AbortController',
  'https://developer.mozilla.org/en-US/docs/Web/API/Web_Storage_API', 'https://developer.mozilla.org/en-US/docs/Web/API/Canvas_API', 'https://developer.mozilla.org/en-US/docs/Web/API/Web_Workers_API',
  'https://developer.mozilla.org/en-US/docs/Web/CSS/CSS_grid_layout', 'https://developer.mozilla.org/en-US/docs/Web/CSS/CSS_flexible_box_layout', 'https://developer.mozilla.org/en-US/docs/Web/CSS/CSS_container_queries',
  'https://developer.mozilla.org/en-US/docs/Web/CSS/CSS_cascading_variables', 'https://developer.mozilla.org/en-US/docs/Web/CSS/@media/prefers-reduced-motion', 'https://developer.mozilla.org/en-US/docs/Web/CSS/:focus-visible',
  'https://developer.mozilla.org/en-US/docs/Web/HTML/Element/dialog', 'https://developer.mozilla.org/en-US/docs/Web/HTML/Element/template', 'https://developer.mozilla.org/en-US/docs/Web/HTML/Element/slot',
  'https://developer.mozilla.org/en-US/docs/Web/HTML/Attributes/autocomplete', 'https://developer.mozilla.org/en-US/docs/Web/Accessibility/ARIA', 'https://developer.mozilla.org/en-US/docs/Web/Accessibility/ARIA/Guides/Authoring_practices',
  // W3C / WHATWG / WAI
  'https://www.w3.org/WAI/WCAG22/quickref/', 'https://www.w3.org/WAI/ARIA/apg/', 'https://www.w3.org/TR/html/', 'https://html.spec.whatwg.org/multipage/',
  'https://www.w3.org/TR/css-color-4/', 'https://www.w3.org/TR/css-grid-2/', 'https://www.w3.org/TR/css-variables-1/', 'https://www.w3.org/TR/selectors-4/',
  'https://www.w3.org/TR/WebIDL-1/', 'https://fetch.spec.whatwg.org/', 'https://tc39.es/ecma262/', 'https://www.w3.org/TR/json-ld11/',
  // web.dev
  'https://web.dev/articles/vitals', 'https://web.dev/articles/lcp', 'https://web.dev/articles/cls', 'https://web.dev/articles/inp', 'https://web.dev/articles/optimize-lcp',
  'https://web.dev/articles/optimize-cls', 'https://web.dev/articles/optimize-inp', 'https://web.dev/articles/render-blocking-resources', 'https://web.dev/articles/critical-rendering-path',
  'https://web.dev/articles/preconnect-and-dns-prefetch', 'https://web.dev/articles/lazy-loading-images', 'https://web.dev/articles/responsive-images', 'https://web.dev/articles/adaptive-serving-based-on-network-quality',
  // Node.js
  'https://nodejs.org/en/learn', 'https://nodejs.org/api/documentation.html', 'https://nodejs.org/api/fs.html', 'https://nodejs.org/api/http.html', 'https://nodejs.org/api/stream.html',
  'https://nodejs.org/api/child_process.html', 'https://nodejs.org/api/worker_threads.html', 'https://nodejs.org/api/events.html', 'https://nodejs.org/api/path.html', 'https://nodejs.org/api/test.html',
  'https://nodejs.org/api/crypto.html', 'https://nodejs.org/api/url.html', 'https://nodejs.org/api/util.html', 'https://nodejs.org/api/process.html', 'https://nodejs.org/api/cluster.html',
  'https://nodejs.org/api/vm.html', 'https://nodejs.org/api/readline.html', 'https://nodejs.org/api/net.html', 'https://nodejs.org/api/perf_hooks.html', 'https://nodejs.org/api/zlib.html',
  // React / Next / Vue / Svelte / Angular
  'https://react.dev/learn', 'https://react.dev/reference/react', 'https://react.dev/reference/react/hooks', 'https://react.dev/learn/rendering-lists', 'https://react.dev/learn/managing-state',
  'https://react.dev/learn/synchronizing-with-effects', 'https://react.dev/reference/react/useId', 'https://react.dev/reference/react/useTransition', 'https://react.dev/reference/react/useDeferredValue',
  'https://nextjs.org/docs', 'https://nextjs.org/docs/app/building-your-application/routing', 'https://nextjs.org/docs/app/building-your-application/data-fetching', 'https://nextjs.org/docs/app/building-your-application/rendering',
  'https://vuejs.org/guide/introduction.html', 'https://vuejs.org/guide/essentials/reactivity-fundamentals.html', 'https://vuejs.org/guide/components/props.html', 'https://vuejs.org/guide/built-ins/transition.html',
  'https://svelte.dev/docs/svelte/overview', 'https://svelte.dev/docs/svelte/$state', 'https://svelte.dev/docs/svelte/$derived', 'https://svelte.dev/docs/svelte/lifecycle-hooks',
  'https://angular.dev/overview', 'https://angular.dev/guide/components', 'https://angular.dev/guide/signals', 'https://angular.dev/guide/templates',
  // CSS frameworks / build tools
  'https://tailwindcss.com/docs', 'https://tailwindcss.com/docs/utility-first', 'https://tailwindcss.com/docs/theme', 'https://tailwindcss.com/docs/responsive-design',
  'https://vite.dev/guide/', 'https://vite.dev/config/', 'https://esbuild.github.io/', 'https://rollupjs.org/introduction/', 'https://webpack.js.org/concepts/', 'https://babeljs.io/docs/',
  'https://eslint.org/docs/latest/', 'https://prettier.io/docs/', 'https://biomejs.dev/guides/getting-started/', 'https://tsc.io/', 'https://www.typescriptlang.org/docs/handbook/intro.html',
  'https://www.typescriptlang.org/docs/handbook/2/functions.html', 'https://www.typescriptlang.org/docs/handbook/2/generics.html', 'https://www.typescriptlang.org/docs/handbook/utility-types.html',
  // testing
  'https://vitest.dev/guide/', 'https://vitest.dev/api/', 'https://jestjs.io/docs/getting-started', 'https://playwright.dev/docs/intro', 'https://playwright.dev/docs/test-assertions',
  'https://testing-library.com/docs/react-testing-library/intro/', 'https://testing-library.com/docs/queries/about', 'https://www.cypress.io/', 'https://mochajs.org/', 'https://nodejs.org/api/assert.html',
  // Python
  'https://docs.python.org/3/tutorial/', 'https://docs.python.org/3/library/', 'https://docs.python.org/3/library/asyncio.html', 'https://docs.python.org/3/library/typing.html',
  'https://docs.python.org/3/library/unittest.html', 'https://docs.python.org/3/library/json.html', 'https://docs.python.org/3/library/sqlite3.html', 'https://docs.python.org/3/library/dataclasses.html',
  'https://docs.python.org/3/reference/datamodel.html', 'https://fastapi.tiangolo.com/tutorial/', 'https://fastapi.tiangolo.com/tutorial/first-steps/', 'https://fastapi.tiangolo.com/tutorial/dependencies/',
  'https://docs.djangoproject.com/en/stable/intro/tutorial01/', 'https://docs.djangoproject.com/en/stable/topics/models/', 'https://docs.djangoproject.com/en/stable/topics/testing/', 'https://flask.palletsprojects.com/en/stable/quickstart/',
  'https://docs.pytest.org/en/stable/', 'https://pydantic-docs.helpmanual.io/', 'https://numpy.org/doc/stable/user/quickstart.html', 'https://pandas.pydata.org/docs/user_guide/10min.html',
  // Go / Rust / Java / C# / PHP / Ruby
  'https://go.dev/doc/effective_go', 'https://go.dev/tour/', 'https://go.dev/doc/faq', 'https://pkg.go.dev/net/http', 'https://pkg.go.dev/context', 'https://pkg.go.dev/testing', 'https://go.dev/doc/modules/layout',
  'https://doc.rust-lang.org/book/', 'https://doc.rust-lang.org/book/ch04-00-understanding-ownership.html', 'https://doc.rust-lang.org/book/ch10-00-generics.html', 'https://doc.rust-lang.org/book/ch13-00-functional-features.html',
  'https://doc.rust-lang.org/cargo/guide/', 'https://doc.rust-lang.org/std/', 'https://doc.rust-lang.org/rustc/lints/', 'https://tokio.rs/tokio/tutorial',
  'https://docs.oracle.com/en/java/', 'https://docs.spring.io/spring-framework/reference/index.html', 'https://docs.spring.io/spring-boot/index.html', 'https://junit.org/junit5/docs/current/user-guide/',
  'https://learn.microsoft.com/en-us/dotnet/csharp/', 'https://learn.microsoft.com/en-us/aspnet/core/', 'https://learn.microsoft.com/en-us/dotnet/core/',
  'https://www.php.net/manual/en/', 'https://laravel.com/docs', 'https://symfony.com/doc/current/index.html', 'https://www.php.net/manual/en/language.types.declarations.php',
  'https://ruby-doc.org/', 'https://guides.rubyonrails.org/', 'https://shopify.github.io/ruby-style-guide/', 'https://rspec.info/',
  // databases / backend
  'https://www.postgresql.org/docs/current/', 'https://www.postgresql.org/docs/current/queries.html', 'https://www.postgresql.org/docs/current/indexes.html', 'https://www.postgresql.org/docs/current/sql-explain.html',
  'https://dev.mysql.com/doc/refman/8.4/en/', 'https://www.sqlite.org/docs.html', 'https://redis.io/docs/latest/', 'https://www.mongodb.com/docs/manual/',
  'https://prisma.io/docs', 'https://www.prisma.io/docs/orm/prisma-schema/overview', 'https://drizzle.dev/docs/overview', 'https://knexjs.org/guide/',
  // HTTP / API / security
  'https://www.rfc-editor.org/rfc/rfc9110', 'https://www.rfc-editor.org/rfc/rfc9114', 'https://www.rfc-editor.org/rfc/rfc8259', 'https://www.rfc-editor.org/rfc/rfc7519',
  'https://oauth.net/2/', 'https://openid.net/connect/', 'https://owasp.org/www-project-top-ten/', 'https://cheatsheetseries.owasp.org/', 'https://developer.mozilla.org/en-US/docs/Web/HTTP/CORS',
  'https://developer.mozilla.org/en-US/docs/Web/HTTP/Headers/Content-Security-Policy', 'https://developer.mozilla.org/en-US/docs/Web/Security/Subresource_Integrity',
  // Docker / k8s / CI
  'https://docs.docker.com/get-started/', 'https://docs.docker.com/reference/dockerfile/', 'https://docs.docker.com/compose/', 'https://docs.docker.com/build/building/best-practices/',
  'https://kubernetes.io/docs/concepts/', 'https://kubernetes.io/docs/concepts/workloads/pods/', 'https://kubernetes.io/docs/tasks/configure-pod-container/configure-liveness-readiness-startup-probes/',
  'https://docs.github.com/en/actions', 'https://docs.github.com/en/actions/writing-workflows/workflow-syntax-for-github-actions', 'https://docs.gitlab.com/ee/ci/yaml/',
  // git
  'https://git-scm.com/docs', 'https://git-scm.com/book/en/v2', 'https://git-scm.com/docs/git-rebase', 'https://git-scm.com/docs/git-worktree', 'https://git-scm.com/docs/git-bisect',
  // CLI / tooling / docs
  'https://docs.npmjs.com/cli/v11/commands', 'https://docs.npmjs.com/cli/v11/using-npm/scripts', 'https://pnpm.io/motivation', 'https://bun.sh/docs', 'https://biomejs.dev/',
  'https://12factor.net/', 'https://semver.org/', 'https://keepachangelog.com/en/1.1.0/', 'https://www.conventionalcommits.org/en/v1.0.0/', 'https://editorconfig.org/',
  'https://modelcontextprotocol.io/introduction', 'https://modelcontextprotocol.io/docs/concepts/architecture', 'https://modelcontextprotocol.io/docs/concepts/tools', 'https://modelcontextprotocol.io/docs/concepts/resources',
  'https://json-schema.org/understanding-json-schema/', 'https://jsonrpc.org/specification', 'https://www.json.org/json-en.html', 'https://yaml.org/spec/1.2.2/',
  'https://commonmark.org/help/', 'https://spec.commonmark.org/', 'https://regex101.com/', 'https://crontab.guru/',
];

(async () => {
  console.log('building URL corpus…');

  /* 1) Wikipedia search */
  for (const q of QUERIES) {
    for (const offset of [0, 50, 100, 150]) {
      const data = await getJSON(wikiApi({ action: 'query', list: 'search', srsearch: q, srlimit: '50', sroffset: String(offset), srnamespace: '0' }));
      const hits = (data && data.query && data.query.search) || [];
      for (const h of hits) add(wikiUrl(h.title), 'wiki-search:' + q);
      if (hits.length < 50) break;
      await sleep(55);
    }
    if (items.length >= 8200) break;
  }
  console.log('after search:', items.length);

  /* 2) Wikipedia categories */
  for (const cat of CATEGORIES) {
    let cont = null; let fetched = 0;
    for (let page = 0; page < 4 && fetched < 1500; page++) {
      const params = { action: 'query', list: 'categorymembers', cmtitle: 'Category:' + cat, cmtype: 'page', cmlimit: '500' };
      if (cont) params.cmcontinue = cont;
      const data = await getJSON(wikiApi(params));
      const members = (data && data.query && data.query.categorymembers) || [];
      for (const m of members) { if (add(wikiUrl(m.title), 'wiki-cat:' + cat)) fetched++; }
      cont = data && data.continue ? data.continue.cmcontinue : null;
      if (!cont || members.length === 0) break;
      await sleep(55);
    }
    if (items.length >= TARGET) break;
  }
  console.log('after categories:', items.length);

  /* 3) curated docs */
  for (const u of DOCS) add(u, 'curated-docs');

  const finalUrls = items.map((i) => i.url);
  console.log('total unique URLs:', finalUrls.length);

  fs.writeFileSync(path.join(OUT, 'urls-all.txt'), finalUrls.join('\n') + '\n', 'utf8');
  const bySrc = {};
  for (const it of items) { const k = it.src.split(':')[0] + (it.src.startsWith('wiki-cat') ? '' : ''); bySrc[k] = (bySrc[k] || 0) + 1; }
  fs.writeFileSync(path.join(OUT, 'sources-list.json'), JSON.stringify({ total: items.length, bySource: bySrc, items }, null, 1), 'utf8');

  /* 4) 4 parallel shards (round-robin by host to balance load) */
  const extras = { concurrency: 48, timeout_ms: 15000, deadline_ms: 600000 };
  const shards = [[], [], [], []];
  finalUrls.forEach((u, i) => shards[i % 4].push(u));
  const manifest = [];
  for (let s = 0; s < 4; s++) {
    const name = `r${s + 1}.txt`;
    fs.writeFileSync(path.join(OUT, name), shards[s].join('\n') + '\n', 'utf8');
    manifest.push({ shard: s + 1, file: name, urls: shards[s].length, sub: `r${s + 1}` });
  }
  fs.writeFileSync(path.join(OUT, 'corpus-manifest.json'), JSON.stringify({ builtAt: new Date().toISOString(), total: finalUrls.length, shards, extra: extras, docs: DOCS.length }, null, 1), 'utf8');
  console.log('shards:', shards.map((s) => s.length).join(' / '));
})();
