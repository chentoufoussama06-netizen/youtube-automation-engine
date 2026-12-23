/**
 * The photo rules a short must pass before it can post (asked for on 23 Dec
 * 2026: "Gareth Bale" was said over Zidane's face, Ronaldo's Real Madrid bonus
 * was shown in a Portugal shirt, Rooney's Birmingham sacking in a DC United one).
 *
 *   verifyPerson    the face in each photo matches the person's main picture
 *                   (scripts/production/compose_short.py verify, on this machine);
 *   vetPhotos       a vision model looks at each photo, with what Commons says
 *                   about it, before anything is written or rendered: right
 *                   subject, right shirt, a real picture and not a statue;
 *   nameMismatches  on the finished cut, every person the voice names is on
 *                   screen as they are named.
 *
 * A check that cannot run is never a pass. Everything here throws CheckDown
 * when no answer came, and the caller posts nothing.
 */
const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { runFFmpeg } = require('./ffmpeg');
const { askVision } = require('./video-review');

const COMPOSE = path.join(__dirname, '..', 'scripts', 'production', 'compose_short.py');

class CheckDown extends Error {
  constructor(message) { super(message); this.name = 'CheckDown'; this.checkDown = true; }
}

const bare = (w) => String(w).replace(/[\u2018\u2019]/g, "'").normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9']/g, '').replace(/'s?$/, '');

/** Which of `photos` (paths) show the same person as `refs`. Returns { how, same: Set, result }. */
function verifyPerson({ refs = [], photos }) {
  if (!photos.length) return { ok: false, how: 'no photos', same: new Set(), result: {} };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'faces-'));
  try {
    const plan = path.join(dir, 'plan.json');
    fs.writeFileSync(plan, JSON.stringify({ refs, photos }));
    const res = spawnSync(process.env.PYTHON_BIN || 'python', ['-P', COMPOSE, 'verify', plan], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
    if (res.status !== 0) throw new CheckDown(`face check failed: ${(res.stderr || res.error?.message || '').slice(-200)}`);
    const out = JSON.parse(res.stdout);
    if (out.how === 'no face models') throw new CheckDown('face check has no models');
    return { ok: out.ok, how: out.how, result: out.photos, same: new Set(Object.entries(out.photos).filter(([, r]) => r.same).map(([p]) => p)) };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * `photos` ({ path }) without the ones that are an earlier picture again: a
 * crop, a second scan. Sultana (23 Dec 2026 preview) had four photos for 32
 * seconds, three of them the same one. Order is kept. If the comparison cannot
 * run, all stay: a repeat is dull, not wrong.
 */
function distinctPhotos(photos, logger = console) {
  if (photos.length < 2) return photos;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'same-'));
  try {
    const plan = path.join(dir, 'plan.json');
    fs.writeFileSync(plan, JSON.stringify({ photos: photos.map((p) => p.path) }));
    const res = spawnSync(process.env.PYTHON_BIN || 'python', ['-P', COMPOSE, 'same', plan], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
    if (res.status !== 0) throw new Error(String(res.stderr || res.error?.message || '').slice(-160));
    const { dupes } = JSON.parse(res.stdout);
    const names = Object.keys(dupes).map((p) => path.basename(p).slice(0, 50));
    if (names.length) logger.info?.(`photos: ${names.length} the same as another, left out: ${names.join(' | ')}`);
    return photos.filter((p) => !dupes[p.path]);
  } catch (e) {
    logger.warn?.(`photos: not compared with each other (${String(e.message).slice(0, 120)})`);
    return photos;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function vetPrompt({ football, story, year, items }) {
  const old = !football && (!year || year < 1880);
  return `You check the photos chosen for a YouTube Short BEFORE it is made.
The story: ${story}

Below are ${items.length} numbered photos. For each: what it must show, and what Wikimedia Commons
says about the file (its name, caption, categories and year).
${items.map((it, i) => `${i + 1}. must show: ${it.shows}${it.team ? ` (in this story: with ${it.team})` : ''}
   file: ${it.title}${it.year ? ` (${it.year})` : ''}
   caption: ${it.description || '-'}
   categories: ${it.categories || '-'}`).join('\n')}

Answer for EACH photo:
"ok": false when any of these is true:
- the file name, caption or categories say it shows someone or something else;
- what it must show is not clearly visible: only their back, a speck in a wide shot, hidden
  behind other people, or a group where a viewer could not tell who is meant;
- it is a ${old ? 'map, chart, document, logo, stamp, modern street or building, toy, film still or person in costume'
    : 'statue, bust, wax figure, mural, drawing, sticker, trading card, stamp, coin, map, chart, document, logo, screen or building'} (unless that very thing is what it must show);
- it is a collage, or carries a TV logo, watermark or added text.
${old ? 'This story is older than photography: a painting, engraving, bust, statue, relief, ruin or find OF THE RIGHT person, people or place is fine.\n' : ''}"shirt": the team whose shirt or tracksuit the person is wearing, read from its colours, crest,
sponsor and the caption ("Portugal", "Real Madrid"), or "none" for a suit, plain clothes or no
team clothing, or "unclear".
"shirt_ok": false ONLY when "in this story: with ..." is given and the shirt is plainly another
team's (a national team's shirt in a club story, or another club's). "none" and "unclear" are true.
You cannot recognise faces: go by the text about the file and by what is visible.

Return ONLY JSON: {"photos":[{"n":1,"ok":true,"shirt":"none","shirt_ok":true,"why":"..."}]}`;
}

async function small(file) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vet-'));
  try {
    const out = path.join(dir, 'p.jpg');
    await runFFmpeg(['-y', '-loglevel', 'error', '-i', file, '-frames:v', '1', '-vf', "scale='min(512,iw)':-2", '-q:v', '5', out]);
    return fs.readFileSync(out).toString('base64');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const isNo = (v) => v === false || String(v).toLowerCase() === 'false';

/**
 * Look at downloaded photos before the short is made.
 * items: [{ path, title, year, description, categories, shows, team }].
 * Returns the Map path -> reason of the ones turned down.
 */
async function vetPhotos({ items, story, year, football, logger = console }) {
  const bad = new Map();
  const look = [];
  for (const it of items) {
    try { look.push({ ...it, data: await small(it.path) }); } catch { bad.set(it.path, 'unreadable'); }
  }
  const SIZE = 20;
  for (let i = 0; i < look.length; i += SIZE) {
    const batch = look.slice(i, i + SIZE);
    const answer = await askVision({
      n: batch.length,
      images: batch.map((x) => x.data),
      text: (from, to) => vetPrompt({ football, story, year, items: batch.slice(from, to) }),
      list: 'photos',
      logger
    });
    if (!answer) throw new CheckDown('no photo checker answered');
    for (const a of answer.items) {
      const it = batch[a.n - 1];
      if (isNo(a.ok) || (it.team && isNo(a.shirt_ok))) {
        const why = isNo(a.ok) ? String(a.why || '') : `${a.shirt} shirt in a ${it.team} story`;
        bad.set(it.path, why);
        logger.info?.(`photo check: out: ${it.title.slice(0, 80)} (${why.slice(0, 140)})`);
      }
    }
    logger.info?.(`photo check (${answer.model}): ${batch.filter((b) => !bad.has(b.path)).length}/${batch.length} photos fit`);
  }
  return bad;
}

/**
 * Every person the voice names must be on screen as they are named.
 * people: [{ name, says: [words], photos: Set of paths }]. A picture may come
 * up to 1.3s after the word; when two people are named in one breath, either
 * one will do. Returns [{ name, at, image }].
 */
function nameMismatches(shots, words, people) {
  const said = [];
  for (const w of words) {
    for (const p of people) if (p.says.includes(bare(w.word))) said.push({ person: p, at: w.start });
  }
  const out = [];
  for (const s of said) {
    const on = shots.filter((x) => x.start < s.at + 1.3 && x.end > s.at + 0.05);
    const near = said.filter((o) => Math.abs(o.at - s.at) <= 1.3).map((o) => o.person);
    if (!on.some((x) => near.some((p) => p.photos.has(x.image)))) out.push({ name: s.person.name, at: s.at, image: on[0]?.image || null, clip: Boolean(on[0]?.video) });
  }
  return out;
}

module.exports = { distinctPhotos, verifyPerson, vetPhotos, vetPrompt, nameMismatches, CheckDown, bare };
