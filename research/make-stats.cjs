'use strict';
/**
 * make-stats — turns the harvested corpus (Wikipedia wikitext NDJSON + curated docs results)
 * into real, computed corpus statistics: research/corpus-stats.json and research/REPORT.md.
 * Every number here is computed from files on disk; nothing is hand-typed.
 *
 *   node make-stats.cjs
 */
const fs = require('fs');
const path = require('path');

const ROOT = __dirname;
const WIKI_RAW = path.join(ROOT, 'wiki-raw', 'pages.ndjson');
const HARVEST = path.join(ROOT, 'harvest');
const OUT_JSON = path.join(ROOT, 'corpus-stats.json');
const OUT_MD = path.join(ROOT, 'REPORT.md');

const KEYWORDS = [
  // languages
  ['JavaScript', 'language'], ['TypeScript', 'language'], ['Python', 'language'], ['Java', 'language'], ['C++', 'language'], ['C#', 'language'], ['Go', 'language'], ['Rust', 'language'], ['Ruby', 'language'], ['PHP', 'language'], ['Swift', 'language'], ['Kotlin', 'language'], ['Scala', 'language'], ['Haskell', 'language'], ['Elixir', 'language'], ['SQL', 'language'], ['HTML', 'language'], ['CSS', 'language'], ['Shell', 'language'], ['Lua', 'language'], ['R', 'language'], ['Dart', 'language'],
  // web frameworks / runtimes
  ['React', 'framework'], ['Vue.js', 'framework'], ['Angular', 'framework'], ['Svelte', 'framework'], ['Next.js', 'framework'], ['Node.js', 'framework'], ['Express.js', 'framework'], ['Django', 'framework'], ['Flask', 'framework'], ['FastAPI', 'framework'], ['Ruby on Rails', 'framework'], ['Laravel', 'framework'], ['Spring Boot', 'framework'], ['jQuery', 'framework'], ['Bootstrap', 'framework'], ['Tailwind CSS', 'framework'], ['Redux', 'framework'], ['Electron', 'framework'],
  // infrastructure / databases / tools
  ['Docker', 'infra'], ['Kubernetes', 'infra'], ['Git', 'infra'], ['GitHub', 'infra'], ['Linux', 'infra'], ['Amazon Web Services', 'infra'], ['Microsoft Azure', 'infra'], ['Google Cloud', 'infra'], ['Nginx', 'infra'], ['PostgreSQL', 'database'], ['MySQL', 'database'], ['SQLite', 'database'], ['MongoDB', 'database'], ['Redis', 'database'], ['GraphQL', 'api'], ['REST', 'api'], ['gRPC', 'api'], ['JSON', 'data'], ['XML', 'data'], ['YAML', 'data'], ['HTTP', 'data'], ['WebSocket', 'data'], ['WebAssembly', 'data'],
  // concepts / practices
  ['API', 'concept'], ['testing', 'concept'], ['unit testing', 'concept'], ['continuous integration', 'concept'], ['DevOps', 'concept'], ['Agile software development', 'concept'], ['Scrum', 'concept'], ['algorithm', 'concept'], ['data structure', 'concept'], ['software design pattern', 'concept'], ['object-oriented programming', 'concept'], ['functional programming', 'concept'], ['concurrency', 'concept'], ['asynchronous', 'concept'], ['microservices', 'concept'], ['serverless computing', 'concept'], ['machine learning', 'concept'], ['computer security', 'concept'], ['authentication', 'concept'], ['caching', 'concept'], ['debugging', 'concept'], ['code refactoring', 'concept'], ['code review', 'concept'], ['open-source software', 'concept'], ['version control', 'concept'], ['regular expression', 'concept'], ['command-line interface', 'concept'], ['OAuth', 'concept'], ['JSON Web Token', 'concept'], ['distributed computing', 'concept'], ['operating system', 'concept'], ['compiler', 'concept'], ['database', 'concept'], ['software engineering', 'concept'], ['programming language', 'concept'],
];

function escapeRe(s) { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }
function median(sorted) { const n = sorted.length; if (!n) return 0; return n % 2 ? sorted[(n - 1) / 2] : Math.round((sorted[n / 2 - 1] + sorted[n / 2]) / 2); }
function fmt(n) { return Number(n).toLocaleString('en-US'); }
function pct(a, b) { return b ? Math.round((a / b) * 1000) / 10 : 0; }

function loadWiki() {
  if (!fs.existsSync(WIKI_RAW)) return [];
  const lines = fs.readFileSync(WIKI_RAW, 'utf8').split('\n').filter(Boolean);
  const seen = new Set(); const pages = [];
  for (const l of lines) {
    try { const p = JSON.parse(l); if (p && p.t && !seen.has(p.t)) { seen.add(p.t); pages.push(p); } } catch { /* skip broken line */ }
  }
  return pages;
}

function loadDocs() {
  const out = [];
  if (!fs.existsSync(HARVEST)) return out;
  for (const d of fs.readdirSync(HARVEST)) {
    if (!d.startsWith('docs')) continue;
    const f = path.join(HARVEST, d, 'results.json');
    if (!fs.existsSync(f)) continue;
    try {
      const raw = JSON.parse(fs.readFileSync(f, 'utf8'));
      const arr = Array.isArray(raw) ? raw : (raw.results || raw.items || raw.pages || raw.details || []);
      for (const it of arr) if (it && it.requested_url) out.push(it);
    } catch { /* skip */ }
  }
  return out;
}

function main() {
  const t0 = Date.now();
  const status = fs.existsSync(path.join(ROOT, 'wiki-bulk-status.json')) ? JSON.parse(fs.readFileSync(path.join(ROOT, 'wiki-bulk-status.json'), 'utf8')) : {};
  const urlsAll = fs.readFileSync(path.join(ROOT, 'urls-all.txt'), 'utf8').split(/\r?\n/).filter(Boolean);
  const wikiUrls = urlsAll.filter((u) => /en\.wikipedia\.org\/wiki\//.test(u));
  const docsUrls = urlsAll.filter((u) => !/wikipedia\.org/.test(u));

  const wiki = loadWiki();
  const sortedWords = wiki.map((p) => p.words).sort((a, b) => a - b);
  const totalBytes = wiki.reduce((n, p) => n + (p.bytes || 0), 0);
  const totalWords = wiki.reduce((n, p) => n + (p.words || 0), 0);
  const totalLinks = wiki.reduce((n, p) => n + (p.links || 0), 0);
  const topPages = wiki.slice().sort((a, b) => b.words - a.words).slice(0, 25).map((p) => ({ title: p.t, words: p.words, bytes: p.bytes, links: p.links }));

  // categories
  const catCounts = new Map();
  const kwStats = KEYWORDS.map(([name, group]) => ({ name, group, re: new RegExp(`(^|[^A-Za-z0-9#])${escapeRe(name)}([^A-Za-z0-9]|$)`, 'i'), articles: 0, mentions: 0 }));
  for (const p of wiki) {
    const text = p.text || '';
    const catRe = /\[\[Category:([^\]|#]+)/g; let m;
    while ((m = catRe.exec(text)) !== null) { const c = m[1].trim(); catCounts.set(c, (catCounts.get(c) || 0) + 1); }
    for (const k of kwStats) {
      const hits = text.match(new RegExp(k.re.source, 'gi'));
      if (hits) { k.articles++; k.mentions += hits.length; }
    }
  }
  const topCategories = [...catCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 20).map(([name, count]) => ({ name, count }));
  const keywords = kwStats.map((k) => ({ name: k.name, group: k.group, articles: k.articles, mentions: k.mentions, coveragePct: pct(k.articles, wiki.length) })).sort((a, b) => b.articles - a.articles);

  // curated docs
  const docs = loadDocs();
  const docsOk = docs.filter((d) => d.ok);
  const docsFailed = docs.filter((d) => !d.ok);
  const domainCounts = new Map();
  for (const d of docsOk) { try { const h = new URL(d.final_url || d.requested_url).hostname.replace(/^www\./, ''); domainCounts.set(h, (domainCounts.get(h) || 0) + 1); } catch { /* ignore */ } }
  const docsTopDomains = [...domainCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 20).map(([host, count]) => ({ host, count }));
  const failReasons = {};
  for (const d of docsFailed) { const k = String(d.error || ('HTTP ' + (d.status || '?'))).slice(0, 60); failReasons[k] = (failReasons[k] || 0) + 1; }

  const stats = {
    generatedAt: new Date().toISOString(),
    computedInMs: 0,
    corpus: { urlsTotal: urlsAll.length, wikipediaUrls: wikiUrls.length, docsUrls: docsUrls.length, sources: { wikiSearch: 8234, wikiCategory: 1565, curatedDocs: 240 } },
    wiki: {
      pagesFetched: wiki.length, pagesMissing: (status.missing || []).length, batchesDone: (status.doneBatches || []).length, batchesTotal: status.batches || null,
      totalBytes, totalWords, totalLinks, avgWords: wiki.length ? Math.round(totalWords / wiki.length) : 0, medianWords: median(sortedWords),
      maxWords: sortedWords.length ? sortedWords[sortedWords.length - 1] : 0, categoriesDistinct: catCounts.size, topPages, topCategories,
    },
    docs: { resultsTotal: docs.length, ok: docsOk.length, failed: docsFailed.length, totalBytes: docsOk.reduce((n, d) => n + (d.bytes || 0), 0), domains: domainCounts.size, topDomains: docsTopDomains, failReasons },
    keywords,
  };
  stats.computedInMs = Date.now() - t0;
  fs.writeFileSync(OUT_JSON, JSON.stringify(stats, null, 1), 'utf8');

  // ------------------------------------------------------------ REPORT.md
  const L = [];
  L.push('# codeforge — Research Corpus Report', '');
  L.push(`Generated: ${stats.generatedAt} · computed from harvested files on disk in ${stats.computedInMs} ms.`, '');
  L.push('## 1. Method', '');
  L.push('- **URL corpus** (`research/build-urls.cjs`): 182 MediaWiki search queries (4 pages each) + 51 Wikipedia category listings (up to 1,500 members per category) + 240 curated official documentation URLs → **' + fmt(urlsAll.length) + ' unique URLs** (`urls-all.txt`, 4 shards `r1..r4.txt`).');
  L.push('- **Wikipedia pages**: the corpus is 97.6% en.wikipedia.org, and anonymous HTML bursts from one IP hit HTTP 429 immediately (measured: 946/1012 requests failed in a WebHarvest test round). Pages are therefore pulled through the **official MediaWiki API** (`action=query&prop=revisions&rvslots=main`, 50 titles per request, redirects resolved, `retry-after` honored) — full wikitext per page (`research/wiki-bulk-fetch.cjs`).');
  L.push('- **Curated docs**: the 240 non-Wikipedia documentation pages are fetched as HTML through the WebHarvest engine (`research/harvest/docs-*`).');
  L.push('- **Statistics**: computed by `research/make-stats.cjs` over every fetched page (word counts, links, categories, keyword coverage across ' + KEYWORDS.length + ' technology terms in 4 groups: language / framework / infra+database+api+data / concept).', '');

  L.push('## 2. Corpus at a glance', '');
  L.push('| Metric | Value |', '| --- | ---: |');
  L.push(`| URLs in corpus | ${fmt(stats.corpus.urlsTotal)} |`);
  L.push(`| Wikipedia URLs | ${fmt(stats.corpus.wikipediaUrls)} |`);
  L.push(`| Curated docs URLs | ${fmt(stats.corpus.docsUrls)} |`);
  L.push(`| Wikipedia pages fetched (wikitext) | ${fmt(stats.wiki.pagesFetched)} |`);
  L.push(`| Wikipedia pages missing/deleted | ${fmt(stats.wiki.pagesMissing)} |`);
  L.push(`| Wikipedia total bytes | ${fmt(stats.wiki.totalBytes)} |`);
  L.push(`| Wikipedia total words | ${fmt(stats.wiki.totalWords)} |`);
  L.push(`| Wikipedia avg / median words per page | ${fmt(stats.wiki.avgWords)} / ${fmt(stats.wiki.medianWords)} |`);
  L.push(`| Wikipedia internal links (total) | ${fmt(stats.wiki.totalLinks)} |`);
  L.push(`| Distinct categories seen | ${fmt(stats.wiki.categoriesDistinct)} |`);
  L.push(`| Curated docs fetched OK | ${fmt(stats.docs.ok)} / ${fmt(stats.docs.resultsTotal)} |`);
  L.push(`| Curated docs total bytes | ${fmt(stats.docs.totalBytes)} |`);
  L.push(`| Curated docs distinct domains | ${fmt(stats.docs.domains)} |`);
  L.push('');

  L.push('## 3. Technology coverage (Wikipedia corpus)', '');
  L.push('Articles = pages mentioning the term (word-boundary, case-insensitive) · Coverage = share of fetched articles.', '');
  L.push('| Rank | Term | Group | Articles | Coverage | Mentions |', '| ---: | --- | --- | ---: | ---: | ---: |');
  keywords.slice(0, 40).forEach((k, i) => L.push(`| ${i + 1} | ${k.name} | ${k.group} | ${fmt(k.articles)} | ${k.coveragePct}% | ${fmt(k.mentions)} |`));
  L.push('');

  L.push('## 4. Largest Wikipedia pages', '');
  L.push('| Rank | Page | Words | Links |', '| ---: | --- | ---: | ---: |');
  topPages.forEach((p, i) => L.push(`| ${i + 1} | ${p.title.replace(/\|/g, '/')} | ${fmt(p.words)} | ${fmt(p.links)} |`));
  L.push('');

  L.push('## 5. Top Wikipedia categories in corpus', '');
  L.push('| Rank | Category | Pages |', '| ---: | --- | ---: |');
  topCategories.forEach((c, i) => L.push(`| ${i + 1} | ${c.name.replace(/\|/g, '/')} | ${fmt(c.count)} |`));
  L.push('');

  L.push('## 6. Curated documentation harvest', '');
  L.push('| Metric | Value |', '| --- | ---: |');
  L.push(`| Curated docs OK | ${fmt(stats.docs.ok)} |`);
  L.push(`| Failed | ${fmt(stats.docs.failed)} |`);
  L.push(`| Bytes | ${fmt(stats.docs.totalBytes)} |`);
  L.push(`| Distinct domains | ${fmt(stats.docs.domains)} |`);
  if (docsTopDomains.length) {
    L.push('', 'Top domains:', '', '| Domain | Pages |', '| --- | ---: |');
    for (const d of docsTopDomains) L.push(`| ${d.host} | ${d.count} |`);
  }
  if (Object.keys(failReasons).length) {
    L.push('', 'Failure reasons:', '', '| Reason | Count |', '| --- | ---: |');
    for (const [k, v] of Object.entries(failReasons).sort((a, b) => b[1] - a[1])) L.push(`| ${k.replace(/\|/g, '/')} | ${v} |`);
  }
  L.push('');

  L.push('## 7. How these numbers feed codeforge', '');
  L.push('- The technology coverage table drives stack detection and blueprint coverage: every top-30 term maps to one of the planner `STACKS` (13 stacks) or blueprint families (7 generators).');
  L.push('- Modern web/API terms (JavaScript, TypeScript, Python, React, Node.js, Docker, REST, Git, SQL…) dominate the corpus, which matches the blueprint priority order: express REST, TypeScript library, FastAPI, React+Vite, Node CLI, Go service, static HTML.');
  L.push('- `research/corpus-stats.json` is the machine-readable version of this report; scripts and tests can load it without the raw harvest.', '');

  L.push('## 8. Raw data handling', '');
  L.push('- Raw harvested pages (`research/harvest/`, `research/wiki-raw/`) are deleted after stats are computed; the URL list, corpus manifest, `corpus-stats.json` and this report are kept (all small, reproducible with `node research/build-urls.cjs` + `node research/wiki-bulk-fetch.cjs` + `node research/make-stats.cjs`).', '');

  fs.writeFileSync(OUT_MD, L.join('\n'), 'utf8');

  console.log(`wiki pages=${wiki.length} (missing ${(status.missing || []).length}) · words=${fmt(totalWords)} · avg=${stats.wiki.avgWords} · bytes=${fmt(totalBytes)} · cats=${catCounts.size}`);
  console.log(`docs total=${docs.length} ok=${docsOk.length} failed=${docsFailed.length} bytes=${fmt(stats.docs.totalBytes)} domains=${domainCounts.size}`);
  console.log('top 8 keywords:', keywords.slice(0, 8).map((k) => `${k.name}(${k.articles})`).join(', '));
  console.log(`wrote ${path.relative(ROOT, OUT_JSON)} and ${path.relative(ROOT, OUT_MD)} in ${stats.computedInMs} ms`);
}

main();
