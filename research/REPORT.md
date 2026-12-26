# codeforge — Research Corpus Report

Generated: 2026-12-26T05:00:16.560Z · computed from harvested files on disk in 23423 ms.

## 1. Method

- **URL corpus** (`research/build-urls.cjs`): 182 MediaWiki search queries (4 pages each) + 51 Wikipedia category listings (up to 1,500 members per category) + 240 curated official documentation URLs → **10,039 unique URLs** (`urls-all.txt`, 4 shards `r1..r4.txt`).
- **Wikipedia pages**: the corpus is 97.6% en.wikipedia.org, and anonymous HTML bursts from one IP hit HTTP 429 immediately (measured: 946/1012 requests failed in a WebHarvest test round). Pages are therefore pulled through the **official MediaWiki API** (`action=query&prop=revisions&rvslots=main`, 50 titles per request, redirects resolved, `retry-after` honored) — full wikitext per page (`research/wiki-bulk-fetch.cjs`).
- **Curated docs**: the 240 non-Wikipedia documentation pages are fetched as HTML through the WebHarvest engine (`research/harvest/docs-*`).
- **Statistics**: computed by `research/make-stats.cjs` over every fetched page (word counts, links, categories, keyword coverage across 98 technology terms in 4 groups: language / framework / infra+database+api+data / concept).

## 2. Corpus at a glance

| Metric | Value |
| --- | ---: |
| URLs in corpus | 10,039 |
| Wikipedia URLs | 9,799 |
| Curated docs URLs | 240 |
| Wikipedia pages fetched (wikitext) | 9,758 |
| Wikipedia pages missing/deleted | 0 |
| Wikipedia total bytes | 244,970,523 |
| Wikipedia total words | 36,824,032 |
| Wikipedia avg / median words per page | 3,774 / 1,748 |
| Wikipedia internal links (total) | 1,019,825 |
| Distinct categories seen | 17,429 |
| Curated docs fetched OK | 235 / 240 |
| Curated docs total bytes | 71,393,317 |
| Curated docs distinct domains | 85 |

## 3. Technology coverage (Wikipedia corpus)

Articles = pages mentioning the term (word-boundary, case-insensitive) · Coverage = share of fetched articles.

| Rank | Term | Group | Articles | Coverage | Mentions |
| ---: | --- | --- | ---: | ---: | ---: |
| 1 | HTTP | data | 7,805 | 80% | 130,702 |
| 2 | HTML | language | 7,065 | 72.4% | 77,243 |
| 3 | programming language | concept | 3,671 | 37.6% | 27,511 |
| 4 | R | language | 3,587 | 36.8% | 24,010 |
| 5 | PHP | language | 2,953 | 30.3% | 15,465 |
| 6 | GitHub | infra | 2,634 | 27% | 22,447 |
| 7 | operating system | concept | 2,449 | 25.1% | 11,508 |
| 8 | Linux | infra | 2,419 | 24.8% | 29,342 |
| 9 | database | concept | 2,190 | 22.4% | 15,101 |
| 10 | Java | language | 2,124 | 21.8% | 26,793 |
| 11 | API | concept | 2,066 | 21.2% | 10,378 |
| 12 | testing | concept | 1,900 | 19.5% | 10,560 |
| 13 | Go | language | 1,881 | 19.3% | 7,093 |
| 14 | open-source software | concept | 1,751 | 17.9% | 3,382 |
| 15 | algorithm | concept | 1,736 | 17.8% | 13,906 |
| 16 | C++ | language | 1,608 | 16.5% | 10,746 |
| 17 | compiler | concept | 1,506 | 15.4% | 9,282 |
| 18 | Python | language | 1,455 | 14.9% | 11,024 |
| 19 | JavaScript | language | 1,397 | 14.3% | 7,703 |
| 20 | REST | api | 1,129 | 11.6% | 2,152 |
| 21 | XML | data | 1,004 | 10.3% | 5,526 |
| 22 | Shell | language | 859 | 8.8% | 4,973 |
| 23 | Ruby | language | 852 | 8.7% | 5,411 |
| 24 | SQL | language | 817 | 8.4% | 8,547 |
| 25 | authentication | concept | 747 | 7.7% | 3,439 |
| 26 | C# | language | 738 | 7.6% | 2,951 |
| 27 | object-oriented programming | concept | 735 | 7.5% | 1,977 |
| 28 | software engineering | concept | 721 | 7.4% | 2,002 |
| 29 | computer security | concept | 717 | 7.3% | 1,500 |
| 30 | debugging | concept | 639 | 6.5% | 1,902 |
| 31 | data structure | concept | 633 | 6.5% | 1,637 |
| 32 | CSS | language | 600 | 6.1% | 5,309 |
| 33 | machine learning | concept | 579 | 5.9% | 2,476 |
| 34 | Rust | language | 569 | 5.8% | 4,329 |
| 35 | Git | infra | 547 | 5.6% | 3,729 |
| 36 | asynchronous | concept | 491 | 5% | 1,675 |
| 37 | functional programming | concept | 488 | 5% | 1,521 |
| 38 | JSON | data | 454 | 4.7% | 1,876 |
| 39 | concurrency | concept | 422 | 4.3% | 1,331 |
| 40 | distributed computing | concept | 415 | 4.3% | 874 |

## 4. Largest Wikipedia pages

| Rank | Page | Words | Links |
| ---: | --- | ---: | ---: |
| 1 | Glossary of baseball terms | 90,968 | 2,735 |
| 2 | List of accidents and incidents involving commercial aircraft | 74,022 | 2,382 |
| 3 | List of British generals and brigadiers | 65,486 | 4,720 |
| 4 | List of In Our Time programmes | 64,929 | 7,044 |
| 5 | List of association football stadiums by country | 63,799 | 9,909 |
| 6 | Lockheed Martin F-35 Lightning II | 63,568 | 786 |
| 7 | 2026 Serbian parliamentary election | 63,250 | 1,254 |
| 8 | 2020–2021 China–India skirmishes | 62,543 | 613 |
| 9 | Rafael Nadal | 62,536 | 1,270 |
| 10 | Android (operating system) | 61,970 | 1,306 |
| 11 | Walmart | 61,884 | 923 |
| 12 | Affordable Care Act | 61,173 | 911 |
| 13 | COVID-19 pandemic | 60,291 | 854 |
| 14 | Border control | 57,895 | 1,438 |
| 15 | List of compositions by Jean Sibelius | 56,585 | 1,057 |
| 16 | Michael Schumacher | 55,569 | 1,352 |
| 17 | TikTok | 55,495 | 919 |
| 18 | List of unicorn startup companies | 55,294 | 1,221 |
| 19 | Genovese crime family | 55,078 | 788 |
| 20 | List of commercial video games with later released source code | 54,255 | 2,128 |
| 21 | List of x86 instructions | 53,297 | 659 |
| 22 | File Allocation Table | 53,251 | 1,268 |
| 23 | Elon Musk | 52,663 | 1,046 |
| 24 | Joseph Lister | 52,077 | 873 |
| 25 | Wikipedia | 51,935 | 964 |

## 5. Top Wikipedia categories in corpus

| Rank | Category | Pages |
| ---: | --- | ---: |
| 1 | Living people | 362 |
| 2 | Computer networking | 234 |
| 3 | Cryptography | 216 |
| 4 | Software using the MIT license | 208 |
| 5 | Software using the Apache license | 200 |
| 6 | Software using the GNU General Public License | 188 |
| 7 | Cross-platform software | 178 |
| 8 | Programming languages | 172 |
| 9 | Cross-platform free software | 171 |
| 10 | Cloud computing | 167 |
| 11 | Computer security | 160 |
| 12 | Algorithms | 142 |
| 13 | Integrated development environments | 139 |
| 14 | Software using the BSD license | 128 |
| 15 | Web frameworks | 123 |
| 16 | Free software programmed in C | 116 |
| 17 | Linux distributions | 109 |
| 18 | Year of birth missing (living people) | 106 |
| 19 | C++ | 102 |
| 20 | Articles with example Java code | 100 |

## 6. Curated documentation harvest

| Metric | Value |
| --- | ---: |
| Curated docs OK | 235 |
| Failed | 5 |
| Bytes | 71,393,317 |
| Distinct domains | 85 |

Top domains:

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
| nextjs.org | 4 |
| vuejs.org | 4 |
| svelte.dev | 4 |
| angular.dev | 4 |
| tailwindcss.com | 4 |
| typescriptlang.org | 4 |
| go.dev | 4 |
| postgresql.org | 4 |
| rfc-editor.org | 4 |
| docs.docker.com | 4 |
| modelcontextprotocol.io | 4 |
| fastapi.tiangolo.com | 3 |

Failure reasons:

| Reason | Count |
| --- | ---: |
| HTTP status 404 | 4 |
| request failed: Range consisting of offset and length are ou | 1 |

## 7. How these numbers feed codeforge

- The technology coverage table drives stack detection and blueprint coverage: every top-30 term maps to one of the planner `STACKS` (13 stacks) or blueprint families (7 generators).
- Modern web/API terms (JavaScript, TypeScript, Python, React, Node.js, Docker, REST, Git, SQL…) dominate the corpus, which matches the blueprint priority order: express REST, TypeScript library, FastAPI, React+Vite, Node CLI, Go service, static HTML.
- `research/corpus-stats.json` is the machine-readable version of this report; scripts and tests can load it without the raw harvest.

## 8. Raw data handling

- Raw harvested pages (`research/harvest/`, `research/wiki-raw/`) are deleted after stats are computed; the URL list, corpus manifest, `corpus-stats.json` and this report are kept (all small, reproducible with `node research/build-urls.cjs` + `node research/wiki-bulk-fetch.cjs` + `node research/make-stats.cjs`).
