// node --test tests/
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const review = require('../utils/video-review');
const { nameMismatches } = require('../utils/photo-check');
const v2 = require('../utils/short-style-v2');
const { merge3, main: saveState } = require('../scripts/autopilot/save-state');
const failures = require('../scripts/autopilot/story-failures');

const quiet = { info() {}, warn() {} };
const speak = (text, step = 0.35) => text.split(' ').map((word, i) => ({ word, start: i * step, end: i * step + 0.3 }));
const shot = (image, start, end, more = {}) => ({ image, start, end, ...more });

test('Gareth Bale said over Zidane is caught', () => {
  const words = speak('Zidane left him out and Gareth Bale never forgave it at all that long season');
  const people = [
    { name: 'Zinedine Zidane', says: ['zidane'], photos: new Set(['z1', 'z2']) },
    { name: 'Gareth Bale', says: ['bale'], photos: new Set(['b1']) }
  ];
  const wrong = nameMismatches([shot('z1', 0, 1.5), shot('z2', 1.5, 6)], words, people);
  assert.deepStrictEqual(wrong.map((m) => m.name), ['Gareth Bale']);
  assert.deepStrictEqual(nameMismatches([shot('z1', 0, 2), shot('b1', 2, 6)], words, people), []);
});

test('two people in one breath: either picture will do; a curly apostrophe still names them', () => {
  const people = [{ name: 'Zidane', says: ['zidane'], photos: new Set(['z']) }, { name: 'Bale', says: ['bale'], photos: new Set(['b']) }];
  assert.deepStrictEqual(nameMismatches([shot('z', 0, 5)], speak('Zidane and Bale fell out'), people), []);
  assert.strictEqual(nameMismatches([shot('z', 0, 5)], speak('It was all about poor Bale’s injury then'), people).length, 1);
  assert.strictEqual(v2.resolveChapters(speak('It was Bale’s injury'), [{ names: ['bale'], photos: ['b'] }])[0].photos[0], 'b');
});

test('a name in the first breath owns the opening shot', () => {
  const words = speak('Jose Mourinho was sacked that night and the whole club knew why it had to happen.');
  const meta = { w: 2000, h: 2000, faces: [[900, 700, 300, 300]], sharp: 300, fg: null };
  const ranked = v2.rankPhotos({ other: { ...meta, sharp: 400 }, jose: meta });
  const shots = v2.planShots(words, 6, ranked, v2.resolveChapters(words, [{ names: ['mourinho'], photos: ['jose'] }]), new Set(['jose']));
  assert.strictEqual(shots[0].image, 'jose');
});

test('the subject opens the short, whoever is named first', () => {
  const words = speak('Real Madrid were losing badly that night until Gareth Bale came on and scored twice.');
  const meta = { w: 2000, h: 2000, faces: [[900, 700, 300, 300]], sharp: 300, fg: null };
  const ranked = v2.rankPhotos({ other: { ...meta, sharp: 400 }, bale: meta });
  const at = (o) => v2.planShots(words, 6, ranked, v2.resolveChapters(words, [{ names: ['bale'], photos: ['bale'] }]), new Set(['bale']), o)[0].image;
  assert.strictEqual(at({}), 'other');
  assert.strictEqual(at({ openOn: ['bale'] }), 'bale');
});

test('gaps between names use the subject too; a low headline clears a high face', () => {
  const words = speak('Zlatan was there and then a very long quiet stretch of the story went on and on without any name at all until the end came.');
  const meta = { w: 2000, h: 2000, faces: [[900, 700, 300, 300]], sharp: 300, fg: null };
  const ranked = v2.rankPhotos({ stadium: meta, z1: meta, z2: meta, z3: meta });
  const mine = ['z1', 'z2', 'z3'];
  const shots = v2.planShots(words, 9, ranked, v2.resolveChapters(words, [{ names: ['zlatan'], photos: mine }]), new Set(mine), { openOn: mine });
  assert.ok(shots.filter((s) => s.start > 6).every((s) => mine.includes(s.image) || shots.filter((x) => x.image === 'stadium').length === 1), JSON.stringify(shots.map((s) => [s.start, s.image])));
  assert.ok(new Set(shots.map((s) => s.image)).size >= Math.min(4, shots.length));
  const ass = (hookLow) => v2.buildAss({ words, title: 'A Title For This', accent: '&H00FFFFFF&', look: 'football', hookEnd: 2, stats: [], hookLow });
  assert.match(ass(false), /pos\(540,250\)/);
  assert.match(ass(true), /pos\(540,1340\)/);
});

test('every shot is looked at, also when its photo comes back', () => {
  const plan = review.framesPlan([shot('z', 0, 2), shot('b', 2, 4), shot('z', 4, 6)], speak('a b c d e f g h i j k l m n o p'));
  assert.strictEqual(plan.length, 3);
  assert.notStrictEqual(plan[0].said, plan[2].said);
});

const all = (n, list = 'frames') => JSON.stringify({ [list]: Array.from({ length: n }, (_, i) => ({ n: i + 1, ok: true })) });
const ask = (call, n = 14) => review.askVision({ n, images: Array(n).fill('x'), text: (a, b) => `${a}-${b}`, logger: quiet, wait: 0, call });

test('no answer from any model is null, never a pass', async () => {
  const down = async () => { throw new Error('429'); };
  assert.strictEqual(await ask({ gemini: down, mistral: down }), null);
});

test('a broken or partial answer goes to the next model', async () => {
  const seen = [];
  const out = await ask({ gemini: async (m, t, i) => { seen.push(m); return seen.length === 1 ? '{"frames":[{"n":1' : seen.length === 2 ? all(13) : all(i.length); }, mistral: async () => { throw new Error('unused'); } });
  assert.strictEqual(seen.length, 3);
  assert.strictEqual(out.items.length, 14);
});

test('Mistral gets at most 8 pictures a request, numbered right', async () => {
  const sizes = [];
  const out = await ask({ gemini: async () => { throw new Error('429'); }, mistral: async (m, t, i) => { sizes.push(i.length); return all(i.length); } });
  assert.deepStrictEqual(sizes, [8, 6]);
  assert.deepStrictEqual(out.items.map((x) => x.n), Array.from({ length: 14 }, (_, i) => i + 1));
});

test('both sides of the state are kept', () => {
  const base = { a: { v: 1 }, list: [{ id: 'x' }] };
  const ours = { a: { v: 1 }, b: { v: 2 }, list: [{ id: 'x' }, { id: 'ours' }] };
  const theirs = { a: { v: 9 }, c: { v: 3 }, list: [{ id: 'x' }, { id: 'theirs' }] };
  assert.deepStrictEqual(merge3(base, ours, theirs), { a: { v: 9 }, c: { v: 3 }, b: { v: 2 }, list: [{ id: 'x' }, { id: 'theirs' }, { id: 'ours' }] });
  // what one side took out stays out
  assert.deepStrictEqual(merge3([{ id: 1 }, { id: 2 }], [{ id: 2 }], [{ id: 1 }, { id: 2 }, { id: 3 }]), [{ id: 2 }, { id: 3 }]);
});

test('the Antigonus night: two runs from the same old state, no post is forgotten', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'state-'));
  const git = (cwd, ...a) => { const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd, encoding: 'utf8' }); assert.strictEqual(r.status, 0, r.stderr); return r.stdout; };
  try {
    git(dir, 'init', '-q', '--bare', '-b', 'main', 'origin.git');
    git(dir, 'clone', '-q', 'origin.git', 'a');
    const [a, b] = [path.join(dir, 'a'), path.join(dir, 'b')];
    const put = (repo, v) => { fs.mkdirSync(path.join(repo, 'state'), { recursive: true }); fs.writeFileSync(path.join(repo, 'state', 'stories.json'), JSON.stringify(v, null, 2)); };
    put(a, [{ id: 'old' }]);
    git(a, 'checkout', '-q', '-B', 'main'); git(a, 'add', '.'); git(a, 'commit', '-qm', 'start'); git(a, 'push', '-q', 'origin', 'main');
    git(dir, 'clone', '-q', 'origin.git', 'b');
    put(a, [{ id: 'old' }, { id: 'antigonus' }]);
    saveState('state: a', { cwd: a, log() {} });
    put(b, [{ id: 'old' }, { id: 'zidane' }]);
    saveState('state: b', { cwd: b, log() {} });
    assert.deepStrictEqual(JSON.parse(git(dir, '--git-dir=origin.git', 'show', 'main:state/stories.json')).map((x) => x.id), ['old', 'antigonus', 'zidane']);
    // a third save with nothing new is quiet
    saveState('state: a', { cwd: a, log() {} });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a story that failed twice rests, others about the same person do not', () => {
  const all1 = {};
  const s = { article: 'Jesús de Miguel', moment: 'On 2 November 2026 he collapsed.' };
  failures.note(all1, s, 'photos'); assert.ok(!failures.blocked(all1, s));
  failures.note(all1, { ...s, moment: 'He collided with a goalkeeper in 2026.' }, 'photos'); assert.ok(failures.blocked(all1, s));
  assert.ok(!failures.blocked(all1, { ...s, moment: 'In 2019 he moved.' }));
  assert.ok(!failures.tired(all1, 'Jesús de Miguel'));
  assert.deepStrictEqual(failures.fresh(all1, Date.now() + 31 * 86400000), {});
});
