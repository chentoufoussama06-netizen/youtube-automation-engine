/**
 * A few finished, checked shorts kept back for a day that finds no story
 * (lanes.js `reserve`). Viral Vault has to post every day (the owner, 23 Dec
 * 2026), and on 17 and 20 Dec its runs ended with "no story survived
 * verification". A short goes in only with `reviewed` set, exactly like one
 * that is posted, and passes the video gate again on its way out.
 *
 * The videos (~100 MB each) are assets of the DRAFT release `reserve`: a draft
 * is seen only by people who can write to the repository. Their list is
 * <dataRoot>/reserve.json; the narration, credits and title are already in
 * shorts/copy and queue.json, like any other story's.
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const RELEASE = 'reserve';
const sha = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const said = (r) => String(r.stderr || r.stdout || '').trim().slice(0, 160);

/** `gh` runs the GitHub CLI and returns { status, stdout, stderr }. */
function reserveOf({ dir, gh, log = () => {} }) {
  const file = path.join(dir, 'reserve.json');
  const list = () => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return []; } };
  const write = (v) => fs.writeFileSync(file, `${JSON.stringify(v, null, 2)}\n`);
  const drop = (id) => write(list().filter((x) => x.id !== id));

  /** Keep a finished short. True once it is stored; the local video is then removed. */
  function put(made) {
    if (!made?.reviewed) { log('reserve: refused a short whose photos were never checked'); return false; }
    if (gh(['release', 'view', RELEASE]).status !== 0) {
      const r = gh(['release', 'create', RELEASE, '--draft', '--title', 'Reserve shorts (private)', '--notes', 'Finished shorts for a day without a story. Leave this a draft.']);
      if (r.status !== 0) { log(`reserve: no release (${said(r)})`); return false; }
    }
    const asset = path.basename(made.video);
    const up = gh(['release', 'upload', RELEASE, made.video, '--clobber']);
    if (up.status !== 0) { log(`reserve: ${made.id} not stored (${said(up)})`); return false; }
    write([...list().filter((x) => x.id !== made.id),
      { id: made.id, title: made.title, seconds: made.seconds, reviewed: true, asset, sha256: sha(made.video), at: new Date().toISOString() }]);
    fs.rmSync(made.video, { force: true });
    log(`reserve: ${made.id} kept, ${list().length} in stock`);
    return true;
  }

  /** The oldest kept short, its video back in `videoDir`; null when there is none. `posted(id)` skips one already up. */
  function take(videoDir, posted = () => false) {
    for (const x of list()) {
      if (posted(x.id)) { drop(x.id); continue; }
      fs.mkdirSync(videoDir, { recursive: true });
      const r = gh(['release', 'download', RELEASE, '-p', x.asset, '-D', videoDir, '--clobber']);
      // GitHub not answering: the short stays in stock for the next run
      if (r.status !== 0) { log(`reserve: ${x.id} not fetched (${said(r)})`); continue; }
      const video = path.join(videoDir, x.asset);
      if (sha(video) !== x.sha256) { fs.rmSync(video, { force: true }); drop(x.id); log(`reserve: ${x.id} is not the file that was checked; dropped`); continue; }
      return { id: x.id, title: x.title, seconds: x.seconds, video, reviewed: x.reviewed === true, asset: x.asset };
    }
    return null;
  }

  /** Posted or rejected: out of the list and off the release. */
  function done(made) {
    drop(made.id);
    gh(['release', 'delete-asset', RELEASE, made.asset, '--yes']);
  }

  return { list, put, take, done };
}

module.exports = { reserveOf };
