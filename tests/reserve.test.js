const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { reserveOf } = require('../scripts/autopilot/reserve');

// GitHub's release, stood in for by a folder.
function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'reserve-'));
  const dir = path.join(root, 'state');
  const shelf = path.join(root, 'shelf');
  const videos = path.join(root, 'video');
  for (const d of [dir, videos]) fs.mkdirSync(d);
  const state = { down: false };
  const gh = ([, verb, , a, ...rest]) => {
    if (state.down) return { status: 1, stderr: 'down' };
    if (verb === 'view') return { status: fs.existsSync(shelf) ? 0 : 1 };
    if (verb === 'create') { assert.strictEqual(a, '--draft'); fs.mkdirSync(shelf); }
    if (verb === 'upload') fs.copyFileSync(a, path.join(shelf, path.basename(a)));
    if (verb === 'download') fs.copyFileSync(path.join(shelf, rest[0]), path.join(rest[2], rest[0]));
    if (verb === 'delete-asset') fs.rmSync(path.join(shelf, a));
    return { status: 0 };
  };
  const make = (id, reviewed = true) => { const video = path.join(videos, `${id}_short.mp4`); fs.writeFileSync(video, id); return { id, title: id, seconds: 25, video, reviewed }; };
  return { r: reserveOf({ dir, gh }), make, videos, shelf, state };
}

test('kept, taken back oldest first, and gone once posted', () => {
  const { r, make, videos, shelf } = setup();
  assert.ok(r.put(make('a')) && r.put(make('b')));
  assert.deepStrictEqual(fs.readdirSync(videos), []);
  const got = r.take(videos);
  assert.strictEqual(got.id, 'a');
  assert.strictEqual(got.reviewed, true);
  assert.strictEqual(fs.readFileSync(got.video, 'utf8'), 'a');
  r.done(got);
  assert.deepStrictEqual(r.list().map((x) => x.id), ['b']);
  assert.deepStrictEqual(fs.readdirSync(shelf), ['b_short.mp4']);
});

test('an unchecked short is never kept', () => { const { r, make } = setup(); assert.strictEqual(r.put(make('a', false)), false); assert.deepStrictEqual(r.list(), []); });

test('already posted or a changed file is not posted; GitHub down loses nothing', () => {
  const { r, make, videos, shelf, state } = setup();
  for (const id of ['a', 'b', 'c']) r.put(make(id));
  fs.writeFileSync(path.join(shelf, 'b_short.mp4'), 'something else');
  state.down = true;
  assert.strictEqual(r.take(videos), null);
  assert.strictEqual(r.list().length, 3);
  state.down = false;
  assert.strictEqual(r.take(videos, (id) => id === 'a').id, 'c');
  assert.deepStrictEqual(r.list().map((x) => x.id), ['c']);
});
