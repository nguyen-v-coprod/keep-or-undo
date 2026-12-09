'use strict';
// The Agent Changes list's filter, written like VS Code's "files to include" box: terms separated by commas,
// a leading ! leaves matching files out. A term without * ? [ { is looked for anywhere in the path, case
// ignored ("src/", "verify", ".c"); a term with them is a glob:
//   *.c         any .c file, in any folder (a glob without / matches a file or folder name anywhere)
//   src/**      everything under the workspace's src folder (a glob with / starts at the workspace folder)
//   src/*.{c,h} .c and .h files right in src
//   **/test     any folder named test, with all it holds
// Paths are the ones the list shows: workspace-relative, with / between folders.

const GLOB = /[*?[{]/;

// The regex source for one glob, without anchors.
function globSource(g) {
  let re = '';
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === '*') {
      if (g[i + 1] === '*') {
        i++;
        if (g[i + 1] === '/') { i++; re += '(?:.*/)?'; } else re += '.*';
      } else re += '[^/]*';
    } else if (c === '?') re += '[^/]';
    else if (c === '{') {
      const end = g.indexOf('}', i);
      if (end < 0) { re += '\\{'; continue; }
      re += '(?:' + g.slice(i + 1, end).split(',').map(globSource).join('|') + ')';
      i = end;
    } else if (c === '[') {
      const end = g.indexOf(']', i + 2);
      if (end < 0) { re += '\\['; continue; }
      const body = g.slice(i + 1, end).replace(/\\/g, '\\\\');
      re += '[' + (body[0] === '!' ? '^' + body.slice(1) : body) + ']';
      i = end;
    } else re += c.replace(/[.+^$()|\\\]}]/g, '\\$&');
  }
  return re;
}

// Commas inside { } belong to the glob.
function splitTerms(text) {
  const out = [];
  let depth = 0, cur = '';
  for (const c of String(text || '')) {
    if (c === '{') depth++;
    else if (c === '}') depth = Math.max(0, depth - 1);
    if (c === ',' && depth === 0) { out.push(cur); cur = ''; } else cur += c;
  }
  out.push(cur);
  return out.map((t) => t.trim()).filter(Boolean);
}

function termMatcher(term) {
  const t = term.replace(/\\/g, '/').replace(/^\.\//, '');
  if (!GLOB.test(t)) {
    const needle = t.toLowerCase();
    return (p) => p.toLowerCase().includes(needle);
  }
  const g = t.replace(/\/+$/, '');
  const anchored = g.includes('/');
  try {
    const re = new RegExp((anchored ? '^' : '(?:^|/)') + globSource(g.replace(/^\//, '')) + '(?:/.*)?$', 'i');
    return (p) => re.test(p);
  } catch {
    const needle = t.toLowerCase();
    return (p) => p.toLowerCase().includes(needle);
  }
}

// A test for workspace-relative paths; `empty` when the text filters nothing out.
function compile(text) {
  const include = [], exclude = [];
  for (const term of splitTerms(text)) {
    if (term[0] === '!') { if (term.length > 1) exclude.push(termMatcher(term.slice(1).trim())); } else include.push(termMatcher(term));
  }
  const test = (rel) => {
    const p = String(rel).replace(/\\/g, '/');
    return (!include.length || include.some((m) => m(p))) && !exclude.some((m) => m(p));
  };
  test.empty = !include.length && !exclude.length;
  return test;
}

module.exports = { compile };
