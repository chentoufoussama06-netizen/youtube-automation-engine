// What may leave renderChecked, with the renderer and the reviewer stood in for.
const test = require('node:test');
const assert = require('node:assert');
const Module = require('module');

let reviews = [];
let shots = [];
const real = Module._load;
Module._load = function load(request, parent, ...rest) {
  if (/short-style-v2$/.test(request)) return { renderStoryV2: async ({ photos }) => ({ shots: shots.filter((s) => photos.includes(s.image)) }) };
  if (/video-review$/.test(request)) return { reviewShort: async () => reviews.shift(), askVision: async () => null };
  if (/shorts-factory$/.test(request)) {
    return { ShortsFactory: class { async narrateWithTiming() { return { audioPath: 'a', words: [{ word: 'Zidane', start: 0, end: 0.4 }] }; } async probeDuration() { return 30; } } };
  }
  return real.call(this, request, parent, ...rest);
};
const { renderChecked } = require('../scripts/autopilot/story-short');
Module._load = real;

const lane = { name: 'Test', dataRoot: `data/test-${process.pid}`, categoryId: '17', voice: 'x' };
const photos = ['a', 'b', 'c', 'd'].map((p) => ({ path: p, title: p }));
const run = (extra = {}) => renderChecked({ lane, id: 'x', text: 'Zidane', photos, opts: { style: 'v2' }, minPhotos: 2, title: 't', subject: 'Zidane', ...extra });
const bad = (...images) => ({ bad: images.map((image) => ({ image, name: image, why: 'x' })) });
test.beforeEach(() => { shots = photos.map((p, i) => ({ image: p.path, start: i, end: i + 1 })); });
test.after(() => require('fs').rmSync(require('path').join(__dirname, '..', lane.dataRoot), { recursive: true, force: true }));

test('nobody answered: nothing leaves', async () => { reviews = [null]; await assert.rejects(run(), (e) => e.checkDown === true); });
test('a re-cut is checked again before it leaves', async () => {
  reviews = [bad('a'), bad()];
  const r = await run();
  assert.deepStrictEqual(r.photos.map((p) => p.path), ['b', 'c', 'd']);
  assert.strictEqual(reviews.length, 0);
});
test('a re-cut nobody could check does not leave', async () => { reviews = [bad('a'), null]; await assert.rejects(run(), (e) => e.checkDown === true); });
test('too few photos left: skipped', async () => { reviews = [bad('a', 'b', 'c')]; assert.match((await run()).skip, /only 1 photo/); });
test('named and not on screen: skipped, whatever the reviewer says', async () => {
  reviews = [bad()];
  assert.match((await run({ people: [{ name: 'Gareth Bale', says: ['zidane'], photos: new Set(['other']) }] })).skip, /Gareth Bale is named/);
});
