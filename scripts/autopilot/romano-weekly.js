#!/usr/bin/env node
/**
 * Sunday: the week's football news as Fabrizio Romano reported it, in one short.
 *
 *   node scripts/autopilot/romano-weekly.js "Football Files"            # make it
 *   node scripts/autopilot/romano-weekly.js "Football Files" --dry-run  # pick + write, render nothing
 *
 * Why Romano: he is the transfer reporter the audience trusts ("here we go"),
 * and every outlet writes up what he says within hours. Those write-ups are
 * the source here — Google News headlines naming him, with their outlets
 * (utils/news-feed.js). His own posts are on X, which has no free API.
 *
 * The rules that keep this honest, since news is not on Wikipedia yet:
 *   - every story is ATTRIBUTED ("Romano says / reports"), never stated as fact;
 *   - every sentence is fact-checked against the week's headlines, and anything
 *     the headlines do not carry is cut (fees, dates and quotes included);
 *   - the description lists each outlet and headline used, and says the video
 *     is a roundup of his reporting, not affiliated with him.
 */

require('dotenv').config();

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { AITextService } = require('../../utils/ai-text-service');
const { ArchivalImageService } = require('../../utils/archival-images');
const { newsSearch } = require('../../utils/news-feed');
const { Logger } = require('../../utils/logger');
const { renderChecked, passedPhotos, unsupportedSentences, parseJson } = require('./story-short');
const { LANES } = require('./lanes');

// a club or a person: only a person's face is checked
const subjectKind = (s) => (/\b(f\.?c\.?|c\.?f\.?|a\.?c\.?|united|city|club|real|athletic|sporting|inter|national|team|hotspur|bayern|barcelona|arsenal|chelsea|liverpool|juventus|borussia|paris)\b/i.test(s) ? 'team' : 'person');

const ROOT = path.join(__dirname, '..', '..');
const logger = new Logger('RomanoWeekly');
// Five stories at ~30 words each, plus an opener and a closer: ~60-85s.
const WORDS = { min: 110, target: 150, max: 200 };
const words = (t) => String(t).trim().split(/\s+/).filter(Boolean).length;
const readJson = (p, fb) => { try { return JSON.parse(fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, '')); } catch { return fb; } };

async function pickStories(ai, corpus) {
  const prompt = `Below are this week's football headlines that mention Fabrizio Romano,
numbered, each with its outlet and date.

"""
${corpus}
"""

Pick the 8 biggest DISTINCT football stories Romano reported this week, biggest LAST. Rules:
- A story carried by several outlets beats one carried by one.
- Skip betting tips, podcasts, adverts, opinion pieces, and anything that is
  only "linked" without a claim attributed to Romano.
- Prefer headlines that STATE what he reported — a club tried and failed, an
  agreement, a bid, a refusal, a decision and what it was, "here we go". Skip
  headlines that only promise "updates", "latest", "news" or "the truth"
  without saying what it is: a story with nothing concrete to say is no story.
- "subject": the player, manager or club at the centre, as their English
  Wikipedia article is titled (used to find a photo).
- "claim": ONE sentence saying what Romano reported, using only what the
  headlines say. No fee, date or quote that is not in a headline.
- "headlines": the numbers of the headlines that carry it.

Return ONLY JSON: {"stories": [{"subject": "...", "claim": "...", "headlines": [1, 2]}]}`;
  return parseJson(await ai.generateText(prompt, { maxTokens: 2000, temperature: 0.3 })).stories || [];
}

async function writeScript(ai, picks, corpus, redo = '') {
  const prompt = `Write the narration for a ${WORDS.target}-word YouTube Short: Fabrizio Romano's
five biggest football stories of the week, counted down from five to one.

The five stories, biggest last:
${picks.map((p, i) => `${5 - i}. ${p.subject}: ${p.claim}`).join('\n')}

SOURCE — the only place you may take names, clubs, fees, dates and quotes from:
"""
${corpus}
"""

Structure:
1. Open in under 15 words: Fabrizio Romano's biggest stories this week, counted down.
2. "Number five" down to "Number one", one or two short sentences each, every one
   ATTRIBUTED to Romano ("Romano says", "according to Fabrizio Romano"), and
   each one saying WHAT he reported: who, which club, what happened. Never
   "provided updates", "revealed their stance" or "shared news" without the
   update or the stance itself (the first draft said only that, five times).
   Name the player or club right after "Number <n>:" so the picture matches.
3. Close with one short line that lands the week.

Style: spoken, punchy, short sentences, present tense. No "you", no "subscribe",
no emojis, no headings. Never state a rumour as fact. ${WORDS.min}-${WORDS.max} words.
Return only the narration.${redo}`;
  return String(await ai.generateText(prompt, { maxTokens: 1400, temperature: 0.5 }))
    .replace(/^#+.*$/gm, '').replace(/\*\*/g, '').replace(/[‐-‒]/g, '-').replace(/\s+/g, ' ').trim();
}

/** The narration, with every sentence the headlines do not support removed. */
async function verifiedScript(ai, picks, corpus) {
  let redo = '';
  for (let attempt = 1; attempt <= 3; attempt++) {
    const text = await writeScript(ai, picks, corpus, redo);
    const flagged = await unsupportedSentences(ai, text, { text: corpus });
    if (!flagged) { logger.warn(`draft ${attempt}: fact-check unavailable; not shipping unverified news`); continue; }
    const sentences = text.match(/[^.!?]+[.!?]+["'”’]?/g) || [text];
    const kept = sentences.filter((_, i) => !flagged.has(i)).join(' ').replace(/\s+/g, ' ').trim();
    if (flagged.size) logger.info(`fact-check cut ${flagged.size} sentence(s): ${[...flagged].map((i) => `"${sentences[i].trim().slice(0, 60)}"`).join(' | ')}`);
    // News is the one place a cut cannot be patched over with colour: if the
    // checker removed more than a fifth, the draft was guessing, so write again.
    if (flagged.size <= Math.ceil(sentences.length / 5) && words(kept) >= WORDS.min) return kept;
    redo = `\n\nYour previous draft stated things the headlines do not say:\n${[...flagged].map((i) => `- ${sentences[i].trim()}`).join('\n')}\nLeave anything like that out.`;
    logger.warn(`draft ${attempt}: ${flagged.size} unsupported, ${words(kept)} usable words`);
  }
  return null;
}

/**
 * Photos for the countdown, downloaded to `dir` and checked: Romano himself
 * for the intro, then each story's own subject (gatherForArticle, the
 * person's own pictures, not filename matches on a surname, which gave a metal
 * pole for "López"). A story whose subject has no photo that passes is left
 * out before anything is written. Returns { picks (5), saved, chapters }.
 */
async function roundupPhotos(archival, lane, picks, dir) {
  const CUES = ['five', 'four', 'three', 'two', 'one'];
  const year = new Date().getUTCFullYear();
  const groups = [];
  for (const p of [{ subject: 'Fabrizio Romano', intro: true }, ...picks]) {
    const subject = String(p.subject).replace(/\([^)]*\)/g, '').trim();
    const found = await archival.gatherForArticle(subject, subject, { total: 6 }).catch(() => []);
    const saved = await archival.downloadArchivalImages(found, dir);
    const main = found.find((f) => f.source === 'main');
    groups.push({ pick: p, name: subject, kind: subjectKind(subject), ref: main && saved.find((s) => s.title === main.title)?.path, photos: saved });
  }
  const ok = await passedPhotos({ lane, story: { title: 'Football transfer news of the week', moment: groups.map((g) => g.name).join(', ') }, year, groups });
  const left = groups.map((g) => ({ ...g, photos: g.photos.filter((p) => ok.has(p.path)).slice(0, 3) })).filter((g) => g.photos.length);
  const intro = left.filter((g) => g.pick.intro);
  const stories = left.filter((g) => !g.pick.intro).slice(-5);
  if (stories.length < 5) throw new Error(`only ${stories.length} of the week's stories have a photo that passed`);
  return {
    picks: stories.map((g) => g.pick),
    saved: [...new Map([...intro, ...stories].flatMap((g) => g.photos).map((p) => [p.path, p])).values()],
    chapters: stories.map((g, i) => ({ cue: CUES[i], photos: g.photos.map((p) => p.path) }))
  };
}

async function makeRomanoRoundup(laneName, { dryRun = false } = {}) {
  const lane = LANES.find((l) => l.name.toLowerCase() === String(laneName).toLowerCase());
  if (!lane) throw new Error(`no lane "${laneName}"`);
  const base = (...p) => path.join(ROOT, lane.dataRoot, ...p);
  const ai = new AITextService({});

  const items = await newsSearch('"Fabrizio Romano"', { days: 7, limit: 60 });
  if (items.length < 8) throw new Error(`only ${items.length} Romano headlines this week`);
  const corpus = items.map((it, i) => `${i + 1}. ${it.title} (${it.outlet}, ${it.date.slice(0, 10)})`).join('\n');
  logger.info(`${items.length} headlines naming Romano this week`);

  let picks = (await pickStories(ai, corpus)).filter((p) => p.subject && p.claim).slice(0, 8);
  if (picks.length < 5) throw new Error(`only ${picks.length} usable stories in the headlines`);
  logger.info(`stories: ${picks.map((p) => p.subject).join(' | ')}`);

  const day = new Date().toISOString().slice(0, 10);
  const id = `story-romano-week-${day}`;
  const imgDir = base('reference', id);
  const dropPhotos = () => fsp.rm(imgDir, { recursive: true, force: true });
  let photos = { saved: [], chapters: [] };
  if (dryRun) picks = picks.slice(-5);
  else {
    photos = await roundupPhotos(new ArchivalImageService(), lane, picks, imgDir).catch(async (e) => { await dropPhotos(); throw e; });
    picks = photos.picks;
  }

  const text = await verifiedScript(ai, picks, corpus);
  if (!text) { await dropPhotos(); throw new Error('no narration survived the fact-check'); }

  const title = "Fabrizio Romano's 5 Biggest Stories This Week";
  logger.success(`${id}: "${title}" — ${words(text)} words`);
  if (dryRun) return { id, title, text, picks, items };

  // Not part of the look A/B (only story shorts are), so it gets the new look wherever a lane has it.
  const checked = await renderChecked({
    lane, id, text, photos: photos.saved, minPhotos: 5, title, subject: `this week's football news: ${picks.map((p) => p.subject).join(', ')}`,
    opts: { style: ['on', 'ab'].includes(lane.v2) ? 'v2' : 'v1', title, tag: 'Weekly roundup', chapters: photos.chapters }
  }).finally(dropPhotos);
  if (checked.skip) throw new Error(checked.skip);
  const { rendered, photos: saved } = checked;

  const used = [...new Set(picks.flatMap((p) => p.headlines || []).map(Number))]
    .filter((n) => items[n - 1]).map((n) => `• ${items[n - 1].outlet}: ${items[n - 1].title}`);
  const credits = saved.map((s) => `• ${s.title.replace(/^File:/, '')} — ${String(s.artist || 'unknown').slice(0, 80)}, ${s.license}`);
  await fsp.writeFile(base('shorts', 'copy', `${id}_short.txt`),
    `${text}\n\nAs reported by Fabrizio Romano, via:\n${used.join('\n')}\n\n`
    + 'A weekly roundup of Fabrizio Romano\'s reporting. Not affiliated with Fabrizio Romano.\n'
    + `Photos (Wikimedia Commons):\n${credits.join('\n')}${rendered.music ? `\n\n${rendered.music}` : ''}`);

  const queuePath = base('queue.json');
  const queue = readJson(queuePath, { topics: [] });
  queue.topics.push({
    id, topic: `Fabrizio Romano's football news, week to ${day}`, status: 'short', shortTitle: title, categoryId: lane.categoryId,
    keywords: ['Fabrizio Romano', 'transfer news', 'football news', ...picks.map((p) => p.subject)].slice(0, 15)
  });
  await fsp.writeFile(queuePath, JSON.stringify(queue, null, 2));
  return { id, title, video: rendered.video, seconds: rendered.seconds, reviewed: true };
}

if (require.main === module) {
  const args = process.argv.slice(2);
  makeRomanoRoundup(args.find((a) => !a.startsWith('--')), { dryRun: args.includes('--dry-run') })
    .then((r) => console.log(JSON.stringify(r, null, 2)))
    .catch((e) => { logger.error(`romano-weekly failed: ${e.message}`); process.exit(1); });
}

module.exports = { makeRomanoRoundup, roundupPhotos };
