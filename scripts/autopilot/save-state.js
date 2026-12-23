#!/usr/bin/env node
/**
 * Commit state/ and push it, whatever else was pushed meanwhile.
 *
 *   node scripts/autopilot/save-state.js "state: autopilot 2026-12-23"
 *
 * It was `git pull --rebase || true; git push`: when both sides had touched
 * the same JSON the rebase stopped on a conflict, the push failed, and what
 * the run had posted was forgotten (22 Dec 2026). JSON files changed on both
 * sides are now merged by their entries, so neither side's posts are lost.
 */
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const idOf = (x) => (isObj(x) ? (x.at && x.event ? `${x.at}|${x.event}|${x.id || ''}` : x.id != null ? `id:${x.id}` : JSON.stringify(x)) : JSON.stringify(x));

/** Three-way merge of JSON values; where both changed the same plain value, ours. */
function merge3(base, ours, theirs) {
  if (same(ours, theirs) || same(theirs, base)) return ours;
  if (same(ours, base)) return theirs;
  if (isObj(ours) && isObj(theirs)) {
    const b = isObj(base) ? base : {};
    const out = {};
    for (const k of new Set([...Object.keys(theirs), ...Object.keys(ours)])) {
      // gone from one side and untouched on the other: it was deleted
      if (!(k in ours)) { if (!(k in b) || !same(b[k], theirs[k])) out[k] = theirs[k]; continue; }
      if (!(k in theirs)) { if (!(k in b) || !same(b[k], ours[k])) out[k] = ours[k]; continue; }
      out[k] = merge3(b[k], ours[k], theirs[k]);
    }
    return out;
  }
  if (Array.isArray(ours) && Array.isArray(theirs)) {
    const index = (list) => new Map((Array.isArray(list) ? list : []).map((x) => [idOf(x), x]));
    const [b, o, t] = [index(base), index(ours), index(theirs)];
    const out = [];
    for (const [k, x] of t) {
      if (o.has(k)) out.push(merge3(b.get(k), o.get(k), x));
      else if (!b.has(k) || !same(b.get(k), x)) out.push(x);
    }
    for (const [k, x] of o) if (!t.has(k) && (!b.has(k) || !same(b.get(k), x))) out.push(x);
    return out;
  }
  return ours;
}

function main(message, { cwd = path.join(__dirname, '..', '..'), log = console.log } = {}) {
  const git = (...args) => spawnSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  const must = (...args) => {
    const r = git(...args);
    if (r.status !== 0) throw new Error(`git ${args[0]} failed: ${`${r.stdout}${r.stderr}`.trim().slice(-300)}`);
    return r.stdout.trim();
  };
  git('config', 'user.name', 'autopilot');
  git('config', 'user.email', 'actions@users.noreply.github.com');
  must('add', 'state');
  if (git('diff', '--cached', '--quiet').status !== 0) must('commit', '-q', '-m', message);
  const branch = must('rev-parse', '--abbrev-ref', 'HEAD');
  const remote = `origin/${branch}`;
  const names = (a, b) => new Set(must('diff', '--name-only', '--no-renames', a, b, '--', 'state').split('\n').filter(Boolean));
  const show = (ref, f) => { const r = git('show', `${ref}:${f}`); return r.status === 0 ? r.stdout : null; };

  for (let attempt = 1; attempt <= 5; attempt++) {
    must('fetch', '-q', 'origin', `+refs/heads/${branch}:refs/remotes/${remote}`);
    if (git('merge-base', '--is-ancestor', remote, 'HEAD').status !== 0) {
      let base = git('merge-base', 'HEAD', remote).stdout.trim();
      if (!base) { git('fetch', '-q', '--unshallow', 'origin', branch); base = must('merge-base', 'HEAD', remote); }
      const ours = names(base, 'HEAD');
      const both = [...names(base, remote)].filter((f) => ours.has(f));
      // Conflicts are expected here: every file both sides changed is rebuilt below.
      git('merge', '--no-commit', '--no-ff', '-q', remote);
      for (const f of both) {
        const [b, o, t] = [show(base, f), show('HEAD', f), show(remote, f)];
        let text = o ?? t;
        if (/\.json$/.test(f) && o && t) {
          const read = (s) => JSON.parse(s.replace(/^\uFEFF/, ''));
          text = `${JSON.stringify(merge3(b ? read(b) : undefined, read(o), read(t)), null, 2)}\n`;
        }
        if (o === null && t === null) continue;
        fs.mkdirSync(path.dirname(path.join(cwd, f)), { recursive: true });
        fs.writeFileSync(path.join(cwd, f), text);
        must('add', '--', f);
      }
      const left = must('diff', '--name-only', '--diff-filter=U');
      if (left) { git('merge', '--abort'); throw new Error(`cannot merge ${left.split('\n').join(', ')}`); }
      must('commit', '-q', '-m', `${message} (merged with a newer state)`);
      log(`merged ${both.length} state file(s) with what was saved meanwhile`);
    }
    if (git('push', '-q', 'origin', `HEAD:${branch}`).status === 0) { log('state pushed'); return; }
    log(`push ${attempt} was refused, trying again`);
  }
  throw new Error('the state could not be pushed after 5 tries');
}

if (require.main === module) {
  try {
    main(process.argv[2] || `state: autopilot ${new Date().toISOString().slice(0, 10)}`);
  } catch (e) {
    console.error(`save-state: ${e.message}`);
    process.exit(1);
  }
}

module.exports = { merge3, main };
