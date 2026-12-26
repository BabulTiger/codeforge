'use strict';
/**
 * codeforge/semver.cjs — Semantic Versioning 2.0 parse / compare / bump / range matching, zero deps.
 *
 *   parse('1.2.3-beta.1+build.5')  -> { major, minor, patch, prerelease: ['beta', 1], build: ['build', '5'], raw }
 *   compare('1.2.3', '1.10.0')     -> -1
 *   bump('1.2.3', 'minor')         -> '1.3.0'   (major | minor | patch | premajor | preminor | prepatch | prerelease)
 *   satisfies('1.4.2', '^1.2.0')   -> true      (^ ~ >= <= > < = * x AND(space) OR(||) hyphen ranges)
 *   sortVersions([...]) / maxSatisfying(versions, range)
 */
const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+([0-9A-Za-z.-]+))?$/;
const PARTIAL_RE = /^v?(\d+)(?:\.(\d+|x|\*))?(?:\.(\d+|x|\*))?(?:-([0-9A-Za-z.-]+))?(?:\+([0-9A-Za-z.-]+))?$/;

function parse(version) {
  if (version && typeof version === 'object' && version.major !== undefined) return version;
  const m = SEMVER_RE.exec(String(version || '').trim());
  if (!m) return null;
  return {
    major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]),
    prerelease: m[4] ? m[4].split('.').map((p) => (/^\d+$/.test(p) ? Number(p) : p)) : [],
    build: m[5] ? m[5].split('.') : [],
    raw: String(version).trim(),
  };
}

function valid(version) { return parse(version) ? format(parse(version)) : null; }

function format(v) {
  let s = `${v.major}.${v.minor}.${v.patch}`;
  if (v.prerelease && v.prerelease.length) s += '-' + v.prerelease.join('.');
  if (v.build && v.build.length) s += '+' + v.build.join('.');
  return s;
}

function comparePre(a, b) {
  if (!a.length && !b.length) return 0;
  if (!a.length) return 1;   // no prerelease > prerelease
  if (!b.length) return -1;
  const n = Math.max(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const x = a[i]; const y = b[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    if (x === y) continue;
    const nx = typeof x === 'number'; const ny = typeof y === 'number';
    if (nx && ny) return x < y ? -1 : 1;
    if (nx) return -1; // numeric identifiers always lower than alphanumeric
    if (ny) return 1;
    return x < y ? -1 : 1;
  }
  return 0;
}

function compare(a, b) {
  const x = parse(a); const y = parse(b);
  if (!x || !y) throw new Error(`invalid version: ${!x ? a : b}`);
  if (x.major !== y.major) return x.major < y.major ? -1 : 1;
  if (x.minor !== y.minor) return x.minor < y.minor ? -1 : 1;
  if (x.patch !== y.patch) return x.patch < y.patch ? -1 : 1;
  return comparePre(x.prerelease, y.prerelease);
}

function bump(version, type = 'patch', preid = 'beta') {
  const v = parse(version);
  if (!v) throw new Error(`invalid version: ${version}`);
  const nextPre = () => {
    if (v.prerelease.length) {
      const last = v.prerelease[v.prerelease.length - 1];
      if (typeof last === 'number') return [...v.prerelease.slice(0, -1), last + 1];
      return [...v.prerelease, 1];
    }
    return [preid, 1];
  };
  switch (type) {
    case 'major': return format({ ...v, major: v.major + 1, minor: 0, patch: 0, prerelease: [] });
    case 'minor': return format({ ...v, minor: v.minor + 1, patch: 0, prerelease: [] });
    case 'patch': return format({ ...v, patch: v.patch + 1, prerelease: [] });
    case 'premajor': return format({ ...v, major: v.major + 1, minor: 0, patch: 0, prerelease: [preid, 1] });
    case 'preminor': return format({ ...v, minor: v.minor + 1, patch: 0, prerelease: [preid, 1] });
    case 'prepatch': return format({ ...v, patch: v.patch + 1, prerelease: [preid, 1] });
    case 'prerelease': return format({ ...v, prerelease: nextPre() });
    default: throw new Error(`unknown bump type: ${type}`);
  }
}

/** Parse a partial ("1", "1.2", "1.x") into {major, minor, patch} with null for wildcards. */
function parsePartial(text) {
  const m = PARTIAL_RE.exec(String(text || '').trim());
  if (!m) return null;
  const num = (s) => (s === undefined || s === 'x' || s === '*' ? null : Number(s));
  return { major: num(m[1]), minor: num(m[2]), patch: num(m[3]), prerelease: m[4] ? m[4].split('.').map((p) => (/^\d+$/.test(p) ? Number(p) : p)) : [] };
}

function cmpSimple(v, op, target) {
  const c = compare(v, target);
  switch (op) {
    case '>': return c > 0;
    case '>=': return c >= 0;
    case '<': return c < 0;
    case '<=': return c <= 0;
    case '=': case '==': return c === 0;
    default: return false;
  }
}

function expandComparator(token) {
  // returns array of boolean-test functions
  const t = token.trim();
  if (!t || t === '*' || t === 'x' || t === 'X') return [() => true];
  let m;
  if ((m = /^(\^|~>?)\s*(.+)$/.exec(t))) {
    const op = m[1]; const p = parsePartial(m[2]);
    if (!p) return [() => false];
    if (op === '^') {
      const lo = `${p.major}.${p.minor === null ? 0 : p.minor}.${p.patch === null ? 0 : p.patch}`;
      let hi;
      if (p.major > 0) hi = `${p.major + 1}.0.0-0`;
      else if (p.minor !== null && p.minor > 0) hi = `0.${p.minor + 1}.0-0`;
      else if (p.minor === null) hi = `1.0.0-0`;
      else hi = `0.0.${(p.patch || 0) + 1}-0`;
      return [(v) => cmpSimple(v, '>=', lo) && cmpSimple(v, '<', hi)];
    }
    // tilde: ~1.2.3 → >=1.2.3 <1.3.0 ; ~1.2 → >=1.2.0 <1.3.0 ; ~1 → >=1.0.0 <2.0.0
    const lo = `${p.major}.${p.minor === null ? 0 : p.minor}.${p.patch === null ? 0 : p.patch}`;
    const hi = p.minor === null ? `${p.major + 1}.0.0-0` : `${p.major}.${p.minor + 1}.0-0`;
    return [(v) => cmpSimple(v, '>=', lo) && cmpSimple(v, '<', hi)];
  }
  if ((m = /^(>=|<=|>|<|=|==)?\s*(.+)$/.exec(t))) {
    const op = m[1] || '=';
    const p = parsePartial(m[2]);
    if (!p) return [() => false];
    if (p.minor === null || p.patch === null) {
      // wildcard range: 1.x → >=1.0.0 <2.0.0 ; 1.2.x → >=1.2.0 <1.3.0
      const lo = `${p.major}.${p.minor === null ? 0 : p.minor}.0`;
      if (op === '=' || op === '==' || !op) {
        const hi = p.minor === null ? `${p.major + 1}.0.0-0` : `${p.major}.${p.minor + 1}.0-0`;
        return [(v) => cmpSimple(v, '>=', lo) && cmpSimple(v, '<', hi)];
      }
      const target = p.minor === null ? `${p.major}.0.0` : `${p.major}.${p.minor}.0`;
      return [(v) => cmpSimple(v, op, target)];
    }
    const target = `${p.major}.${p.minor}.${p.patch}${p.prerelease.length ? '-' + p.prerelease.join('.') : ''}`;
    return [(v) => cmpSimple(v, op, target)];
  }
  return [() => false];
}

function parseRange(range) {
  const text = String(range || '*').trim();
  // hyphen range: "1.2.3 - 2.3.4"
  const hy = /^(\S+)\s+-\s+(\S+)$/.exec(text);
  if (hy) return [[(v) => cmpSimple(v, '>=', hy[1]) && cmpSimple(v, '<=', hy[2])]];
  return text.split('||').map((part) => {
    const tokens = part.trim().split(/\s+/).filter(Boolean);
    if (!tokens.length) return [() => true];
    const tests = [];
    for (const tok of tokens) {
      // allow comparator with glue: ">=1.2.3"
      tests.push(...expandComparator(tok));
    }
    return tests;
  });
}

function satisfies(version, range) {
  const v = parse(version);
  if (!v) return false;
  // Prerelease versions only satisfy ranges whose comparators mention a prerelease with the same [major,minor,patch]
  const sets = parseRange(range);
  for (const tests of sets) {
    if (!tests.every((fn) => fn(version))) continue;
    if (v.prerelease.length) {
      const rangeStr = String(range || '');
      if (!/-\w/.test(rangeStr)) continue; // no prerelease comparator in range → exclude prereleases
    }
    return true;
  }
  return false;
}

function sortVersions(list, descending = false) {
  return list.slice().sort((a, b) => (descending ? -1 : 1) * compare(a, b));
}

function maxSatisfying(versions, range) {
  const ok = versions.filter((v) => valid(v) && satisfies(v, range)).map((v) => valid(v));
  if (!ok.length) return null;
  return sortVersions(ok).pop();
}

module.exports = { parse, valid, format, compare, bump, satisfies, parseRange, sortVersions, maxSatisfying, parsePartial };
