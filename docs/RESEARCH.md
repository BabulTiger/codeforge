# Research (`docs/RESEARCH.md`)

The stack detection, blueprint priorities and planner defaults in codeforge were grounded in a 10,000+ URL research corpus. Full method and tables live in [`research/REPORT.md`](../research/REPORT.md); machine-readable numbers live in [`research/corpus-stats.json`](../research/corpus-stats.json).

## Pipeline (all scripts in `research/`)

| Step | Script | Output | Result |
| --- | --- | --- | --- |
| 1. Build URL corpus | `build-urls.cjs` | `urls-all.txt`, `sources-list.json`, `corpus-manifest.json`, `r1..r4.txt` | **10,039 unique URLs** (9,799 Wikipedia + 240 curated docs) from 182 MediaWiki search queries (4 pages each), 51 category listings, and curated official documentation URLs |
| 2. Fetch Wikipedia pages | `wiki-bulk-fetch.cjs` | `wiki-raw/pages.ndjson` (deleted after stats), `wiki-bulk-status.json` | 9,758 pages · full wikitext · 196 batches × 50 titles · 2 workers · 0 missing · `retry-after` honored |
| 3a. Fetch curated docs | `harvest-driver.cjs` (WebHarvest engine) | `harvest/docs-p1/results.json` (deleted after stats) | **235 / 240 OK** (4 × 404, 1 range error) · 85 domains |
| 3b. Stats + report | `make-stats.cjs` | `corpus-stats.json`, `REPORT.md` | computed in ~23 s over ~245 MB wikitext + 71 MB docs HTML |

## Why Wikipedia is fetched via the MediaWiki API

The URL corpus is 97.6% `en.wikipedia.org`. A first WebHarvest pass with 4 shards × 48 concurrent HTML requests from one IP hit Wikipedia's rate limiter immediately:

- r1-p1 round 1: 288 ok / 1,012 failed — **946 of 1,012 failures were HTTP 429** (Wikimedia Error page).
- The REST summary endpoint answered `200`, the action API answered `429` with `retry-after: 27` — a short, recoverable cooldown.

So the pipeline uses the officially supported bulk route: `action=query&prop=revisions&rvslots=main&redirects=1` with 50 titles per request, concurrency 2, a 180 ms gap, and `retry-after` honored on 429/5xx (up to 9 retries). Throughput measured: **0.75–0.83 batches/s** → 196 batches in ~4 minutes.

## Corpus at a glance (computed from the harvested files)

| Metric | Value |
| --- | ---: |
| URLs in corpus | 10,039 |
| Wikipedia URLs / fetched pages / missing | 9,799 / 9,758 / 0 |
| Wikipedia total words | 36,824,032 |
| Wikipedia total bytes | 244,970,523 |
| Average / median words per page | 3,774 / 1,748 |
| Wikipedia internal links (`[[…]]`) | 1,019,825 |
| Distinct categories seen | 17,429 |
| Curated docs OK / total | 235 / 240 |
| Curated docs bytes / domains | 71,393,317 / 85 |

## Top technology coverage (share of 9,758 Wikipedia articles mentioning the term)

| # | Term | Articles | Coverage |
| ---: | --- | ---: | ---: |
| 1 | HTTP | 7,805 | 80.0% |
| 2 | HTML | 7,065 | 72.4% |
| 3 | programming language | 3,671 | 37.6% |
| 4 | R | 3,587 | 36.8% |
| 5 | PHP | 2,953 | 30.3% |
| 6 | GitHub | 2,634 | 27.0% |
| 7 | operating system | 2,449 | 25.1% |
| 8 | Linux | 2,419 | 24.8% |
| 9 | database | 2,190 | 22.4% |
| 10 | Java | 2,124 | 21.8% |
| 11 | API | 2,066 | 21.2% |
| 12 | testing | 1,900 | 19.5% |
| 13 | Go | 1,881 | 19.3% |
| 18 | Python | 1,455 | 14.9% |
| 19 | JavaScript | 1,397 | 14.3% |
| 20 | REST | 1,129 | 11.6% |
| 24 | SQL | 817 | 8.4% |
| 34 | Rust | 569 | 5.8% |
| 35 | Git | 547 | 5.6% |

(Full 98-term table in `research/REPORT.md` §3. Counting rule: case-insensitive, word-boundary, 68 of the terms are grouped as language / framework / infra / database / api / data / concept.)

## Curated docs top domains

| Domain | Pages |
| --- | ---: |
| developer.mozilla.org | 34 |
| nodejs.org | 21 |
| web.dev | 12 |
| w3.org | 9 |
| react.dev | 9 |
| docs.python.org | 9 |
| doc.rust-lang.org | 7 |
| git-scm.com | 5 |
| nextjs.org / vuejs.org / svelte.dev / angular.dev / tailwindcss.com / typescriptlang.org / go.dev / postgresql.org / rfc-editor.org / docs.docker.com / modelcontextprotocol.io | 4 each |
| fastapi.tiangolo.com | 3 |

## How the findings shaped codeforge

- 13 planner stacks (Next.js, React+Vite, Vue, SvelteKit, Express, FastAPI, Django, Flask, Go, Rust, TS library, static HTML, CLI) cover the dominant web/API languages and runtimes in the corpus.
- 7 blueprints prioritize: Express REST, TypeScript library, FastAPI, React+Vite, CLI tool, Go service, static HTML.
- Verification defaults (`node --test`, pytest, vitest, go test) follow the test runners named most in the docs corpus.

## Reproduce / raw data policy

Raw pages (`research/harvest/`, `research/wiki-raw/`, logs) are deleted after stats are computed; the repository keeps `urls-all.txt`, `r1..r4.txt`, `docs-urls.txt`, `sources-list.json`, `corpus-manifest.json`, `corpus-stats.json`, `REPORT.md` and the three scripts. Rebuild from scratch:

```bash
cd research
node build-urls.cjs
node wiki-bulk-fetch.cjs
node harvest-driver.cjs docs-urls.txt docs 240 '{"concurrency":24,"timeout_ms":20000,"deadline_ms":300000}'
node make-stats.cjs
```

## Limits (honest)

- Wikipedia wikitext was counted in raw bytes/words including markup; word counts are a regex estimate (`[A-Za-z0-9_]+`), good for relative comparisons, not prose word counts.
- Single-letter terms like `R` and short terms like `Go` have some false matches from ordinary words (word-boundary reduces but does not remove them).
- The search-query portion of the corpus pulls general encyclopedia articles (the largest pages are lists like "Glossary of baseball terms"), because Wikipedia search returns broad topics; category members and curated docs are more tech-focused. The keyword coverage table is the reliable signal, not the "largest pages" list.
- 5 of 240 curated docs failed (4 × HTTP 404 — dead links in the curated list, 1 × range error).
