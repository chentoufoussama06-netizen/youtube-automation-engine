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
const { renderChecked, saysSubject, spokenDots, SENTENCE, isNamed, hookProblem, titleFits, fitTitle, isTrivia } = require('../scripts/autopilot/story-short');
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
test('a short that does not open on its subject does not leave', async () => {
  reviews = [bad()];
  assert.match((await run({ opts: { style: 'v2', opener: ['b'] } })).skip, /opening shot is not Zidane/);
  reviews = [bad()];
  assert.ok((await run({ opts: { style: 'v2', opener: ['a'] } })).rendered);
});

test('titles are 40-60 characters, or rewritten, or refused', async () => {
  const story = { title: 'Zidane Sent Off', moment: 'In 2006 Zidane was sent off.' };
  const ai = (titles) => ({ generateText: async () => JSON.stringify({ titles }) });
  const good = 'Zinedine Zidane Was Sent Off in His Last Match Ever';
  assert.ok(titleFits(good));
  assert.ok(!titleFits(story.title));
  assert.strictEqual(await fitTitle(ai(['Too short', good]), story, 'Zinedine Zidane', { text: '' }), good);
  assert.strictEqual(await fitTitle(ai(['The Captain Was Sent Off in His Very Last Match Ever']), story, 'Zinedine Zidane', { text: '' }), null);
});

test('gestures are refused, a gesture for someone who died is not', () => {
  assert.ok(isTrivia({ title: 'Thierry Henry: Iwobi Dedicated Goal to His Mentor' }));
  assert.ok(isTrivia({ title: 'David Beckham: The Scarf That Said No to the Glazers' }));
  assert.ok(!isTrivia({ title: 'Iniesta', moment: 'He dedicated the goal to Dani Jarque, who had died in 2009.' }));
  assert.ok(!isTrivia({ title: 'Rio Ferdinand banned eight months for missing drug test' }));
});

test('a role is not a name, a year is not a hook', () => {
  const text = 'A secretary forged the list. Mucapor\u2019s men believed it.';
  assert.ok(!isNamed(text, 'secretary'));
  assert.ok(isNamed(text, 'mucapor') || isNamed(text, 'mucapors'));
  assert.ok(hookProblem('275. That is when Emperor Aurelian was murdered by his own men.'));
  assert.strictEqual(hookProblem('844. That is how many people died beside the dock.'), null);
});

test('a.m., initials and decimals do not end a sentence', () => {
  const split = (t) => spokenDots(t).match(SENTENCE).map((x) => x.trim());
  assert.deepStrictEqual(split('At 2 a.m. on April 27, 1865, three boilers burst. It was over.'), ['At 2 AM on April 27, 1865, three boilers burst.', 'It was over.']);
  assert.deepStrictEqual(split('It sank at 7 p.m. Nobody came.'), ['It sank at 7 PM.', 'Nobody came.']);
  assert.deepStrictEqual(split('The U.S. Navy lost Dr. Roy J. Plunkett and 3.5 million dollars.'), ['The US Navy lost Dr Roy J Plunkett and 3.5 million dollars.']);
  assert.deepStrictEqual(split('He never left the U.S. The ship did.'), ['He never left the US.', 'The ship did.']);
  assert.deepStrictEqual(split('She fought in World War I. The end came at No. 5 dock.'), ['She fought in World War I.', 'The end came at No 5 dock.']);
  assert.deepStrictEqual(split('Seventeen minutes. That is all.'), ['Seventeen minutes.', 'That is all.']);
});

test('a goal count is trivia, a goal in a story is not; the subject is named', () => {
  assert.ok(isTrivia({ title: 'Zlatan Ibrahimović nets 155th & 156th in final PSG match' }));
  assert.ok(isTrivia({ title: 'Mohamed Salah Breaks the Premier League Goal Record' }));
  assert.ok(!isTrivia({ title: 'Zinedine Zidane Sent Off in the 110th Minute of the Final' }));
  assert.ok(!isTrivia({ title: 'Sergio Agüero scored in the 94th minute to win the title' }));
  assert.ok(!saysSubject('A French football star took action.', 'Kylian Mbappé'));
  assert.ok(saysSubject('Then Mbappé’s money arrived.', 'Kylian Mbappé'));
});
