'use strict';
// Line diff between a file's text before Claude's edit (the baseline) and its text now.
// Lines are split on '\n' only, so '\r' stays part of a line and join('\n') gives the text back exactly.

const MAX_EDIT_DISTANCE = 4000; // past this the changed middle is shown as one change

function splitLines(text) {
  return text.split('\n');
}

// Myers O((N+M)D) shortest edit script. Returns ops ('=', '-', '+') or null when D exceeds maxD.
function myers(a, b, maxD) {
  const n = a.length, m = b.length, max = n + m, off = max + 1;
  const v = new Int32Array(2 * max + 3);
  const trace = [];
  for (let d = 0; d <= max; d++) {
    if (d > maxD) return null;
    trace.push(v.slice(off - d - 1, off + d + 2)); // v before step d, for k in [-(d+1), d+1]
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[off + k - 1] < v[off + k + 1]) ? v[off + k + 1] : v[off + k - 1] + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) { x++; y++; }
      v[off + k] = x;
      if (x >= n && y >= m) return backtrack(trace, d, n, m);
    }
  }
  return null;
}

function backtrack(trace, dEnd, n, m) {
  const ops = [];
  let x = n, y = m;
  for (let d = dEnd; d > 0; d--) {
    const prev = (k) => trace[d][k + d + 1];
    const k = x - y;
    const prevK = k === -d || (k !== d && prev(k - 1) < prev(k + 1)) ? k + 1 : k - 1;
    const prevX = prev(prevK), prevY = prevX - prevK;
    while (x > prevX && y > prevY) { ops.push('='); x--; y--; }
    ops.push(x === prevX ? '+' : '-');
    x = prevX; y = prevY;
  }
  while (x > 0 && y > 0) { ops.push('='); x--; y--; }
  return ops.reverse();
}

// Hunks turning `oldLines` into `newLines`: { oldStart, oldLines, newStart, newLines }, in file order.
function hunks(oldLines, newLines) {
  let start = 0;
  while (start < oldLines.length && start < newLines.length && oldLines[start] === newLines[start]) start++;
  let endOld = oldLines.length, endNew = newLines.length;
  while (endOld > start && endNew > start && oldLines[endOld - 1] === newLines[endNew - 1]) { endOld--; endNew--; }
  const a = oldLines.slice(start, endOld), b = newLines.slice(start, endNew);
  if (a.length === 0 && b.length === 0) return [];

  const ops = myers(a, b, MAX_EDIT_DISTANCE);
  if (!ops) return [{ oldStart: start, oldLines: a, newStart: start, newLines: b }];

  const out = [];
  let i = 0, j = 0, cur = null;
  for (const op of ops) {
    if (op === '=') {
      if (cur) { out.push(cur); cur = null; }
      i++; j++;
      continue;
    }
    if (!cur) cur = { oldStart: start + i, oldLines: [], newStart: start + j, newLines: [] };
    if (op === '-') cur.oldLines.push(a[i++]);
    else cur.newLines.push(b[j++]);
  }
  if (cur) out.push(cur);
  return out;
}

function hunksOf(oldText, newText) {
  return hunks(splitLines(oldText), splitLines(newText));
}

// The baseline with one hunk taken as the new version (accept).
function acceptHunk(oldText, hunk) {
  const lines = splitLines(oldText);
  lines.splice(hunk.oldStart, hunk.oldLines.length, ...hunk.newLines);
  return lines.join('\n');
}

// The current text with one hunk put back to the old version (reject).
function rejectHunk(newText, hunk) {
  const lines = splitLines(newText);
  lines.splice(hunk.newStart, hunk.newLines.length, ...hunk.oldLines);
  return lines.join('\n');
}

// The smallest [start, end) range of `from` to replace with `insert` to get `to`.
function minimalReplace(from, to) {
  let s = 0;
  while (s < from.length && s < to.length && from[s] === to[s]) s++;
  let ef = from.length, et = to.length;
  while (ef > s && et > s && from[ef - 1] === to[et - 1]) { ef--; et--; }
  return { start: s, end: ef, insert: to.slice(s, et) };
}

// Index of the hunk at a 0-based line of the current text (its changed lines, or the line where lines were removed).
function hunkAtLine(list, line) {
  return list.findIndex((h) => {
    const last = h.newStart + Math.max(h.newLines.length, 1) - 1;
    return line >= h.newStart && line <= last;
  });
}

module.exports = { splitLines, hunks, hunksOf, acceptHunk, rejectHunk, minimalReplace, hunkAtLine };
