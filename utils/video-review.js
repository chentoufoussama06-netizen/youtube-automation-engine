/**
 * The AI that watches every short before it is posted (asked for on 9 Nov
 * 2026, after the previews showed Madrid's city gates in Antonio Puerta's
 * short, the Thai prime minister holding the World Cup in Robert Enke's and
 * Neymar in Fabrice Muamba's).
 *
 * One frame per SHOT, cut from the finished video, each sent with the photo's
 * file name and what the narrator says during that shot, plus the opening as
 * a hook. It was one frame per photo, at most 12, until 23 Dec 2026: a photo
 * coming back later under other words was never looked at again, so "Gareth
 * Bale" went out over Zidane's face with 12 of 12 frames passed.
 *
 * Gemini's lite models look first: each has its own free daily quota, so the
 * reviews never eat the script writer's gemini-3.5-flash requests. Mistral's
 * pixtral-12b stands in when they are all out. Returns null when no model
 * answered, and the caller then posts NOTHING (it posted unchecked until the
 * Nefertiti short of 23 Dec 2026).
 */
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { runFFmpeg } = require('./ffmpeg');

// Frames per question. A 25s short has ~14 shots, a 50s one ~25.
const MAX_FRAMES = 24;
// pixtral takes 8 images a request; 12 got a bare "400 status code" back.
const MISTRAL_IMAGES = 8;

/** One entry per shot: where to cut its frame, what is said over it. */
function framesPlan(shots, words, nameOf = new Map(), about = new Map()) {
  return shots.map((s) => ({
    image: s.image,
    clip: Boolean(s.video),
    archive: Boolean(s.archive),
    at: Math.min(s.end - 0.05, s.start + Math.min(0.9, (s.end - s.start) / 2)),
    name: s.archive ? `archive film: ${s.archive.title}`
      : s.video ? `stock video: ${String(s.pexels || s.image).split('/').filter(Boolean).pop()}`
        : (nameOf.get(s.image) || path.basename(String(s.image))),
    about: about.get(s.image) || null,
    said: words.filter((w) => w.start >= s.start - 0.05 && w.start < s.end).map((w) => w.word).join(' ').replace(/\s+/g, ' ').trim()
  }));
}

async function cutFrame(video, t, out) {
  await runFFmpeg(['-y', '-loglevel', 'error', '-ss', Math.max(0, t).toFixed(2), '-i', video, '-frames:v', '1', '-vf', 'scale=360:-2', '-q:v', '5', out]);
  return (await fsp.readFile(out)).toString('base64');
}

function prompt({ lane, title, subject, frames, opening, old = false }) {
  return `You check a YouTube Short before it is posted on the channel "${lane}".
Title: "${title}". It is about: ${subject}.
The narration opens: "${opening}"

Below are ${frames.length} numbered frames, cut from the finished video in order. For each:
the photo's file name (it says who or what the photo is of) and what the narrator says
while it is on screen.
${frames.map((f, i) => `${i + 1}. file: ${f.name}${f.about ? `\n   checked photo of: ${f.about}` : ''}\n   narrator: "${f.said || '(no words)'}"`).join('\n')}

For EACH frame decide whether the picture fits what is being said at that moment.
The same photo may come back in several frames: judge each one on ITS OWN words.
OK: it shows the person, team, ground, trophy or event being talked about, or a scene
that plainly belongs to it (that team's fans, that stadium, a memorial for that death,
the story's own era and sport). An "archive film" is real footage whose title names
the story: OK when the frame plausibly shows that event, its place or its people.
Also OK: the short's own subject while the narrator goes on about them ("he", "the club",
what happened next) without naming anyone else.
BAD: the narrator names a person in that frame and the picture is of somebody else, unless
the person pictured is named in the same breath; the player in another team's shirt than the
team the story is about at that moment (a national team's shirt in a club story);
a different sport; a different team, player, referee or person than the one named
(the file name or a kit can show it); a politician or official; a street, gate, church,
shop, office or landmark that has nothing to do with the story; a coin, stamp, poster,
map, document or logo; a cartoon or drawing; a celebrating crowd while a death or
injury is told; anything a viewer would find random or misleading.
Also BAD: text that came with the picture itself (a TV channel's logo or a watermark, a
name caption under someone, the original film's own subtitles), or a collage of several
photos in one frame. And a modern picture in a story about the past: a fan convention or
photo booth, a film or TV production, actors or fans in costume, a toy, a modern street,
unless the narrator is talking about today at that moment. The right name in the file
name is NOT enough: judge what the picture actually shows. This video's OWN graphics never count against a frame: the big bold
word captions, the boxed headline at the top, big number cards, a photo shown as a framed
card on a dark background, and the blurred copy of a film behind it.
${old ? `This story is older than photography: a painting, engraving, bust, statue, relief, ruin or find
of the right person, people or place is the right picture for it, never a "drawing" to turn down.
` : ''}You cannot recognise faces: judge by the file name, kits, setting and objects.

Then rate the OPENING (frame 1 and the opening line) 1-10 as a scroll-stopper for a
casual viewer of this channel: a clear face or striking picture in the first second, a
name people know, a concrete shocking fact. 10 = nobody scrolls past.

Return ONLY JSON: {"frames":[{"n":1,"ok":true,"why":"..."}],"hook":{"score":0,"why":"..."}}`;
}

const GEMINI = () => (process.env.REVIEW_GEMINI_MODELS || 'gemini-3.5-flash-lite,gemini-3.1-flash-lite,gemini-flash-lite-latest').split(',');
// pixtral-12b is the vision model the free tier serves (medium and small
// answered 429, pixtral-large 400 on 9 Nov). It once mixed two frames up,
// so it only stands in when every Gemini lite model is out.
const MISTRAL = () => (process.env.REVIEW_MISTRAL_MODELS || 'pixtral-12b-latest').split(',');

async function callMistral(model, text, images) {
  if (!process.env.MISTRAL_API_KEY) throw new Error('no MISTRAL_API_KEY');
  const OpenAI = require('openai');
  const client = new OpenAI({ apiKey: process.env.MISTRAL_API_KEY, baseURL: 'https://api.mistral.ai/v1', timeout: 90000 });
  const r = await client.chat.completions.create({
    model, temperature: 0, max_tokens: 2500, response_format: { type: 'json_object' },
    messages: [{ role: 'user', content: [{ type: 'text', text }, ...images.map((d) => ({ type: 'image_url', image_url: { url: `data:image/jpeg;base64,${d}` } }))] }]
  });
  return r.choices?.[0]?.message?.content || '';
}

// Each Gemini model has its own free daily quota: the reviews use the lite
// models, never the script writer's gemini-3.5-flash. Tested 9 Nov on
// today's known bad photos (Madrid's gate, a coin, the wrong referee): all
// three lite models judged 5 of 5 frames right in 3-6s. They refuse a
// thinkingBudget (400 INVALID_ARGUMENT), so none is sent.
async function callGemini(model, text, images) {
  if (!process.env.GEMINI_API_KEY) throw new Error('no GEMINI_API_KEY');
  const { GoogleGenAI } = require('@google/genai');
  const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
  const res = await ai.models.generateContent({
    model,
    contents: [{ role: 'user', parts: [{ text }, ...images.map((data) => ({ inlineData: { mimeType: 'image/jpeg', data } }))] }],
    config: { temperature: 0, maxOutputTokens: 6000, responseMimeType: 'application/json' }
  });
  const parts = res.candidates?.[0]?.content?.parts || [];
  return parts.filter((p) => !p.thought && p.text).map((p) => p.text).join('').trim() || String(res.text || '');
}

/** The reply's JSON, with an answer for every one of the n pictures: a picture left out is not a pass. */
function parse(raw, n, list = 'frames') {
  const m = String(raw).match(/\{[\s\S]*\}/);
  const j = JSON.parse(m ? m[0] : raw);
  const items = [...new Map((j[list] || []).map((f) => [Number(f.n), { ...f, n: Number(f.n) }])).values()].filter((f) => f.n >= 1 && f.n <= n);
  if (items.length < n) throw new Error(`answer covered ${items.length} of ${n} pictures`);
  return { json: j, items };
}

/**
 * Ask the vision models one question about n pictures. `text(from, to)` writes
 * the question for that slice, numbered from 1. An unreadable or partial
 * answer goes to the next model, like an error (one broken bracket from Gemini
 * ended the search on 23 Dec). Two rounds, a minute apart, then null.
 */
async function askVision({ n, images, text, list = 'frames', logger = console, call = { gemini: callGemini, mistral: callMistral }, wait = 60000 }) {
  const gemini = GEMINI().map((model) => ({ kind: 'gemini', model, size: MAX_FRAMES }));
  const mistral = MISTRAL().map((model) => ({ kind: 'mistral', model, size: MISTRAL_IMAGES }));
  const order = process.env.REVIEW_ORDER === 'mistral' ? [...mistral, ...gemini] : [...gemini, ...mistral];
  for (let round = 1; round <= 2; round++) {
    for (const m of order) {
      try {
        const items = [];
        let first = null;
        for (let from = 0; from < n; from += m.size) {
          const to = Math.min(n, from + m.size);
          const got = parse(await call[m.kind](m.model, text(from, to), images.slice(from, to)), to - from, list);
          first = first || got.json;
          items.push(...got.items.map((x) => ({ ...x, n: x.n + from })));
        }
        return { items, first, model: `${m.kind}/${m.model}` };
      } catch (e) {
        logger.warn?.(`review: ${m.model} failed (${String(e.message).replace(/\s+/g, ' ').slice(0, 120)})`);
      }
    }
    if (round === 1 && wait) await new Promise((resolve) => setTimeout(resolve, wait));
  }
  return null;
}

/** Ask the reviewers about prepared frames: [{ name, said, data }] (data = base64 JPEG). */
async function judge({ lane, title, subject, opening, frames, old = false, logger = console, ...rest }) {
  const answer = await askVision({
    n: frames.length,
    images: frames.map((f) => f.data),
    text: (from, to) => prompt({ lane, title, subject, frames: frames.slice(from, to), opening, old }),
    logger,
    ...rest
  });
  if (!answer) return null;
  const hook = answer.first?.hook || {};
  return {
    model: answer.model,
    frames: answer.items.map((f) => ({ n: f.n, ok: f.ok !== false && String(f.ok).toLowerCase() !== 'false', why: String(f.why || '') })),
    hook: { score: Number(hook.score) || 0, why: String(hook.why || '') }
  };
}

/**
 * Watch a rendered short. shots/words come from the v2 render; nameOf maps a
 * photo path to its Commons title. Returns { bad: [{ image, clip, name, why }],
 * hook, model } or null when no reviewer answered.
 */
async function reviewShort({ video, shots, words, title, subject, lane, nameOf, about, old = false, workDir, logger = console }) {
  const plan = framesPlan(shots, words, nameOf, about);
  if (!plan.length) return null;
  const dir = workDir || path.join(path.dirname(video), `review-${path.basename(video, '.mp4')}`);
  await fsp.mkdir(dir, { recursive: true });
  try {
    for (const [i, f] of plan.entries()) f.data = await cutFrame(video, f.at, path.join(dir, `f${i + 1}.jpg`));
    const opening = (words.map((w) => w.word).join(' ').match(/^[^.!?]+[.!?]/) || [''])[0];
    const verdict = await judge({ lane, title, subject, opening, frames: plan, old, logger });
    if (!verdict) return null;
    const bad = verdict.frames.filter((f) => !f.ok).map((f) => ({ image: plan[f.n - 1].image, clip: plan[f.n - 1].clip, archive: plan[f.n - 1].archive, name: plan[f.n - 1].name, why: f.why }));
    logger.info?.(`review (${verdict.model}): ${plan.length - bad.length}/${plan.length} frames fit; opening ${verdict.hook.score}/10 (${verdict.hook.why.slice(0, 120)})`);
    for (const b of bad) logger.info?.(`review: does not fit: ${b.name.slice(0, 80)} (${b.why.slice(0, 140)})`);
    // `seen`: every photo or clip this look judged, so a caller can tell a
    // passed photo from one that was never shown to it.
    return { bad, hook: verdict.hook, model: verdict.model, frames: plan.length, seen: plan.map((f) => f.image) };
  } finally {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

module.exports = { reviewShort, judge, framesPlan, prompt, askVision, parse };
