#!/usr/bin/env node
/**
 * A 20-50s story short about one dramatic, documented moment (each lane's
 * story.words sets the length).
 *
 *   node scripts/autopilot/story-short.js "Football Files"            # make one
 *   node scripts/autopilot/story-short.js "Football Files" --dry-run  # pick + write, render nothing
 *   node scripts/autopilot/story-short.js "Football Files" --sequel <story id> --dry-run   # its next part
 *   node scripts/autopilot/story-short.js "Football Files" --article "Harry Kane" \
 *     --moment "On 26 October 2026 Kane won the Ballon d'Or." --title "Why Harry Kane Won the Ballon d'Or"
 *   node scripts/autopilot/story-short.js "Football Files" --series --dry-run  # the planned series part due (series.js)
 *
 * Why this format. Measured 2026-10-07 across ~2,000 recent videos in 30
 * niches: the fastest-growing young football channel, GOATED90 (created
 * Nov 2025, 130K subs, 351M views), posts one story every day or two, every
 * one 2:30-3:00 long, every one about a FAMOUS name at a dramatic turn —
 * "When Balotelli Completely Lost His Mind 😭🔥" 4.4M, "The Ronaldo Comeback
 * Nobody Was Ready For" 2.0M, "The Man Who DESTROYED the Galácticos 💀" 1.1M.
 * PureGrit (NFL, 154K subs) is the same shape at 45-60s. This channel had been
 * making the opposite: 45s shorts about obscure subjects (Scarborough F.C.).
 *
 * What stays from this repo's rules: every fact comes from the Wikipedia
 * article the story is verified against, never from model memory, and every
 * picture is a Commons photo of the subject, credited in the description.
 */

require('dotenv').config();

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const axios = require('axios');
const { AITextService } = require('../../utils/ai-text-service');
const { ResearchService } = require('../../utils/research-service');
const { ArchivalImageService } = require('../../utils/archival-images');
const { ShortsFactory } = require('../../utils/shorts-factory');
const { Logger } = require('../../utils/logger');
const { LANES } = require('./lanes');
const { footballNews } = require('../../utils/news-feed');
const { renderStoryV2 } = require('../../utils/short-style-v2');
const { reviewShort } = require('../../utils/video-review');
const { distinctPhotos, verifyPerson, vetPhotos, nameMismatches, CheckDown, bare } = require('../../utils/photo-check');
const failures = require('./story-failures');
const { findFootage } = require('../../utils/archive-footage');
const { tightenNarration } = require('../../utils/tighten-narration');
const { storyBank } = require('./story-bank');
const { teamTheme } = require('../../utils/broll');
const { SERIES, seriesPartDue, partId, NUMBER_WORDS } = require('./series');

const ROOT = path.join(__dirname, '..', '..');
const logger = new Logger('StoryShort');

// ~1:50-2:55 at Edge TTS pace; a lane can set its own via story.words.
const DEFAULT_WORDS = { min: 250, target: 360, max: 420 };
// A cut every ~3.5s: at 20-50s, 6s holds left a short with four slow stills.
const SECONDS_PER_IMAGE = 3.5;

const fold = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
const slug = (s, max = 30) => fold(s).replace(/\([^)]*\)/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, max).replace(/-$/, '');
const words = (t) => String(t).trim().split(/\s+/).filter(Boolean).length;
const readJson = (p, fb) => { try { return JSON.parse(fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, '')); } catch { return fb; } };

function parseJson(raw) {
  const text = String(raw || '').replace(/```(?:json)?/gi, '');
  const s = text.indexOf('{');
  const e = text.lastIndexOf('}');
  if (s === -1 || e <= s) throw new Error('no JSON in reply');
  return JSON.parse(text.slice(s, e + 1));
}

// What each lane's stories are about. A lane without its own `story` block in
// lanes.js gets the football brief, which is where this format was measured.
const DEFAULT_STORY = {
  examples: [
    'When Balotelli Completely Lost His Mind 😭🔥  (4.4M)',
    'The Ronaldo Comeback Nobody Was Ready For 😭🔥  (2.0M)',
    'How Did Ronaldo Even Do This 😭🔥  (1.5M)',
    'Football Gave Torres the SAME Chance Twice  (1.2M)',
    'The Man Who DESTROYED the Galácticos 💀  (1.1M)',
    'The Champions League Run That Made ZERO Sense 😭🔥  (1.0M)',
    'When Karma DESTROYED an Entire National Team 😭🔥  (0.7M)'
  ],
  scope: 'About a FAMOUS footballer, manager, club or national team that casual fans\n'
    + '  worldwide know. Not obscure lower-league subjects.\n'
    + '- One specific, dramatic episode with an arc: meltdown, betrayal, impossible\n'
    + '  comeback, karma, redemption, rivalry turning into war, a season that made no\n'
    + '  sense, a career that collapsed, a disappearance.',
  captionExample: 'Mario Balotelli',
  tags: ['football', 'football story']
};

/**
 * What the world looked up on Wikipedia yesterday — the cheapest honest signal
 * of what people care about today. A story about a name people are already
 * searching gets pushed by search and the Shorts feed's freshness; a 1995
 * Cantona story competes with everything. Never fatal: [] on any failure.
 */
async function trending(limit = 150) {
  const d = new Date(Date.now() - 86400000);
  const ymd = `${d.getUTCFullYear()}/${String(d.getUTCMonth() + 1).padStart(2, '0')}/${String(d.getUTCDate()).padStart(2, '0')}`;
  try {
    const { data: json } = await axios.get(`https://wikimedia.org/api/rest_v1/metrics/pageviews/top/en.wikipedia/all-access/${ymd}`, {
      headers: { 'User-Agent': 'youtube-automation-engine/1.0 (autopilot trending check)' },
      timeout: 15000
    });
    return (json.items?.[0]?.articles || [])
      .map((a) => a.article.replace(/_/g, ' '))
      .filter((t) => !/^(Main Page|Special:|Wikipedia:|Portal:|File:|Help:|Talk:|Category:|Template:|Deaths in |List of |\d{4} in )/.test(t))
      .slice(0, limit);
  } catch {
    return [];
  }
}


// Is this article about football (soccer)? Counted over the whole article, so a
// basketball star's one line about loving AC Milan does not make him a footballer.
const FOOTBALL_WORDS = /\b(football(?:er|ers)?|soccer|goalkeeper|striker|midfielder|defender|fifa|uefa|world cup|premier league|la liga|serie a|bundesliga|ligue 1|champions league|ballon d'or)\b/gi;
const NOT_SOCCER = /\b(american football|college football|canadian football|gaelic football|australian rules football|nfl)\b/gi;
const OTHER_SPORT = /\b(basketball|nba|baseball|mlb|nfl|quarterback|touchdown|ice hockey|nhl|tennis|golf|boxing|boxer|cricket|rugby|formula one|grand prix|wrestling|wrestler|mma|ufc)\b/gi;
function footballArticle(text) {
  const t = String(text);
  const count = (re) => (t.match(re) || []).length;
  const soccer = count(FOOTBALL_WORDS) - count(NOT_SOCCER);
  // Robert Enke's article says it 6 times and no other sport; Kobe Bryant's 3
  // times against 109 for basketball; Usain Bolt's 7 against 5.
  return soccer >= 3 && soccer >= 2 * count(OTHER_SPORT);
}

/**
 * Is `b` the episode `a` already told, in other words? Shared distinctive
 * words of title + moment (years included, generic football words not),
 * stemmed to 6 letters. On Football Files' 38 stories (9 Nov) it flags the
 * 12 repeat pairs (Munich x3, Baggio x3, Zidane, Speed, Neymar, Juventus,
 * Cantona, Foé) and nothing else.
 */
const EPISODE_STOP = new Set(('football footballer footballers world after before their with from into during when which that this were have been '
  + 'team club match game player players final finals years year season league cups championship national history career first last over under '
  + 'about against more most dies died death killed kills tragic story what where while would could they them then than also only even just like '
  + 'onto upon shorts part sport sports famous legend legends star stars shocking moment night today ever every never nearly home away').split(' '));
const episodeWords = (s) => new Set((fold(`${s.title || ''} ${s.moment || ''}`).match(/[a-z]{4,}|(?:1[89]|20)\d\d/g) || [])
  .filter((w) => !EPISODE_STOP.has(w)).map((w) => w.slice(0, 6)));
// Ancient dates ("146 BCE", "AD 59", "64 CE") as "146bc" / "59ad". The modern
// 4-digit years above never see them, so Rome razing Carthage in 146 BCE went
// out on 19 Nov (as "Carthage") and again on 20 Nov (as "Scipio Aemilianus").
const ancientYears = (s) => new Set([...fold(`${s.title || ''} ${s.moment || ''}`)
  .matchAll(/\b(\d{1,4})\s?bce?\b|\b(?:ad|ce)\s?(\d{1,4})\b|\b(\d{1,4})\s?(?:ad|ce)\b/g)]
  .map((m) => (m[1] ? `${m[1]}bc` : `${m[2] || m[3]}ad`)));
function sameEpisode(a, b) {
  // Two different clubs going bust are two stories: Leeds was blocked as a
  // repeat of Portsmouth's administration (9 Nov preview). One story must
  // name the other's subject (Munich's newsreel story names Manchester United).
  const subj = (s) => (fold(s.subject).match(/[a-z]{4,}/g) || []).filter((w) => !EPISODE_STOP.has(w));
  const text = (s) => fold(`${s.title || ''} ${s.moment || ''} ${s.subject || ''}`);
  if (!subj(a).some((w) => text(b).includes(w)) && !subj(b).some((w) => text(a).includes(w))) return false;
  // Linked subjects in the same ancient year are the same episode told twice.
  const yearsA = ancientYears(a);
  if ([...ancientYears(b)].some((y) => yearsA.has(y))) return true;
  const A = episodeWords(a);
  const B = episodeWords(b);
  let n = 0;
  for (const w of A) if (B.has(w)) n++;
  // An old upload is a title alone, with fewer words to share.
  if (!a.moment || !b.moment) return n >= 3 && n / Math.min(A.size, B.size) >= 0.5;
  return n >= 4 && n / Math.min(A.size, B.size) >= 0.4;
}

// A star-first picker ran 7-9 Nov 2026 (today's stars, their records and
// debuts, 20-30s). Its shorts got 84-305 views each on Football Files, where
// the dark stories the channel was built on get ~1,000 (DARK_FOOTBALL_STORY in
// lanes.js), so it was taken out on 9 Nov. Famous names stay; trivia goes.

// Sentences this kind of channel is made of: a death, a crime, a ban, a disaster.
const DARK_LINE = /\b(died|dies|death|dead|killed|murder(ed)?|assassinat\w+|execut(ed|ion)|poison(ed)?|shot|stabbed|suicide|took (his|her) own life|arrest(ed)?|jailed|imprison(ed|ment)|prison|sentenced|convicted|charged|fraud|brib(e|ed|ery)|corrupt(ion)?|scandal|banned|ban|suspen(ded|sion)|doping|tested positive|crash(ed)?|disaster|collapsed|cardiac arrest|heart attack|cancer|kidnapp(ed|ing)|riots?|stampede|crush|relegat(ed|ion)|bankrupt(cy)?|sacked|dismissed|expelled|explosion|career-ending|assault(ed)?|stripped|match-fixing|racis[mt]|coma|paraly[sz]ed|exiled?|betray(ed|al)|massacre|siege|revolt|plague|burn(ed|t))\b/i;
const DATED = /\b(1[89]\d\d|20\d\d)\b|\b\d{1,4}\s?(BC|BCE|AD|CE)\b/;
// Not offered to an automatic picker: one sentence cannot carry how a sexual
// offence case ended (the first test offered Dani Alves's 2024 rape sentence,
// which an appeal court overturned in 2025).
const NOT_FOR_AUTO = /\b(rape[ds]?|sexual(ly)?|sex|minors?|underage|child(ren)?|paedophil\w*|pedophil\w*|domestic (violence|abuse))\b/i;
// The same rule for whole candidates and finished scripts, narrower so a death
// story that mentions "his two children" still goes out. On 20 Nov a news pick
// slipped past the bank-only filter: Dani Alves's case went out titled "Dani
// Alves was allegedly assaulted", as if he were the victim.
const SEXUAL_CASE = /\b(rape[ds]?|raping|rapist|sexual(ly)? (assault\w*|abuse\w*|offen[cs]e\w*|misconduct|harass\w*)|sex(ual)? (offen[cs]e\w*|crimes?|abuse)|paedophil\w*|pedophil\w*|child (sex|abuse)\w*)\b/i;

/**
 * Stories for the bank's famous names, each made from a sentence of the
 * subject's own article: the model chooses among real lines and writes the
 * title, so it cannot invent the episode. Given only the names (11-16 Nov
 * 2026) it invented one for nearly every name ("Modrić was arrested in 2020
 * for a €3 million tax fraud", "Owen's 2009 car crash left a passenger
 * dead"); the article check rejected them all and Football Files fell to one
 * short a day. A different handful of subjects each run and round (`seed`).
 */
// What the bank picks for the ordinary dark format. A format test (lanes.js
// `test.story.bank`) passes its own: which lines, from which year on, which pick.
const DARK_PICK = 'the most gripping short: a death, a crime, a scandal, a ban, a disaster, a collapse, a betrayal. '
  + 'Take the shocking moment itself, not its aftermath, paperwork or anniversaries. '
  + 'Answer line 0 for a subject with no gripping sentence (routine career facts, results, transfers).';
const DARK_TITLE = '40 to 60 characters, opening on the name people know, then the shocking fact itself stated plainly, no question, no emoji.';

/*
 * Title length, letters only (this owner's Football Files, 23 Dec 2026, medians):
 * up to 35 characters 73-182 views, 36-50 ~780, 51-65 ~980, over 65 25-56.
 */
const TITLE = { min: 40, max: 60 };
const titleLength = (t) => String(t || '').replace(/\p{Extended_Pictographic}\uFE0F?/gu, '').replace(/\s+/g, ' ').trim().length;
const titleFits = (t) => titleLength(t) >= TITLE.min && titleLength(t) <= TITLE.max;

/** The story's title, rewritten to 40-60 characters when it is not; null when no rewrite fits. */
async function fitTitle(ai, story, subject, brief) {
  if (titleFits(story.title)) return story.title;
  const names = fold(subject).match(/[a-z]{4,}/g) || [fold(subject)];
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const got = parseJson(await ai.generateText(`Rewrite this YouTube Shorts title: "${story.title}"
Subject: ${subject}. The episode: ${story.moment}
SOURCE:
"""
${brief.text.slice(0, 4000)}
"""
Write 6 titles of 45 to 58 characters each (count them). Each names ${subject} the way people
know the name, as early as possible, and states the most shocking fact of the episode in plain
words. No question, no emoji, no hype, nothing the SOURCE does not say.
Return ONLY JSON: {"titles": ["...", "..."]}`, { maxTokens: 1500, temperature: 0.6 })).titles || [];
      const ok = got.map((t) => String(t).replace(/[\u2010-\u2012]/g, '-').replace(/\s+/g, ' ').replace(/[.\s]+$/, '').trim())
        .find((t) => titleFits(t) && names.some((w) => fold(t).includes(w)));
      if (ok) return ok;
    } catch { /* asked once more */ }
  }
  return null;
}

/*
 * Small gestures are not stories: "Iwobi Dedicated Goal to His Mentor" and "The
 * Scarf That Said No to the Glazers" (Dec 2026). A gesture for someone who died
 * is one (Iniesta's goal for Dani Jarque).
 */
const TRIVIA = /\b(dedicat\w*|tributes?|scar(f|ves)|tattoos?|statue|nickname\w*|shirt number|squad number|haircut|hairstyle|autograph|favou?rite)\b/i;
const GRAVE = /\b(died|dies|dead|death|killed|murder\w*|cancer|funeral|coma|collapsed|banned|arrest\w*|prison|jailed|attack\w*)\b/i;
// Nor is a count: "Zlatan Ibrahimović nets 155th & 156th in final PSG match" (23 Dec 2026).
const COUNT = /\b\d+(st|nd|rd|th)\b[^.]{0,30}\b(goals?|caps?|appearances?|assists?)\b|\b(nets?|netted|scor(es|ed)|goals?|caps?)\b[^.]{0,20}\b\d+(st|nd|rd|th)\b(?! minute)|\b(goal|scoring|appearance) record\b/i;
const isTrivia = (s) => {
  const t = `${s.title || ''} ${s.moment || ''}`;
  return (TRIVIA.test(t) || COUNT.test(String(s.title || ''))) && !GRAVE.test(t);
};

/**
 * This channel's own results for the pickers: its public story shorts 2 to 21
 * days old, the most and the least watched. The topics then follow what this
 * audience actually watched, run after run (2026-11-23, the user: "make sure
 * ... the topics are developing themself"). Null without a token or quota,
 * as in the preview workflow: the pickers then run as before.
 */
async function ownResults(lane, ledger) {
  try {
    const now = Date.now();
    const items = Object.entries(ledger)
      .filter(([id, v]) => /^story-/.test(id) && v.videoId && v.privacyStatus === 'public' && !v.hidden)
      .map(([, v]) => ({ videoId: v.videoId, title: String(v.title || '').replace(/\s*#Shorts$/i, '').trim(), at: Date.parse(v.publishedAt || v.uploadedAt || 0) }))
      // Series parts are another format, and a sexual-offence case is no longer
      // picked automatically (SEXUAL_CASE), so neither is shown as a model.
      .filter((x) => x.title && !/\(Part \d+\)/i.test(x.title) && !SEXUAL_CASE.test(x.title)
        && now - x.at > 2 * 86400000 && now - x.at < 14 * 86400000);
    if (items.length < 6) return null;
    const { google } = require('googleapis');
    const creds = JSON.parse(fs.readFileSync(path.join(ROOT, 'config', 'credentials.json'), 'utf8')).youtube;
    const oauth = new google.auth.OAuth2(creds.client_id, creds.client_secret, (creds.redirect_uris || [])[0]);
    oauth.setCredentials(JSON.parse(fs.readFileSync(path.join(ROOT, 'config', lane.tokens), 'utf8')).youtube);
    const yt = google.youtube({ version: 'v3', auth: oauth });
    const views = new Map();
    for (let i = 0; i < items.length; i += 50) {
      const r = await yt.videos.list({ part: 'statistics', id: items.slice(i, i + 50).map((x) => x.videoId).join(',') });
      for (const v of r.data.items || []) views.set(v.id, Number(v.statistics?.viewCount) || 0);
    }
    // Under 10 views is a short the feed never showed (Viral Vault's first week),
    // not the audience's verdict on its topic.
    const scored = items.filter((x) => views.get(x.videoId) >= 10).map((x) => ({ ...x, views: views.get(x.videoId) }))
      .sort((a, b) => b.views - a.views);
    if (scored.length < 6) return null;
    const n = Math.min(6, Math.floor(scored.length / 3));
    return { worked: scored.slice(0, n), flopped: scored.slice(-n).reverse() };
  } catch (e) {
    logger.info(`own results unavailable (${String(e.message).slice(0, 80)})`);
    return null;
  }
}

const resultsBlock = (r) => (r ? `
THIS CHANNEL'S OWN RESULTS, views after 2+ days from its own audience. They outrank every
outside example: pick more of what worked (the same kind of subject, turn and title shape)
and nothing like what flopped.
Worked:
${r.worked.map((x) => `- "${x.title}" (${x.views.toLocaleString('en-US')} views)`).join('\n')}
Flopped:
${r.flopped.map((x) => `- "${x.title}" (${x.views.toLocaleString('en-US')} views)`).join('\n')}
` : '');

async function bankStories(ai, research, lane, bank, { seed = '', subjects = 10, line: lineRule = DARK_LINE, minYear = 0, pick = DARK_PICK, title: titleRule = DARK_TITLE, results = null } = {}) {
  if (!bank.length) return [];
  // a line about a year this recent or later: photos from then exist (the era rule)
  const recentEnough = (x) => !minYear || (x.match(/\b(?:19|20)\d\d\b/g) || []).some((y) => Number(y) >= minYear);
  let h = 2166136261;
  for (const ch of String(seed)) h = Math.imul(h ^ ch.charCodeAt(0), 16777619);
  const rand = () => ((h = Math.imul(h ^ (h >>> 15), 2246822507) >>> 0) / 4294967296);
  const pool = bank.map((b) => [rand(), b]).sort((a, b) => a[0] - b[0]).map(([, b]) => b).slice(0, subjects);
  const cands = [];
  for (const b of pool) {
    const full = await research.buildBriefFromArticle(b.article, { maxChars: 150000 }).catch(() => null);
    if (!full?.text || full.text.length < 3000) continue;
    const all = [...new Set((full.text.match(/[^.!?\n]+[.!?]/g) || []).map((x) => x.replace(/\s+/g, ' ').trim()))]
      .filter((x) => x.length > 60 && x.length < 300 && lineRule.test(x) && DATED.test(x) && !NOT_FOR_AUTO.test(x) && recentEnough(x));
    // up to 14, spread over the whole article: the end of a life is at the end
    const step = Math.max(1, all.length / 14);
    const lines = Array.from({ length: Math.min(14, all.length) }, (_, i) => all[Math.floor(i * step)]);
    if (lines.length) cands.push({ article: full.title || b.article, subject: b.article.replace(/\([^)]*\)/g, '').trim(), lines });
  }
  if (!cands.length) return [];
  const prompt = `You pick stories for the YouTube Shorts channel "${lane.name}".
Below are real sentences from Wikipedia articles, grouped by subject. For each subject
choose the ONE sentence that would make ${pick}
Then write that story's title: ${titleRule} Use only what the
sentence says.
${resultsBlock(results)}
${cands.map((c, i) => `\nSubject ${i + 1}: ${c.subject}\n${c.lines.map((l, j) => `  ${j + 1}. ${l}`).join('\n')}`).join('\n')}

Return ONLY JSON: {"picks": [{"subject": 1, "line": 3, "title": "..."}]}`;
  const picks = parseJson(await ai.generateText(prompt, { maxTokens: 2500, temperature: 0.3 })).picks || [];
  const out = [];
  for (const p of picks) {
    const c = cands[Number(p.subject) - 1];
    const line = c?.lines[Number(p.line) - 1];
    const title = String(p.title || '').trim();
    if (!c || !line || title.length < 10 || title.length > 100) continue;
    // the title names its subject (one of the name's own words)
    const names = fold(c.subject).match(/[a-z]{4,}/g) || [];
    if (!names.some((w) => fold(title).includes(w))) continue;
    out.push({ article: c.article, subject: c.subject, moment: line, title });
  }
  if (!out.length) logger.info(`bank stories: none usable (${cands.length} subject(s) read, ${picks.length} pick(s))`);
  if (out.length) logger.info(`bank stories: ${out.map((s) => s.title).join(' | ')}`);
  return out;
}

async function propose(ai, lane, avoid, hot = [], news = [], bank = [], results = null) {
  const story = lane.story || DEFAULT_STORY;
  const prompt = `You pick stories for the YouTube Shorts channel "${lane.name}".

The format that is winning right now (titles and views from young channels):
${story.examples.map((e) => `- ${e}`).join('\n')}
${resultsBlock(results)}${news.length ? `
IN THE NEWS — this channel's headlines from the last two days. A story about
one of these beats any old one (Kane's Ballon d'Or, posted the morning after,
outran every short before it) — but ONLY if the episode is already written up
in the subject's English Wikipedia article, because it will be checked there:
${news.map((n) => `- ${n.title} (${n.outlet})`).join('\n')}
` : ''}${hot.length ? `
TRENDING — yesterday's most-read English Wikipedia articles, i.e. what people are
searching for right now. If any of these fits this channel's scope (a person,
club, event or thing it would cover), make your FIRST proposals about them:
${hot.join(' | ')}
` : ''}${bank.length ? `
STORY BANK: famous subjects this channel has NEVER covered, most-read first
(English Wikipedia readers a month; scripts/autopilot/story-bank.js). Make at least
7 of your 10 proposals about these, each on the most shocking or dramatic episode
its own article tells, with "article" exactly as written here:
${bank.map((b) => `- ${b.article} (${b.views.toLocaleString('en-US')} a month)`).join('\n')}
` : ''}
Propose 10 stories like these. Rules:
- ${story.scope}
- It must be documented in that subject's English Wikipedia article.
- "article": the EXACT English Wikipedia article title of the person, event or thing.
- "subject": the name a photo caption would use (e.g. "${story.captionExample}"), no parentheses.
- "moment": one sentence naming the episode, with its year.
- "title": ${story.titleRule || `40 to 60 characters, opens on the name people know, states the shocking
  fact or twist in plain words. Usually NO emoji; at most ONE, and
  only where it truly fits (the 1,000-view weeks before 8 Nov had none; the
  emoji-on-every-title weeks after fell to a few hundred on both channels).
  Capitalise like the examples. Never promise something the article cannot back.`}
  A suicide is "took his own life" or "died by suicide", never "commits suicide".
  A death or a suicide gets 💔 or no emoji, never 😱 🤯 🔥 😳.
- Do NOT reuse anything already posted:
${avoid.map((t) => `  - ${t}`).join('\n') || '  (nothing yet)'}

Return ONLY JSON: {"stories": [{"article": "...", "subject": "...", "moment": "...", "title": "..."}]}`;
  return parseJson(await ai.generateText(prompt, { maxTokens: 3000, temperature: 0.95 })).stories || [];
}

/**
 * Follow-up episodes for a short that did well: what happened AFTER its moment,
 * taken from the same article, so Part 2 is verified exactly the way Part 1 was.
 */
async function proposeSequel(ai, lane, parent, previously, brief) {
  const prompt = `You plan sequels for the YouTube Shorts channel "${lane.name}".

A short about ${parent.subject} did well with viewers. Its episode: ${parent.moment}
Its narration:
"""
${previously}
"""

Wikipedia article "${brief.title}":
"""
${brief.text.slice(0, 12000)}
"""

Propose up to 4 follow-up episodes for the next part. Rules:
- Each must happen AFTER that episode and continue the same story: the fallout,
  the consequence, the next chapter, how it ended for them.
- It must be stated in the article above, and not already told in the narration.
- Most dramatic first: the one a viewer of the first part would most want to
  know. The first one that passes the fact-check is the one that gets made.
- "moment": one sentence naming the follow-up episode, with its year.
- "title": under 50 characters, states the twist in plain words, and makes sense
  to a viewer who never saw the first part. No emoji, no "Part" (added later).

Return ONLY JSON: {"stories": [{"moment": "...", "title": "..."}]}`;
  return parseJson(await ai.generateText(prompt, { maxTokens: 2000, temperature: 0.7 })).stories || [];
}

/**
 * The part of a long article that is about this episode. Famous players'
 * articles run past 60,000 characters and the episode (Maradona's 1986
 * quarter-final, Zidane's 2006 final) sits deep inside; handing the writer the
 * first 12,000 meant writing from memory, and the fact-check then cut 12 of 14
 * sentences. The lead paragraph plus the paragraphs that mention the episode's
 * own words, in article order, is what the writer and checker both see.
 *
 * maxChars stays under what supported() and narrate() actually read (9,000).
 * At 10,000, a late-article episode — the very kind this exists for — was
 * kept and then sliced off: Mbappé's "Chinese dictator" paragraph (2026-10-30)
 * sat at characters 8,000-9,400, so the checker saw the quote but not the
 * apology, answered NO, and the story was dropped.
 */
const STOP = new Set('with that this from their after when which into over about were have been they them then than also what while where there would could his her the and for its was who how why one two'.split(' '));
function focusBrief(brief, story, maxChars = 8500) {
  const paras = brief.text.split(/\n{2,}|\n(?=[A-Z])/).map((p) => p.trim()).filter((p) => p.length > 40);
  // A series part's `focus` adds words to steer which paragraphs are kept,
  // without loading the moment (which the article check reads) with detail.
  const keys = [...new Set(fold(`${story.moment} ${story.title || ''} ${story.focus || ''}`).match(/[a-z0-9]{4,}/g) || [])].filter((k) => !STOP.has(k));
  const scored = paras.map((p, i) => {
    const f = fold(p);
    return { i, p, score: keys.reduce((a, k) => a + (f.includes(k) ? (/^\d{4}$/.test(k) ? 3 : 1) : 0), 0) };
  });
  const keep = new Set([0]);
  let size = paras[0]?.length || 0;
  for (const s of [...scored].sort((a, b) => b.score - a.score)) {
    if (s.score === 0 || size + s.p.length > maxChars) continue;
    keep.add(s.i);
    size += s.p.length;
  }
  const text = scored.filter((s) => keep.has(s.i)).map((s) => s.p).join('\n\n');
  return { ...brief, text };
}

async function supported(ai, story, brief) {
  const prompt = `Wikipedia article "${brief.title}":
"""
${brief.text.slice(0, 9000)}
"""

Does this text describe this specific episode in enough detail to narrate it:
"${story.moment}"
Answer YES or NO.`;
  try {
    return /^\W*yes\b/i.test(String(await ai.generateText(prompt, { maxTokens: 400, temperature: 0 })).trim());
  } catch {
    return false;
  }
}

function unsourcedNumbers(text, brief) {
  const f = (t) => t.normalize('NFKD').replace(/,/g, '').toLowerCase();
  const src = f(brief);
  return [...new Set(f(text).match(/\d[\d.:]*/g) || [])]
    .map((x) => x.replace(/[.:]+$/, ''))
    .filter((x) => x.length > 1 && !src.includes(x));
}

/**
 * Sentence-level fact check against the brief. The number check alone let a
 * Zidane draft through that swapped who scored first in the 2006 final and
 * invented a free kick — every figure in it existed somewhere in the article.
 * Returns the sentences the source does not support.
 */
async function unsupportedSentences(ai, text, brief) {
  const sentences = text.match(SENTENCE) || [text];
  const numbered = sentences.map((s, i) => `${i + 1}. ${s.trim()}`).join('\n');
  const prompt = `You are a strict fact-checker. SOURCE:
"""
${brief.text.slice(0, 11000)}
"""

NARRATION, numbered by sentence:
${numbered}

For each sentence, decide whether every factual claim in it (who did what,
when, in what order, scores, results, quotes) is stated or directly implied
by the SOURCE. Pure scene-setting with no factual claim ("Tension mounted.")
counts as supported. But scene-setting that implies a match event (extra time,
penalties, a late goal, a comeback, a red card, an injury) IS a claim: "the
clock ticked toward extra time" in a semi-final won 2–1 in normal time is
unsupported. A claim the source does not mention counts as unsupported.

Return ONLY JSON: {"unsupported": [sentence numbers]}`;
  try {
    const out = parseJson(await ai.generateText(prompt, { maxTokens: 1500, temperature: 0 }));
    return new Set((out.unsupported || []).map(Number).filter((n) => n >= 1 && n <= sentences.length).map((n) => n - 1));
  } catch {
    return null;   // the checker failed: treat the draft as unverified
  }
}

/**
 * Gemini writes the script when it can: it tells a story in order, where
 * gpt-oss at low reasoning drifted into a backwards career recap. Its free tier
 * is 20 requests a day, which two shorts with retries fit inside; when it is
 * out, AITextService falls through to the backups on its own.
 */
function writerAI() {
  const prev = process.env.AI_TEXT_PROVIDER;
  process.env.AI_TEXT_PROVIDER = process.env.STORY_WRITER_PROVIDER || 'gemini';
  const writer = new AITextService({});
  if (prev === undefined) delete process.env.AI_TEXT_PROVIDER; else process.env.AI_TEXT_PROVIDER = prev;
  return writer;
}

/**
 * Why a narration's first sentence would not stop a thumb, or null. Measured
 * on the channel: the 95%-retention short opened "Ten days after scoring an
 * own goal, he was murdered." (10 words, the twist stated flat); Real Madrid
 * 2022 Part 1 opened on a 14-word summary that gave the comeback away.
 */
const HYPE = /\b(breathtaking|stunning|incredible|legendary|epic|unbelievable|iconic|remarkable|historic|orchestrated|extraordinary|astonishing)\b/i;
// A dot between digits ("3.5 million") does not end a sentence.
const SENTENCE = /(?:[^.!?]|\.(?=\d))+[.!?]+["'”’]?/g;
/**
 * Dots that end no sentence, written away before anything splits the text on
 * them: "At 2 a.m. on April 27" lost its "m." as an unsupported sentence and was
 * read out as "2 a." (Gary Speed and Eastland went out that way, and the 23 Dec
 * 2026 Sultana preview).
 */
const spokenDots = (text) => String(text)
  .replace(/\b([aApP])\.\s?[mM]\.(?=["'”’)]*\s+\p{Lu}|\s*$)/gu, (_, x) => `${x.toUpperCase()}M.`)
  .replace(/\b([ap])\.\s?m\b\.?/gi, (_, x) => `${x.toUpperCase()}M`)
  .replace(/\b(Mr|Mrs|Ms|Dr|St|Jr|Sr|Lt|Col|Capt|Gen|Sgt|Prof|vs)\.(?=\s+\p{Lu})/gu, '$1')
  .replace(/\b(No|vs|c)\.(?=\s+\d)/g, '$1')
  .replace(/\b(?:\p{Lu}\.){2,}(?=["'”’)]*\s+(?:The|It|He|She|They|But|And|Then|In|On|At|His|Her|Their|A|An|By|When|After|No|Only|This|That)\b|\s*$)/gu, (x) => `${x.replace(/\./g, '')}.`)
  .replace(/\b(?:\p{Lu}\.){2,}/gu, (x) => x.replace(/\./g, ''))
  // an initial ("Roy J. Plunkett"), not "World War I. The ..."
  .replace(/\b(?![IVX])(\p{Lu})\.(?=\s+\p{Lu}\p{Ll})/gu, '$1');
function hookProblem(text) {
  const first = (String(text).match(/^[^.!?]+[.!?]/) || [String(text)])[0].trim();
  const n = first.split(/\s+/).filter(Boolean).length;
  if (n > 14) return `the first sentence is ${n} words; keep it to 12`;
  if (HYPE.test(first)) return `"${first.match(HYPE)[0]}" is a hype adjective; state the fact instead`;
  if (/^(on|in|during|back in)\s+(\d|the\s+\d|(january|february|march|april|may|june|july|august|september|october|november|december)\b)/i.test(first)) return 'it opens on a date; open on the moment or the fact';
  // "275. That is when Emperor Aurelian was murdered" (23 Dec 2026 preview): a year shocks nobody.
  if (/^\d{1,4}(\s?(ad|bc|ce|bce))?[.!?]\s+(that|this|it) (is|was) (when|the year)\b/i.test(String(text).trim())) return 'it opens on a year; open on the moment or the fact';
  return null;
}

/**
 * The names in the title that the first two sentences never say, or null.
 * "Spain Lost to Morocco, So They Hired Their Youth Coach" (7 Nov) opened on
 * de la Fuente "staring at the empty bench" and never said Morocco at all:
 * 213 views, Studio's verdict "more viewers swiped away". A name is a title
 * word the source writes capitalised mid-sentence and never in lower case.
 */
function promiseProblem(text, title, source = '') {
  const head = fold((String(text).match(/[^.!?]+[.!?]+/g) || [String(text)]).slice(0, 2).join(' '));
  const src = String(source);
  const esc = (w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const names = [...new Set((String(title || '').replace(/\(Part \d+\)/i, '').match(/\p{L}[\p{L}'’-]{2,}/gu) || [])
    .map((w) => w.replace(/['’]s$/i, '')))]
    .filter((w) => /^\p{Lu}/u.test(w)
      && new RegExp(`[a-z,;] ${esc(w)}(?!\\p{L})`, 'u').test(src)
      && !new RegExp(`(?<!\\p{L})${esc(w.toLowerCase())}(?!\\p{L})`, 'u').test(src));
  const missing = names.filter((w) => !head.includes(fold(w)));
  return missing.length ? `the title promises ${missing.join(' and ')}, but the first two sentences never say it; open on it` : null;
}

/**
 * A Gemini lite model, called directly: each has its own free daily quota, so
 * the hook contest never eats the script writer's gemini-3.5-flash requests.
 * Lite models refuse a thinkingBudget (400), so none is sent.
 */
async function liteText(prompt, { temperature = 0.9, maxTokens = 900 } = {}) {
  if (!process.env.GEMINI_API_KEY) throw new Error('no GEMINI_API_KEY');
  const { GoogleGenAI } = require('@google/genai');
  const g = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
  let last;
  for (const model of ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite', 'gemini-flash-lite-latest']) {
    try {
      const res = await g.models.generateContent({ model, contents: prompt, config: { temperature, maxOutputTokens: maxTokens } });
      const out = (res.candidates?.[0]?.content?.parts || []).filter((p) => !p.thought && p.text).map((p) => p.text).join('').trim();
      if (out) return out;
    } catch (e) { last = e; }
  }
  throw last || new Error('no lite model answered');
}

// The openings that held viewers best on these channels.
const PROVEN_HOOKS = [
  '"Seventeen minutes. That is all Karim Benzema needed." (2,871 views, the best short on Football Files)',
  '"Ten days after scoring an own goal, he was murdered." (95% watched)',
  '"Real Madrid were two goals down and thirty minutes from going out."',
  '"Rome\'s most feared emperor was terrified of his own guards."'
];

/**
 * The hook contest (asked for on 9 Nov: "ur hooks are weak"): six other first
 * sentences written from the same source, and a judge picks the one that
 * would stop the most thumbs, the current one included. The winner replaces
 * the opening only if it keeps the hook rules, the title's promise and the
 * fact-check; otherwise the narration is returned as it was.
 */
async function sharpenHook(ai, text, story, brief, WORDS) {
  const sentences = text.match(SENTENCE) || [text];
  if (sentences.length < 3) return text;
  const first = sentences[0].trim();
  const rest = sentences.slice(1).join(' ').replace(/\s+/g, ' ').trim();
  const ask = (p, o) => liteText(p, o).catch(() => ai.generateText(p, { maxTokens: o.maxTokens, temperature: o.temperature }));
  try {
    const gen = parseJson(await ask(`Write the FIRST sentence of a YouTube Short. Title: "${story.title}". Subject: ${story.subject}.
The narration that follows it:
"""
${rest}
"""
SOURCE (every fact must come from here):
"""
${brief.text.slice(0, 6000)}
"""
Write 6 different first sentences, at most 12 words each, that stop a casual viewer
from scrolling in the first second and lead straight into the narration above.
Every one names ${story.subject} and lands the most shocking fact of the story, with the
name or the shock inside the first six words. Use
these shapes (they held viewers best on this channel), filled with THIS story's facts:
- the twist stated flat: "Ten days after scoring an own goal, he was murdered."
  -> "[time] after [event], [name] was [shocking outcome]."
- the number first: "Seventeen minutes. That is all Karim Benzema needed."
  -> "[number]. That is how long [shocking fact about name]."
- the low point: "Real Madrid were two goals down and thirty minutes from going out."
- the contradiction: "Rome's most feared emperor was terrified of his own guards."
  -> "[name's status] was [the opposite of what anyone would expect]."
Not career trivia (caps, clubs, awards) unless it IS the twist. No hype adjectives, no
opening on a date, no question, nothing the SOURCE does not say.
Return ONLY JSON: {"hooks": ["...", "..."]}`, { temperature: 0.9, maxTokens: 900 }));
    const cands = [first, ...(gen.hooks || []).map((h) => spokenDots(h).replace(/\s+/g, ' ').trim())
      .filter((h) => h && words(h) <= 12 && !hookProblem(h) && fold(h) !== fold(first))].slice(0, 7);
    logger.info(`hook contest: ${cands.length - 1} challenger(s) for "${first}"`);
    if (cands.length < 2) return text;
    // The judge reads each opening with the sentence after it: Enke's winner
    // (9 Nov preview) gave the death away and then read "Only days later, his
    // future ... hung in balance".
    const second = (sentences[1] || '').trim();
    const pick = parseJson(await ask(`You judge the openings of YouTube Shorts. Title: "${story.title}".
Each option is a first sentence, followed by the sentence that comes after it in the
narration (that one stays as it is). Which opening makes the most casual viewers stop
scrolling and watch? What wins: a name people know in the first words, a concrete
shocking fact or number, a question the viewer needs answered, no wasted words. It must
also read naturally into the next sentence: no contradiction, no repeating it, no
giving away what comes after in a way that makes the next sentence nonsense.
These openings held viewers best:
${PROVEN_HOOKS.join('\n')}
${cands.map((c, i) => `${i + 1}. ${c} [next: ${second}]`).join('\n')}
Return ONLY JSON: {"best": 1, "why": "..."}`, { temperature: 0, maxTokens: 300 }));
    const best = Number(pick.best) - 1;
    if (process.env.HOOK_DEBUG) logger.info(`hook contest: ${cands.map((c, i) => `${i + 1}. ${c}`).join(' | ')} -> ${pick.best}`);
    if (!(best >= 1 && best < cands.length)) { logger.info(`hook contest: kept the opening (${String(pick.why || '').slice(0, 100)})`); return text; }   // 1 = the narration's own
    const hook = /[.!?]["'”’]?$/.test(cands[best]) ? cands[best] : `${cands[best]}.`;
    const next = `${hook} ${rest}`;
    const n = words(next);
    if (n < WORDS.min || n > WORDS.max || promiseProblem(next, story.title, brief.text) || unsourcedNumbers(hook, brief.text).length) return text;
    // Checked against the narration it opens (already fact-checked against
    // the source) and the source: a hook only restates the story's own facts.
    const flagged = await unsupportedSentences(ai, hook, { ...brief, text: `${text}\n\n${brief.text}` });
    if (!flagged || flagged.size) { logger.info(`hook contest: "${hook}" failed the fact-check; kept "${first}"`); return text; }
    logger.info(`hook contest: "${first}" -> "${hook}" (${String(pick.why || '').slice(0, 100)})`);
    return next;
  } catch (e) {
    logger.info(`hook contest skipped (${String(e.message).slice(0, 80)})`);
    return text;
  }
}

async function narrate(ai, story, brief, writer = writerAI(), WORDS = DEFAULT_WORDS) {
  // A sequel is told as the next chapter: what Part 1 said is shown so it is
  // not retold, and one reconnecting line lets a viewer who missed it follow.
  const sequel = story.previously ? `
This is PART ${story.part} of a series. The previous part already told the story
below, so do NOT retell it. Open with ONE sentence that reconnects the viewer to
it, then tell what happened NEXT:
"""
${story.previously}
"""
` : '';
  // A planned series part (series.js) tells its own act and no more: the next
  // act is held back so this one can stop on its turning point.
  const series = story.series ? `
This is PART ${story.part} of ${story.series.of} of the series "${story.series.name}".
Tell ONLY this part's episode, as its own complete mini-story.${story.series.nextMoment ? `
The next part will tell this, so say NONE of it: "${story.series.nextMoment}"
End this part on its moment of highest tension, not on a wrap-up of the series.
(A line saying the next part is coming is added after your narration; do not write one.)` : ''}${story.series.note ? `
${story.series.note}` : ''}
Write scorelines and odds as digits with a dash, like 3–1 or 5000–1.
` : '';
  const base = `Write the narration for a ${WORDS.target}-word YouTube Short about ${story.subject}.
The episode: ${story.moment}
${sequel}${series}${story.writerNote ? `${story.writerNote}
` : ''}
SOURCE — the only place you may take names, dates, numbers, clubs, scores and
quotes from. If a detail is not here, it does not exist:
"""
${brief.text.slice(0, 9000)}
"""

Structure:
1. THE HOOK, the first sentence, at most 12 words. Its first six words already
   carry the shock: they are all a viewer hears before swiping. It drops the viewer into the
   moment of highest tension, or states the most shocking fact flatly. It must
   NOT summarise the story or give away how it ends. The shapes that hold a
   thumb (shapes only; every fact must come from the SOURCE):
   - the twist stated flat: "Ten days after scoring an own goal, he was murdered."
   - the low point: "Real Madrid were two goals down and thirty minutes from going out."
   - the number first: "Seventeen minutes. That is all Karim Benzema needed."
   - the contradiction: "Rome's most feared emperor was terrified of his own guards."
   Name ${story.subject} in the first or second sentence. No hype adjectives
   (breathtaking, stunning, incredible, legendary, epic, unbelievable, iconic,
   remarkable, historic), and never open on a date ("On 9 March 2022...").
2. The second sentence opens a loop: what was at stake or about to go wrong,
   left unresolved so the viewer has to stay for the answer.
3. Tell the episode in the order the SOURCE gives it, building tension sentence
   by sentence. Who scored, when and how must match the source exactly — if the
   source does not say how a goal was scored, do not describe it.
4. The payoff: what actually happened, and what it cost or meant. If the SOURCE
   says an arrest, charge, conviction or ban was later dropped, overturned,
   reduced or cleared, say so plainly: never leave a real person guilty of
   something the source says they were cleared of.
5. End on one short, punchy line that lands the story. No question to the
   viewer: the comment-bait endings ran from 8 Nov, the weeks both channels fell
   from ~1,000 a short. Never "subscribe", "like" or "let me know".

${WORDS.target <= 80 ? 'KEEP IT SHORT: the Shorts that pull millions run 15-30 seconds. ' : ''}Every sentence
must earn its place; cut background the viewer does not need.

Style: spoken, energetic storytelling, short sentences, present the facts
vividly. Past tense. No "you", no "imagine", no "subscribe", no headings, no
emojis, no stage directions. Never name the structure out loud: no "hook",
"payoff", "stakes" or "twist" (the Kane short said "the incredible payoff
arrived"). A suicide is told as "took his own life": never the method or the
place (an Enke draft named both). ${WORDS.min}-${WORDS.max} words. Return only the narration.`;

  let feedback = '';
  for (let attempt = 1; attempt <= 3; attempt++) {
    const raw = await writer.generateText(attempt === 1 ? base
      : `${base}\n\nYour previous draft broke a rule (${feedback || (attempt === 2 ? 'length or invented figures' : 'invented figures')}). Use ONLY numbers that appear in the source.`,
    { maxTokens: 1400, temperature: 0.6 });
    feedback = '';
    // Non-breaking and figure hyphens (U+2010-2012) come back from the model in
    // "Paris Saint‑Germain" and do not survive every font or the TTS.
    const text = spokenDots(raw).replace(/^#+.*$/gm, '').replace(/\*\*/g, '').replace(/[‐-‒]/g, '-').replace(/\s+/g, ' ').trim();
    // The model keeps reaching for a match minute or a cap count the article
    // never states. Rather than lose the story, cut exactly the sentences that
    // carry an unsourced figure; the rest is verified prose.
    const bad = unsourcedNumbers(text, brief.text);
    const kept = bad.length
      ? (text.match(SENTENCE) || [text]).filter((s) => unsourcedNumbers(s, brief.text).length === 0).join(' ').replace(/\s+/g, ' ').trim()
      : text;
    if (bad.length) logger.info(`dropped sentences with unsourced figures (${bad.join(', ')})`);
    // A weak opener goes back before the fact-check spends a call on it; the
    // last attempt ships whatever it has rather than losing the story.
    const weak = hookProblem(kept) || promiseProblem(kept, story.title, brief.text);
    if (weak && attempt < 3) {
      logger.info(`draft ${attempt}: weak hook (${weak}): "${(kept.match(/^[^.!?]+[.!?]/) || [kept])[0].slice(0, 90)}"`);
      feedback = `the hook: ${weak}`;
      continue;
    }
    if (words(kept) < WORDS.min) {
      logger.warn(`draft ${attempt}: only ${words(kept)} words after the figure check`);
      continue;
    }

    const flagged = await unsupportedSentences(ai, kept, brief);
    if (!flagged) {
      logger.warn(`draft ${attempt}: fact-check unavailable; not shipping unverified narration`);
      continue;
    }
    const sentences = kept.match(SENTENCE) || [kept];
    const checked = sentences.filter((_, i) => !flagged.has(i)).join(' ').replace(/\s+/g, ' ').trim();
    if (flagged.size) logger.info(`fact-check cut ${flagged.size} sentence(s): ${[...flagged].map((i) => `"${sentences[i].trim().slice(0, 60)}"`).join(' | ')}`);
    // A bare cut can strand the next sentence: an Alexander draft lost "Darius
    // offered half his empire" and kept "Alexander refused." So the writer gets
    // one chance to retell it without the flagged claims; the retelling only
    // ships if it comes back from the checker clean.
    if (flagged.size) {
      const fixed = spokenDots(await writer.generateText(`${base}\n\nHere is a draft:\n"""\n${kept}\n"""\n`
        + `A fact-checker could not find these claims in the SOURCE; leave them out:\n`
        + `${[...flagged].map((i) => `- ${sentences[i].trim()}`).join('\n')}\n`
        + 'Rewrite the whole narration so it still flows without them.', { maxTokens: 1400, temperature: 0.4 }).catch(() => ''))
        .replace(/^#+.*$/gm, '').replace(/\*\*/g, '').replace(/[‐-‒]/g, '-').replace(/\s+/g, ' ').trim();
      const n = words(fixed);
      // The rewrite must still open right: de la Fuente Part 3's rewrite (9 Nov
      // preview) dropped Germany from the opening the title promises.
      const opens = attempt < 3 ? (hookProblem(fixed) || promiseProblem(fixed, story.title, brief.text)) : null;
      if (opens) logger.info(`rewrite: ${opens}`);
      if (fixed && !opens && !unsourcedNumbers(fixed, brief.text).length && n >= WORDS.min && n <= WORDS.max) {
        const again = await unsupportedSentences(ai, fixed, brief);
        if (again && again.size === 0) { logger.info('rewrite passed the fact-check clean'); return sharpenHook(ai, fixed, story, brief, WORDS); }
        logger.info(`rewrite still had ${again ? again.size : '?'} unsupported sentence(s); using the cut draft`);
      }
    }
    // Cutting more than a quarter of the story leaves holes in the telling.
    // Losing the first sentence loses the hook — a Messi story opened on "The
    // Argentine star..." without ever naming him. The title is already checked
    // against the article and is written to stop a thumb, so it opens instead.
    const opener = String(story.title || '').replace(/[^\p{L}\p{N}\s'’,-]/gu, '').replace(/\s+/g, ' ').trim();
    const final = flagged.has(0) && opener ? `${opener}. ${checked}` : checked;
    const n = words(final);
    if (flagged.size <= Math.ceil(sentences.length / 4) && n >= WORDS.min && n <= WORDS.max) {
      // A cut can take the sentence that kept the title's promise; the last
      // attempt ships what it has rather than losing the story.
      const late = attempt < 3 ? (hookProblem(final) || promiseProblem(final, story.title, brief.text)) : null;
      if (!late) return sharpenHook(ai, final, story, brief, WORDS);
      logger.info(`draft ${attempt}: after the fact-check, ${late}`);
      feedback = `the opening: ${late}`;
      continue;
    }
    logger.warn(`draft ${attempt}: ${n} usable words, unsourced figures: ${bad.join(', ') || 'none'}`);
  }
  return null;
}

/**
 * Narrate `text` in the lane's voice and cut it over `photos` (downloaded
 * Commons files) into <dataRoot>/shorts/video/<id>_short.mp4. Shared by the
 * story shorts and the Sunday roundup, so a change of look happens in one place.
 * Returns { video, seconds }, or { skip } when the narration runs out of bounds.
 */
/**
 * Up to two Commons videos of the story itself (utils/archive-footage.js): a
 * person found by full name, a club by its name, an event by its first word,
 * within a year of the episode. Never fails a story: no footage, no clips.
 */
async function footageFor(subject, moment, year, logger) {
  try {
    const name = String(subject).replace(/\([^)]*\)/g, '').trim();
    const kind = subjectKind(name);
    const keys = kind === 'person'
      ? titleKeys(name, 'person').filter((w) => !/^(junior|jr|filho|neto|sr)$/.test(w))
      : titleKeys(name, kind).slice(0, kind === 'event' ? 1 : 2);
    return await findFootage({ queries: [`"${name}"`, ...(year ? [`${name} ${year}`] : [])], keys, year, max: 2, logger });
  } catch (e) {
    logger.warn(`archive: ${String(e.message).slice(0, 100)}`);
    return [];
  }
}

/** Credit lines for the archive clips a render actually used. */
function footageCredits(shots = []) {
  const used = [...new Map((shots || []).filter((s) => s.archive).map((s) => [s.archive.title, s.archive])).values()];
  return used.length ? `\nVideo (Wikimedia Commons):\n${used.map((v) => `• ${v.title} — ${String(v.artist || 'unknown').slice(0, 80)}, ${v.license}`).join('\n')}` : '';
}

/**
 * The narration with its pauses cut to a beat (utils/tighten-narration.js,
 * from the cut-video skill). Untouched when Edge gave no word timings, when it
 * would drop under the 20s gate, or with TIGHTEN_PAUSES=off.
 */
async function paced(narration, factory, logger) {
  if (!narration.timed || process.env.TIGHTEN_PAUSES === 'off') return narration;
  try {
    const t = await tightenNarration(narration.audioPath, narration.words);
    if (!t) return narration;
    const seconds = await factory.probeDuration(t.audioPath);
    if (seconds < 21) {
      logger.info(`pace: pauses kept (tightened it would run ${seconds.toFixed(1)}s, under 21s)`);
      return narration;
    }
    logger.info(`pace: cut ${t.cut.toFixed(1)}s of pauses in ${t.gaps} place(s), now ${seconds.toFixed(1)}s`);
    return { ...narration, audioPath: t.audioPath, words: t.words };
  } catch (e) {
    logger.warn(`pace: pauses kept (${String(e.message).slice(0, 120)})`);
    return narration;
  }
}

async function renderStills(lane, id, text, photos, { style = 'v1', title = '', tag = null, label = null, next = null, chapters = [], clipTeams = [], stockClips = true, faceRequired = [], archive = [], opener = [] } = {}) {
  const base = (...p) => path.join(ROOT, lane.dataRoot, ...p);
  const factory = new ShortsFactory({});
  const dirs = Object.fromEntries(['audio', 'captions', 'copy', 'video', 'work'].map((k) => [k, base('shorts', k)]));
  for (const d of Object.values(dirs)) await fsp.mkdir(d, { recursive: true });

  const spoken = path.join(dirs.audio, `${id}_short.mp3`);
  const narration = await paced(await factory.narrateWithTiming(text, lane.voice, spoken), factory, logger);
  const audio = narration.audioPath;
  const seconds = await factory.probeDuration(audio);
  if (seconds > 178) return { skip: `${seconds.toFixed(0)}s is over the 3-minute Shorts limit` };
  if (seconds < 20.5) return { skip: `${seconds.toFixed(0)}s is under the 20s quality gate` };
  const video = path.join(dirs.video, `${id}_short.mp4`);

  // The second look (utils/short-style-v2.js). Anything going wrong in it —
  // Python missing on a runner, a model download that failed — falls back to
  // the v1 render below on the same narration, so a post is never lost to it.
  if (style === 'v2') {
    const workDir = path.join(dirs.work, id);
    try {
      const v2 = await renderStoryV2({
        words: narration.words, audioPath: audio, photos: photos.map((p) => p.path), title, tag, label, next, chapters,
        look: lane.look || 'football', theme: lane.theme || lane.look || 'football',
        clipThemes: lane.categoryId === '17' ? clipTeams.map(teamTheme).filter(Boolean).slice(0, 1) : [], stockClips, faceRequired, archive, opener,
        accent: lane.captionHighlight, outputPath: video, workDir, logger
      });
      // A CC BY track has to be credited in the description (utils/music.js).
      // The shots and timed words are for the AI reviewer (utils/video-review.js).
      return { video, seconds, style: 'v2', music: v2.music || null, shots: v2.shots, words: narration.words };
    } catch (error) {
      // Not enough real photos of the person: the story is skipped, never
      // rendered in the v1 look with the bins and plaques v2 refused.
      if (/too few photos with a face/.test(error.message)) return { skip: error.message };
      logger.warn(`${id}: v2 render failed (${String(error.message).slice(0, 160)}); rendering the v1 look`);
    } finally {
      await fsp.rm(workDir, { recursive: true, force: true });
    }
  }

  const captions = path.join(dirs.captions, `${id}_short.ass`);
  // Captions never wrap (WrapStyle 2), so three long words ran off the frame
  // ("CONSULTED HIS ASSISTANT"); two words at 84px stays inside 1080px.
  await fsp.writeFile(captions, factory.buildCaptions(narration.words,
    { wordsPerChunk: 2, fontSize: 84, ...(lane.captionHighlight ? { highlightColor: lane.captionHighlight } : {}) }));

  const count = Math.max(photos.length, Math.ceil(seconds / SECONDS_PER_IMAGE));
  const per = seconds / count;
  const clips = [];
  for (let i = 0; i < count; i++) {
    const clip = path.join(dirs.work, `${id}_${i}.mp4`);
    await factory.stillToClip(photos[i % photos.length].path, per, clip);
    clips.push(clip);
  }
  await factory.renderShort({ storyClips: clips, motionClip: null, layout: 'full', audioPath: audio, captionPath: captions, outputPath: video });
  await Promise.all(clips.map((c) => fsp.unlink(c).catch(() => {})));
  return { video, seconds, style: 'v1' };
}

// ---------------------------------------------------------------- photo checks

/**
 * The team a person is with in this episode, as { team } (null when the
 * episode is about no team: private life, a court case, an award). Rooney
 * sacked by Birmingham is shown at Birmingham, not in a DC United shirt.
 * Null when no model answered: the caller skips the story.
 */
async function teamOf(ai, subject, story, brief) {
  const prompt = `Wikipedia article "${brief.title}":
"""
${brief.text.slice(0, 7000)}
"""

The episode: ${story.moment}

Which ONE team is ${subject} with in this episode, as player, manager or staff: the club or
national team whose shirt belongs on screen while it is told? Use the team at THAT time. null when
the episode is not about a team (family, health, a crime, tax, an award, childhood) or no team fits.
Return ONLY JSON: {"team": "Real Madrid"} or {"team": "Portugal national team"} or {"team": null}`;
  for (let i = 0; i < 2; i++) {
    try {
      const t = parseJson(await ai.generateText(prompt, { maxTokens: 500, temperature: 0 })).team;
      return { team: t && !/^(null|none|n\/a)$/i.test(String(t).trim()) ? String(t).trim() : null };
    } catch { /* asked once more */ }
  }
  return null;
}

// Faces are compared where real photographs of the person exist.
const hasFaces = (lane, year) => lane.categoryId === '17' || Boolean(year && year >= 1930);

/**
 * Which downloaded photos may be used. groups: [{ name, kind, team, shows,
 * ref: path of the person's main picture, photos: [saved] }]. A person's photo
 * must match their face, then the vision model must pass every one. Returns
 * the Set of paths that passed; throws CheckDown when a check could not run.
 */
async function passedPhotos({ lane, story, year, groups }) {
  const football = lane.categoryId === '17';
  const out = new Set();
  const items = new Map();
  for (const g of groups) {
    let photos = g.photos;
    if (g.kind === 'person' && hasFaces(lane, year) && photos.length) {
      const v = verifyPerson({ refs: g.ref ? [g.ref] : [], photos: photos.map((p) => p.path) });
      // Football shows the person. Elsewhere a photo with nobody in it (the
      // car, the house) may belong to them; a face that is not theirs may not.
      photos = photos.filter((p) => v.same.has(p.path) || (!football && (!v.ok || !v.result[p.path]?.faces)));
      const cut = g.photos.filter((p) => !photos.includes(p));
      // Alone in the picture first; with eight of those, none with a stranger or
      // an opponent as large as they are (a fan's selfie, 23 Dec 2026 preview).
      const alone = photos.filter((p) => (v.result[p.path]?.beside || 0) <= 0.6);
      photos = alone.length >= 8 ? alone : [...alone, ...photos.filter((p) => !alone.includes(p))];
      logger.info(`face check: ${g.name}: ${photos.length}/${g.photos.length} confirmed (${v.how})${cut.length ? `; out: ${cut.slice(0, 4).map((p) => p.title.slice(0, 50)).join(' | ')}` : ''}`);
    }
    for (const p of photos.slice(0, 18)) if (!items.has(p.path)) items.set(p.path, { ...p, shows: g.shows || g.name, team: g.team || null });
  }
  if (!items.size) return out;
  const bad = await vetPhotos({ items: [...items.values()], story: `${story.title || ''}. ${story.moment}`, year, football, logger });
  for (const p of items.keys()) if (!bad.has(p)) out.add(p);
  return out;
}

// A name is never written small: "a secretary" is nobody a viewer could look for.
const isNamed = (text, word) => {
  const as = String(text).split(/\s+/).map((w) => w.replace(/^[^\p{L}\p{N}]+/u, '')).filter((w) => bare(w) === word);
  return as.length > 0 && as.every((w) => /^\p{Lu}/u.test(w));
};
const tokens = (text) => new Set(String(text).split(/\s+/).map(bare).filter(Boolean));

/**
 * The narration without the names no photo exists for: "Gareth Bale" over
 * somebody else's face is what viewers called fake. They become who they are
 * ("a teammate"), and the result is fact-checked again. Null when it cannot be done.
 */
const saysSubject = (text, subject) => { const said = tokens(text); return titleKeys(subject, 'person').map(bare).some((w) => w.length >= 3 && said.has(w)); };
async function withoutNames(ai, writer, text, people, story, brief, WORDS, subject = '') {
  const names = people.map((p) => p.article.replace(/\([^)]*\)/g, '').trim());
  const prompt = `Narration of a YouTube Short:
"""
${text}
"""
There is no picture of: ${names.join(', ')}. Rewrite the narration so none of them is named, not
even by surname or nickname: say who they are to the story instead ("a teammate", "the club's
president", "his killer"). Change nothing else: same facts, same order, same first sentence unless
it names one of them, about the same length.${subject ? ` Keep naming ${subject} by name, exactly where the narration does.` : ''} Add no fact. Return only the narration.`;
  for (let i = 0; i < 2; i++) {
    const next = spokenDots(await writer.generateText(prompt, { maxTokens: 1400, temperature: 0.3 }).catch(() => ''))
      .replace(/^#+.*$/gm, '').replace(/\*\*/g, '').replace(/[‐-‒]/g, '-').replace(/\s+/g, ' ').trim();
    const said = tokens(next);
    const n = words(next);
    if (!next || people.some((p) => p.says.some((w) => said.has(w)))) continue;
    // "a French football star" for Mbappe (23 Dec 2026 preview): the subject keeps the name
    if (subject && !saysSubject(next, subject)) continue;
    if (promiseProblem(next, story.title, brief.text) && !promiseProblem(text, story.title, brief.text)) continue;
    if (n < WORDS.min * 0.85 || n > WORDS.max * 1.1 || unsourcedNumbers(next, brief.text).length || hookProblem(next)) continue;
    const flagged = await unsupportedSentences(ai, next, { ...brief, text: `${text}\n\n${brief.text}` });
    if (flagged && !flagged.size) return next;
  }
  return null;
}

/**
 * Render, then look at every shot of the finished video; take out what does
 * not fit and render again, until a look finds nothing wrong. What posts is
 * always a cut that was itself checked: until 23 Dec 2026 a "last cut" went out
 * unseen, and so did everything when no model answered. people: [{ name, says,
 * photos: Set }], who must be on screen when named.
 * Returns { rendered, photos } or { skip }; throws CheckDown when nobody can check.
 */
const MAX_LOOKS = 4;
async function renderChecked({ lane, id, text, photos, opts, minPhotos, title, subject, people = [], about = new Map(), old = false }) {
  const nameOf = new Map(photos.map((p) => [p.path, p.title.replace(/^File:/, '')]));
  let keep = photos;
  let o = { ...opts, chapters: opts.chapters || [], faceRequired: opts.faceRequired || [] };
  let cast = people;
  let video = null;
  // A short that is turned down is deleted, never left in the video folder:
  // the uploader takes whatever is there, and from 12 to 15 Nov it posted five
  // rejected renders under their file names while the approved ones were lost.
  const refuse = async (why) => { if (video) await fsp.rm(video, { force: true }).catch(() => {}); return { skip: why }; };
  for (let look = 1; look <= MAX_LOOKS; look++) {
    const rendered = await renderStills(lane, id, text, keep, o);
    if (rendered.skip) return refuse(rendered.skip);
    video = rendered.video;
    if (!rendered.shots) return refuse('rendered in the old look, which cannot be checked');
    const review = await reviewShort({ video, shots: rendered.shots, words: rendered.words, title, subject, lane: lane.name, nameOf, about, old, logger })
      .catch((e) => { logger.warn(`review: ${String(e.message).slice(0, 120)}`); return null; });
    if (!review) { await refuse(''); throw new CheckDown('no photo checker answered, so nothing is posted'); }
    const front = new Set(o.opener || []);
    if (front.size && !front.has(rendered.shots[0]?.image)) return refuse(`the opening shot is not ${subject}`);
    const missed = nameMismatches(rendered.shots, rendered.words, cast);
    for (const m of missed) logger.info(`review: "${m.name}" is said at ${m.at.toFixed(1)}s and is not on screen`);
    if (!review.bad.length && !missed.length) {
      logger.info(`review: every shot fits (look ${look})`);
      return { rendered, photos: keep };
    }
    if (missed.some((m) => !m.clip)) return refuse(`${missed.find((m) => !m.clip).name} is named but not on screen`);
    const drop = new Set(review.bad.filter((b) => !b.clip).map((b) => b.image));
    keep = keep.filter((p) => !drop.has(p.path));
    if (keep.length < minPhotos) return refuse(`only ${keep.length} photo(s) left after the check`);
    cast = cast.map((p) => ({ ...p, photos: new Set([...p.photos].filter((x) => !drop.has(x))) }));
    const bare1 = cast.find((p) => !p.photos.size);
    if (bare1) return refuse(`no photo of ${bare1.name} passed the check`);
    o = {
      ...o,
      chapters: o.chapters.map((c) => ({ ...c, photos: c.photos.filter((p) => !drop.has(p)) })).filter((c) => c.photos.length),
      faceRequired: o.faceRequired.filter((p) => !drop.has(p)),
      opener: (o.opener || []).filter((p) => !drop.has(p)),
      // a rejected stock clip takes the stock clips out; a rejected archive clip, that footage
      stockClips: o.stockClips !== false && !missed.length && !review.bad.some((b) => b.clip && !b.archive),
      archive: missed.length ? [] : (o.archive || []).filter((v) => !review.bad.some((b) => b.archive && b.image === `archive:${v.title}`))
    };
  }
  return refuse(`still wrong after ${MAX_LOOKS} looks`);
}

/**
 * Which look a lane's next story gets. `lane.v2`: 'on', 'off' (default), or
 * 'ab' — the two looks alternate by count, so after two weeks they have the
 * same number of posts and their views and average-watched can be compared
 * straight from stories.json's `style` field.
 */
function chooseStyle(lane, done) {
  if (lane.v2 === 'on') return 'v2';
  if (lane.v2 !== 'ab') return 'v1';
  const n = (s) => done.filter((d) => d.style === s).length;
  return n('v2') <= n('v1') ? 'v2' : 'v1';
}

const wikiTitle = (s) => {
  const t = String(s || '');
  try { return decodeURIComponent(t).replace(/_/g, ' ').trim(); } catch { return t.replace(/_/g, ' ').trim(); }
};

// Subjects any lane picked in this process. Every lane sees the same trending
// list, and on 2026-10-22 AFTER CACHE and Viral Vault Clip both chose
// Elizabeth Holmes; one channel per subject per day.
const takenThisRun = new Set();

/**
 * `sequelOf` is a stories.json entry (with its videoId) to continue: the next
 * part of that story replaces a fresh pick. See scripts/autopilot/sequels.js.
 */
async function makeStoryShort(laneName, { dryRun = false, sequelOf = null, story: pinned = null, seriesDue = null, rerender = false, variant = null } = {}) {
  const home = LANES.find((l) => l.name.toLowerCase() === String(laneName).toLowerCase());
  if (!home) throw new Error(`no lane "${laneName}"`);
  if (seriesDue) return makeSeriesPart(home, seriesDue, { dryRun, rerender });
  // A format test (lanes.js `test`) is the same channel with the test's own
  // story rules: what to pick, how long, how to title it, how many photos.
  if (variant && home.test?.name !== variant) throw new Error(`${home.name} has no "${variant}" test`);
  const lane = variant ? { ...home, story: home.test.story, minPhotos: home.test.minPhotos ?? home.minPhotos } : home;
  if (variant) logger.info(`${home.name}: a "${variant}" test story`);
  const base = (...p) => path.join(ROOT, lane.dataRoot, ...p);

  const ai = new AITextService({});
  const writer = writerAI();
  const research = new ResearchService();
  const archival = new ArchivalImageService();
  const storiesPath = base('stories.json');
  const done = readJson(storiesPath, []);
  const ledger = readJson(base('shorts', 'uploads.json'), {});
  const failedPath = base('story-failures.json');
  const failed = failures.fresh(readJson(failedPath, {}));
  // Uploads from before the stories list (Muamba was posted twice in October
  // that way, and a third time on 10 Nov): their titles count as told too.
  const listed = new Set(done.map((d) => d.id));
  const oldTold = Object.entries(ledger)
    .filter(([id, v]) => v.videoId && !id.includes('~') && !listed.has(id) && !id.startsWith('reddit-') && v.title)
    // its "subject" is the first two capitalised words (the name), not "collapses ... pitch"
    .map(([id, v]) => {
      const t = String(v.title).replace(/\s*#Shorts$/i, '');
      return { id, title: t, subject: (t.match(/\p{Lu}[\p{L}'’-]+/gu) || []).slice(0, 2).join(' '), moment: '', at: v.publishedAt || v.uploadedAt || '' };
    });
  // Everything ever posted, not the last 120: from 21 to 23 Nov the proposer
  // offered 221 stories the channels had already told, mostly older ones that
  // had fallen off a 120-line list.
  const avoid = [...new Set([...done.map((d) => `${d.subject}: ${d.moment}`),
    ...Object.entries(ledger).filter(([id]) => !id.startsWith('reddit-')).map(([, v]) => String(v.title || '').replace(/\s*#Shorts$/i, ''))]
    .map((t) => String(t).replace(/\s+/g, ' ').trim().slice(0, 90)).filter(Boolean))].slice(-400);
  // Same subject at most once a fortnight, so the feed is not one player.
  const recent = new Set(done.filter((d) => Date.now() - Date.parse(d.at) < 14 * 86400000).map((d) => fold(d.subject)));
  const hot = sequelOf || pinned ? [] : await trending();
  // What this channel's own viewers watched and skipped: the pickers lean on it.
  const results = sequelOf || pinned ? null : await ownResults(lane, ledger);
  if (results) logger.info(`own results: worked ${results.worked.map((x) => `"${x.title.slice(0, 40)}" ${x.views}`).join(', ')} | flopped ${results.flopped.map((x) => `"${x.title.slice(0, 40)}" ${x.views}`).join(', ')}`);
  // Famous subjects not told yet, most-read first (scripts/autopilot/story-bank.js):
  // from memory the AI kept proposing the same dozen stories (10 Nov).
  // A test picks by its own scope: the bank's sentences are the dark lines of
  // the ordinary format. A test with its own bank (the megastar names) reads
  // real lines from those articles instead, minus anyone told this fortnight.
  const ownBank = lane.story?.bank;
  const linesOnly = ownBank && !ownBank.propose;
  const untold = async () => (sequelOf || pinned ? [] : (await storyBank(lane, [...done, ...oldTold], { n: 45, logger }).catch(() => [])).filter((b) => !failures.tired(failed, b.article)));
  const bank = sequelOf || pinned ? []
    : ownBank ? ownBank.articles.filter((a) => !failures.tired(failed, a) && !recent.has(fold(a.replace(/\([^)]*\)/g, '').trim()))).map((article) => ({ article }))
      : variant ? [] : await untold();
  if (ownBank?.propose) for (const b of await untold()) if (!bank.some((x) => x.article === b.article)) bank.push(b);
  if (bank.length) logger.info(`story bank: ${bank.slice(0, 8).map((b) => b.article).join(' | ')} …`);
  if (hot.length) logger.info(`trending: ${hot.slice(0, 12).join(' | ')} …`);
  const news = sequelOf || pinned || !lane.news ? [] : (await footballNews()).slice(0, 30);
  if (news.length) logger.info(`news: ${news.length} headlines, e.g. ${news.slice(0, 3).map((n) => n.title).join(' | ')}`);

  // Posted is posted. A story asked for by name skips the fortnight rule, so
  // asking twice for the same news in other words would post it twice; the
  // same article within a week is refused instead.
  if (pinned) {
    const again = done.find((d) => fold(d.article) === fold(pinned.article) && Date.now() - Date.parse(d.at) < 7 * 86400000);
    if (again) throw new Error(`already posted from "${pinned.article}" on ${again.at.slice(0, 10)}: "${again.title}"`);
  }

  // A sequel continues one story, so its article is fixed and read once, and
  // Part 1's own narration tells the planner and the writer what not to repeat.
  let sequel = null;
  if (sequelOf) {
    const full = await research.buildBriefFromArticle(sequelOf.article, { maxChars: 150000 }).catch(() => null);
    if (!full || full.text.length < 3000) throw new Error(`no usable article text for ${sequelOf.article}`);
    const copy = await fsp.readFile(base('shorts', 'copy', `${sequelOf.id}_short.txt`), 'utf8').catch(() => '');
    const previously = copy.split(/\n\nSource:/)[0].replace(/^◀.*\n+/, '').trim() || sequelOf.moment;
    sequel = { full, previously, part: (sequelOf.part || 1) + 1, root: sequelOf.root || sequelOf.id };
    logger.info(`sequel: Part ${sequel.part} of ${sequelOf.id}`);
  }

  for (let round = 1; round <= (sequel || pinned ? 1 : 3); round++) {
    let stories;
    try {
      // Round 2 drops the trending list, in case it pulled round 1 off-scope.
      // A pinned story (asked for by name) skips the proposal step entirely,
      // and still goes through the same article check, fact-check and render.
      stories = pinned ? [pinned] : sequel
        ? (await proposeSequel(ai, lane, sequelOf, sequel.previously, focusBrief(sequel.full, sequelOf, 11500)))
          .map((s) => ({ ...s, article: sequelOf.article, subject: sequelOf.subject }))
        : [
          // The bank's famous names, each on a sentence of its own article.
          // Given the names alone (11-16 Nov), the proposer invented an
          // episode for nearly every one; all were rejected and runs ended
          // with no story. propose() no longer sees the bank.
          ...(round <= 2 || linesOnly ? await bankStories(ai, research, lane, bank, { seed: `${new Date().toISOString().slice(0, 13)}-${round}`, ...(ownBank || {}), results })
            .catch((e) => { logger.info(`bank stories failed: ${String(e.message).slice(0, 80)}`); return []; }) : []),
          // A test with its own bank takes real lines only: from names alone the
          // proposer invented the megastars' lives (20 Nov preview).
          ...(linesOnly ? [] : await propose(ai, lane, avoid, round === 1 ? hot : [], round === 1 ? news : [], [], results))
        ];
    } catch (error) {
      logger.warn(`proposal round ${round} failed: ${error.message}`);
      continue;
    }
    for (const raw of stories) {
      const trouble = archival.trouble;
      // The proposer sometimes writes an article's URL form ("Kylian_Mbapp%C3%A9",
      // "Zlatan_Ibrahimovi%C4%87" in the 20 Nov preview), which no lookup finds.
      const story = { ...raw, article: wikiTitle(raw.article), subject: wikiTitle(raw.subject) };
      const subject = String(story.subject || '').replace(/\([^)]*\)/g, '').trim();
      if (!story.article || !subject) continue;
      // The fortnight-per-subject rule is for fresh picks; a sequel is the same subject by design.
      // What this channel never makes (lanes.js `avoid`): religious figures on Ancient Untold.
      if (lane.story?.avoid?.test(fold(`${story.article} | ${subject} | ${story.title} | ${story.moment}`))) {
        logger.info(`skip ${subject}: outside what this channel makes`);
        continue;
      }
      if (!pinned && SEXUAL_CASE.test(`${story.title} ${story.moment}`)) { logger.info(`skip ${subject}: a sexual-offence case`); continue; }
      // The megastar test is only those names.
      if (lane.story?.only && !lane.story.only.test(fold(`${subject} | ${story.article}`))) { logger.info(`skip ${subject}: not one of this test's names`); continue; }
      if (!sequel && !pinned && lane.categoryId === '17' && isTrivia(story)) { logger.info(`skip ${subject}: a gesture, not a story ("${story.title}")`); continue; }
      if (!sequel && !pinned && (recent.has(fold(subject)) || takenThisRun.has(fold(subject)))) continue;
      // A story that keeps failing is left alone for a month: Jesús de Miguel's
      // was written and rendered in 13 of 24 runs (20-23 Dec) and never posted.
      if (!sequel && !pinned && failures.blocked(failed, story)) { logger.info(`skip ${subject}: failed before (${failures.why(failed, story)})`); continue; }
      // Why it is given up, counted unless Commons itself was down.
      const giveUp = async (why) => {
        logger.info(`skip ${subject}: ${why}`);
        if (sequel || pinned || dryRun || archival.trouble !== trouble) return;
        failures.note(failed, story, why);
        await fsp.writeFile(failedPath, JSON.stringify(failed, null, 2));
      };
      if (done.some((d) => fold(d.moment) === fold(story.moment))) continue;
      // The same episode under another name or wording is a repeat for good, not
      // for 14 days: Munich 1958 went out on 9 Oct, 31 Oct and 7 Nov (as
      // "Manchester United", then "...Busby Babes"), Baggio's miss three times.
      if (!sequel && !pinned) {
        const told = [...done, ...oldTold].find((d) => (!d.part || d.part === 1) && sameEpisode(d, story));
        if (told) { logger.info(`skip ${subject}: already told as "${told.title}" (${String(told.at).slice(0, 10)})`); continue; }
      }

      let brief;
      if (sequel) {
        // Keyed on both episodes, so the line reconnecting to Part 1 is in the
        // source the fact-checker reads instead of being cut as unsupported.
        brief = focusBrief(sequel.full, { moment: `${sequelOf.moment} ${story.moment}`, title: story.title });
      } else {
        const full = await research.buildBriefFromArticle(story.article, { maxChars: 150000 }).catch(() => null);
        if (!full || full.text.length < 3000) { logger.info(`skip ${story.article}: thin or missing article`); continue; }
        // Football Files is football: Kobe Bryant's helicopter crash came up in
        // the 9 Nov preview, a dark story about a basketball player.
        if (lane.categoryId === '17' && !pinned && !footballArticle(full.text)) { logger.info(`skip ${story.article}: not a football article`); continue; }
        brief = focusBrief(full, story);
      }
      if (!(await supported(ai, story, brief))) { logger.info(`skip "${story.moment}": not in the article`); continue; }

      // Photos of the episode itself first (the match, the night, that year),
      // then the subject's own pictures (main image, article, Commons
      // category) — but none taken after the episode: a 2026 photo in a 2017
      // story shows the wrong team, the wrong kit, the wrong face.
      const year = eventYear(story.moment);
      const football = lane.categoryId === '17';
      const kind = subjectKind(subject);
      // Football: 4 photos over 40 seconds is the same few faces on repeat
      // (Muamba preview, 9 Nov), what viewers swiped on de la Fuente's Part 1.
      const minPhotos = lane.minPhotos || (football ? 5 : 3);
      let team = null;
      if (football && kind === 'person') {
        const t = await teamOf(ai, subject, story, brief);
        if (!t) { logger.info(`skip ${subject}: no answer on which team the story is about`); continue; }
        team = t.team;
        logger.info(`${subject}: ${team ? `shown with ${team}` : 'no team in this story'}`);
      }
      const event = year ? await archival.eventPhotos(eventQueries(story.moment, subject, year), { year, must: eventKeys(story.moment, subject), limit: 6 }).catch(() => []) : [];
      const pool = await subjectPhotos(archival, brief.title || story.article, subject, year, { football, team, need: football ? 16 : minPhotos });
      const found = [...new Map([...pool, ...event].map((x) => [x.title, x])).values()].slice(0, 45);
      if (event.length) logger.info(`${subject}: ${event.length} photo(s) of the episode itself`);
      if (found.length < minPhotos) { await giveUp(`only ${found.length} usable photo(s)`); continue; }

      // The photos are looked at before a word is written: the script writer
      // has ~20 free requests a day, and most stories fall on their photos.
      const idFor = () => {
        let x = sequel
          ? `story-${slug(subject, 20)}-p${sequel.part}-${slug(story.moment, 12)}`
          : `story-${slug(subject, 20)}-${slug(story.moment, 16)}`;
        while (ledger[x]) x += 'x';
        return x;
      };
      const id = idFor();
      const imgDir = base('reference', id);
      const dropDir = () => fsp.rm(imgDir, { recursive: true, force: true }).catch(() => {});
      let saved = [];
      if (!dryRun) {
        const got = await archival.downloadArchivalImages([...new Map([...found, ...(pool.ref ? [pool.ref] : [])].map((x) => [x.title, x])).values()], imgDir);
        const path1 = new Map(got.map((p) => [p.title, p.path]));
        const inPool = new Set(pool.map((x) => x.title));
        const wanted = got.filter((p) => found.some((x) => x.title === p.title));
        const passed = await passedPhotos({ lane, story, year, groups: [
          { name: subject, kind, team, ref: pool.ref && path1.get(pool.ref.title), photos: wanted.filter((p) => inPool.has(p.title)) },
          { name: subject, kind: 'event', shows: `the episode itself (${story.moment})`, photos: wanted.filter((p) => !inPool.has(p.title)) }
        ] }).catch(async (e) => { await dropDir(); throw e; });
        saved = distinctPhotos(wanted.filter((p) => passed.has(p.path)), logger).slice(0, 12);
        if (saved.length < minPhotos) { await dropDir(); await giveUp(`only ${saved.length} different photo(s) passed the check`); continue; }
      }

      // Before the script: its opening has to keep what the title promises.
      if (!sequel && !pinned) {
        const fitted = await fitTitle(ai, story, subject, brief);
        if (!fitted) { await dropDir(); logger.info(`skip ${subject}: no title of ${TITLE.min}-${TITLE.max} characters ("${story.title}")`); continue; }
        if (fitted !== story.title) logger.info(`title: "${story.title}" -> "${fitted}"`);
        story.title = fitted;
      }
      let text = await narrate(ai, { ...story, subject, writerNote: lane.story?.writerNote, ...(sequel ? { previously: sequel.previously, part: sequel.part } : {}) },
        brief, writer, lane.story?.words || DEFAULT_WORDS);
      if (!text) { await dropDir(); await giveUp('no clean narration'); continue; }
      if (!pinned && SEXUAL_CASE.test(text)) { await dropDir(); await giveUp('the script tells a sexual-offence case'); continue; }

      // The model still stacks emojis ("😳💀") despite the rule; keep the first.
      let seen = false;
      let title = String(story.title)
        .replace(/\p{Extended_Pictographic}️?/gu, (e) => (seen ? '' : ((seen = true), e)))
        .replace(/[‐-‒]/g, '-')   // non-breaking hyphens, as in the narration
        .replace(/\s+/g, ' ').trim().slice(0, sequel ? 70 : 80);
      // The title is a claim too: "Kevlar Vests Were First Made for WWII Soldiers"
      // went out on 8 Nov (Kevlar dates from 1965; the WWII vests were doron
      // plate). A title the article does not back is not posted.
      const titleCheck = await unsupportedSentences(ai, `${title.replace(/\p{Extended_Pictographic}️?/gu, '').trim().replace(/[.!?]*$/, '.')}`, brief).catch(() => null);
      if (!titleCheck || titleCheck.size) { await dropDir(); logger.info(`skip ${subject}: title not backed by the article: "${title}"`); continue; }
      if (sequel) title = `${title.replace(/[.!?]+$/, '')} (Part ${sequel.part})`;
      takenThisRun.add(fold(subject));
      logger.success(`${id}: "${title}" — ${words(text)} words`);
      if (dryRun) return { id, title, text, subject, article: brief.title, photos: found.length, ...(sequel ? { part: sequel.part } : {}), ...(variant ? { variant } : {}) };

      // ---- render
      // Who and what the narration names, each with its own photos on its words.
      const plan = await photoPlan(ai, text, story, subject);
      if (!plan) { await dropDir(); logger.info(`skip ${subject}: no list of who the narration names`); continue; }
      let beats = await beatPhotos(archival, plan, year, { football, subject, text }).catch(() => []);
      const subjectPaths = () => saved.filter((p) => pool.some((x) => x.title === p.title)).map((p) => p.path);
      const extra = beats.flatMap((b) => [...b.photos, ...(b.ref ? [b.ref] : [])]);
      const gotBeats = extra.length ? await archival.downloadArchivalImages([...new Map(extra.map((x) => [x.title, x])).values()], imgDir) : [];
      const beatFile = new Map(gotBeats.map((p) => [p.title, p]));
      beats = beats.map((b) => ({ ...b, files: b.photos.map((x) => beatFile.get(x.title)).filter(Boolean) }));
      const okBeats = await passedPhotos({ lane, story, year, groups: beats.map((b) => ({
        name: b.article, kind: b.kind, team: b.team, ref: b.ref && beatFile.get(b.ref.title)?.path, photos: b.files
      })) }).catch(async (e) => { await dropDir(); throw e; });
      beats = beats.map((b) => ({ ...b, files: b.files.filter((p) => okBeats.has(p.path)).slice(0, 2) })).filter((b) => b.files.length);
      if (beats.length) logger.info(`${subject}: photos for ${beats.length} beat(s): ${beats.map((b) => `${b.names[0]}=${b.files.length}`).join(', ')}`);

      // Nobody is named over somebody else's face: a person without a photo
      // that passed is described instead, or the story is not told.
      const said = tokens(text);
      const named = plan.filter((x) => x.kind === 'person').map((x) => ({ article: x.article, says: sayings(x.words).filter((w) => isNamed(text, w)) })).filter((x) => x.says.some((w) => said.has(w)));
      const faceless = named.filter((x) => !beats.some((b) => b.article === x.article));
      if (faceless.length) {
        const who = faceless.map((x) => x.article).join(', ');
        const inTitle = tokens(title);
        const redone = faceless.some((x) => x.says.some((w) => inTitle.has(w))) ? null
          : await withoutNames(ai, writer, text, faceless, story, brief, lane.story?.words || DEFAULT_WORDS, subject);
        if (!redone) { await dropDir(); await giveUp(`no photo of ${who}, who the story names`); continue; }
        logger.info(`${subject}: no photo of ${who}, so the narration no longer names them`);
        text = redone;
      }

      if (kind === 'person' && !saysSubject(text, subject)) { await dropDir(); await giveUp(`the narration never names ${subject}`); continue; }

      saved = [...new Map([...saved, ...beats.flatMap((b) => b.files)].map((p) => [p.path, p])).values()];
      const mine = subjectPaths();
      const subjectKeys = titleKeys(subject, 'person');
      // Only file names can tell whose picture it is without faces; with the face
      // check done, every one of them is the subject (Zlatan had ten, two were shown).
      const own = kind === 'person' && hasFaces(lane, year) ? mine : saved.filter((p) => mine.includes(p.path) && hasAll(p.title, subjectKeys)).map((p) => p.path);
      const nowSaid = tokens(text);
      const surname = bare(subjectKey(subject).split(/\s+/).pop());
      // the surname; whichever other part of the name is said when that one is not
      const subjectSays = nowSaid.has(surname) ? [surname] : subjectKeys.map(bare).filter((w) => w.length >= 4 && nowSaid.has(w));
      const chapters = [
        // the subject on their own name, from their own photos that name them
        { names: subjectSays, photos: own.length ? own : mine },
        ...beats.map((b) => ({ names: b.names, photos: b.files.map((p) => p.path) }))
      ].filter((c) => c.photos.length && c.names.length);
      const people = [
        ...(kind === 'person' && subjectSays.length ? [{ name: subject, says: subjectSays, photos: new Set(mine) }] : []),
        ...named.filter((x) => x.says.some((w) => nowSaid.has(w))).map((x) => ({
          name: x.article, says: x.says,
          photos: new Set(beats.filter((b) => b.article === x.article).flatMap((b) => b.files.map((p) => p.path)))
        }))
      ];
      const about = new Map([
        ...beats.flatMap((b) => b.files.map((p) => [p.path, `${b.article}${b.team ? `, with ${b.team}` : ''}`])),
        ...mine.map((p) => [p, `${subject}${team ? `, with ${team}` : ''}`])
      ]);

      const opts = { style: chooseStyle(lane, done), title, tag: sequel ? `Part ${sequel.part}` : null, chapters,
        stockClips: lane.stockClips !== false,
        // the first thing on screen is who or what the story is about
        opener: own.length ? own : mine,
        // fans of the story's own team, never random people (the first team the narration names)
        clipTeams: beats.filter((b) => b.kind === 'team').map((b) => b.article).slice(0, 1),
        // football: the subject's and every named person's photos must show a face
        faceRequired: football
          ? [...(kind === 'person' ? mine : []), ...beats.filter((b) => b.kind === 'person').flatMap((b) => b.files.map((p) => p.path))]
          : [] };
      // Real footage of the story from Commons (newsreels, clubs' own CC
      // video), when the lane asks for it: up to 2 clips on the action words.
      if (lane.archiveFootage) opts.archive = await footageFor(subject, story.moment, year, logger);
      const checked = await renderChecked({ lane, id, text, photos: saved, opts, minPhotos, title, subject, people, about, old: !football && (!year || year < 1880) })
        .catch(async (e) => { await dropDir(); throw e; });
      if (checked.skip) { await dropDir(); await giveUp(checked.skip); continue; }
      const { rendered } = checked;
      saved = checked.photos;
      const { video, seconds } = rendered;
      const dirs = { copy: base('shorts', 'copy') };
      // The photos are only needed for this render, and their credits are in the copy.
      await fsp.rm(imgDir, { recursive: true, force: true });

      // The description is the copy file; CC BY photos are only legal credited.
      const credits = saved.map((s) => `• ${s.title.replace(/^File:/, '')} — ${String(s.artist || 'unknown').slice(0, 80)}, ${s.license}`);
      // A sequel's first description line points back, for anyone who lands here first.
      const back = sequel ? `◀ Part ${sequel.part - 1}: https://youtube.com/shorts/${sequelOf.videoId}\n\n` : '';
      await fsp.writeFile(path.join(dirs.copy, `${id}_short.txt`),
        `${back}${text}\n\nSource: ${brief.url}\nPhotos (Wikimedia Commons):\n${credits.join('\n')}${footageCredits(rendered.shots)}${rendered.music ? `\n\n${rendered.music}` : ''}`);

      const queuePath = base('queue.json');
      const queue = readJson(queuePath, { topics: [] });
      queue.topics.push({ id, topic: story.moment, keywords: [subject, ...(lane.story || DEFAULT_STORY).tags], status: 'short', shortTitle: title, article: brief.title, categoryId: lane.categoryId });
      await fsp.writeFile(queuePath, JSON.stringify(queue, null, 2));

      const series = sequel ? { sequelOf: sequelOf.id, part: sequel.part, root: sequel.root } : {};
      done.push({ id, subject, article: brief.title, moment: story.moment, title, at: new Date().toISOString(), style: rendered.style, ...series, ...(variant ? { variant } : {}) });
      await fsp.writeFile(storiesPath, JSON.stringify(done, null, 2));
      return { id, title, video, seconds, reviewed: true, ...series, ...(variant ? { variant } : {}) };
    }
  }
  throw new Error('no story survived verification this run');
}

/**
 * One part's source: each of its articles cut to the paragraphs about this
 * episode (focusBrief), together under the 8,500 characters the writer and the
 * checker read, each headed by its title so the checker knows where it is.
 */
async function seriesBrief(research, part) {
  const per = Math.floor(8500 / part.articles.length);
  const briefs = [];
  for (const article of part.articles) {
    const full = await research.buildBriefFromArticle(article, { maxChars: 150000 }).catch(() => null);
    if (!full || full.text.length < 1500) throw new Error(`no usable article text for "${article}"`);
    briefs.push({ ...focusBrief(full, part, per), url: full.url });
  }
  return {
    title: briefs[0].title,
    url: briefs[0].url,
    urls: briefs.map((b) => b.url),
    text: briefs.map((b) => `${b.title}:\n${b.text}`).join('\n\n')
  };
}

/**
 * Every story's photos follow its narration, beat by beat (2026-11-07, the
 * user: "find pictures that match what u saying", on ALL content). Once the
 * narration is written, the model lists who and what it names — each person,
 * club, ground, trophy — with the exact words that name them and their
 * English Wikipedia article. Each gets its own photos, and they come up on
 * those words (short-style-v2 chapters).
 */
async function photoPlan(ai, text, story, subject) {
  const prompt = `Narration of a YouTube Short:
"""
${text}
"""
The story: ${story.moment}

List what a viewer should SEE as each thing is named: FIRST every single person the
narration names other than ${subject} (already covered), however briefly, then the
teams, stadiums, trophies and competitions. For each give:
- "words": the word or words in the narration that name it, lower case, as
  spoken (surnames; "keeper" if that is how a goalkeeper is referred to)
- "article": its exact English Wikipedia article title
- "kind": "person", "team", "place" or "trophy"
- "team": for a footballer or manager, the club or national team they are with in this
  story; null otherwise
At most 10 items. Return ONLY JSON:
{"items": [{"words": ["neuer"], "article": "Manuel Neuer", "kind": "person", "team": "Germany national team"}]}`;
  for (let i = 0; i < 2; i++) {
    try {
      const { items } = parseJson(await ai.generateText(prompt, { maxTokens: 1600, temperature: 0.1 }));
      if (!Array.isArray(items)) continue;
      return items.filter((x) => x && x.article && Array.isArray(x.words) && x.words.length)
        // the subject under another spelling is the subject
        .filter((x) => fold(x.article) !== fold(subject)).slice(0, 10);
    } catch { /* asked once more */ }
  }
  return null;
}

/** The single words that say a planned name: the last word of each way it is spoken. */
const sayings = (list) => [...new Set((list || []).map((w) => bare(String(w).trim().split(/\s+/).pop())).filter((w) => w.length >= 3))];

/** The words a file name must contain to be a photo of `article` (surname, club name, trophy name). */
function titleKeys(article, kind) {
  const plain = String(article).replace(/\([^)]*\)/g, '').trim();
  const parts = plain.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().split(/[\s-]+/)
    .filter((w) => w.length >= 3 && !/^(the|and|of|de|del|la|fc|cf|club|football|f\.c\.)$/.test(w));
  if (kind === 'person') return parts;                    // EVERY name: "Damian Martinez" is not Emiliano
  return parts.slice(0, 2);                               // "real madrid", "champions league"
}
// Dutch ij = y, so Cruijff matches Cruyff.
const folded = (title) => String(title).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/ij/g, 'y');
const hasKey = (title, keys) => keys.some((k) => folded(title).includes(k));
const hasAll = (title, keys) => keys.every((k) => folded(title).includes(k));
// A team photo is the team, not its logo, campus, shop or other sections.
const NOT_THE_TEAM = /\b(logo|crest|badge|campus|handball|basketball|volleyball|futsal|women|womens|frauen|femenino|feminino|ladies|bus|shop|store|office|building|headquarters|museum|academy|youth|u19|u21|u23|mascot|ads?|advert|advertising|sponsor|balm|mannschaftsbus|teambus)\b/i;
// A trophy photo is the trophy, not a beer can, a medal or a museum case.
const NOT_THE_TROPHY = /\b(can|beer|heineken|medal|medals|museum|poster|logo|ball|balls|ballen|ticket|replica|sticker|stamp|minister|president|sheikh|hasina|views|governor|mayor|tour|takaichi|cabinet|holds|holding|lifts|lifting|raises|women|womens|women's|frauen|feminin\w*)\b/i;
// Not a photograph at all — or not of the real thing: pop culture that only
// carries the name. "San Diego Comic-Con 2011 - Spartacus photo op (Starz
// booth)" sat in the Spartacus preview (19 Nov); the find-broll skill's rule
// is to source the moment, not the name.
const NOT_A_PHOTO = /(\bhistogram|\bchart|\bmap\b|diagram|graph|\btable\b|host countries|\bflag|\blogo|\bkit\b|\bsvg$|platzierung|placement|ranking|standings|before the first|territor|\bextent\b|\bcampaigns?\b|siege\w*\.png|genealog|descendante|famille|\bjersey|\bshirt\b|adidas|nike|puma|\bcoins?\b|vijfje|\bmunt\b|banknote|\bstamps?\b|comic-?con|cosplay|\bconvention\b|photo ?op\b|\bstarz\b|\bhbo\b|netflix|tv series|television series|miniseries|film still|\bmovie\b|\bpremiere\b|\btrailer\b|\bposter\b|graffit|\blego\b|playmobil|\btoys?\b|figurine|action figure|video ?game|\bcomic\b|fan ?art|\banime\b|\bmanga\b|theme park)/i;
/**
 * A trusted (main image or Commons category) file whose name never says the
 * person but names two-word someone else shows that someone: "Neymar and Andre
 * Santos" (Webb refereeing, Neymar in front) and "Mike Jones signals free kick"
 * came into a Muamba story through Howard Webb's category (9 Nov preview).
 */
function namesSomeoneElse(title, keys) {
  if (hasKey(title, keys)) return false;
  const plain = String(title).replace(/\.[A-Za-z0-9]+$/, '').replace(/\([^)]*\)/g, ' ');
  return /(?<!\p{L})\p{Lu}\p{Ll}+\s+\p{Lu}\p{Ll}+/u.test(plain);
}
/** Does this file show the planned thing, by its name? */
function shows(title, item, keys) {
  if (NOT_A_PHOTO.test(title)) return false;
  if (item.kind === 'person') return hasAll(title, keys);
  if (item.kind === 'team') return hasKey(title, keys) && !NOT_THE_TEAM.test(title);
  // Latin script only: a Thai caption hid "Prime Minister ... Trophy Tour"
  // from the English filter (Enke preview, 9 Nov).
  if (item.kind === 'trophy') return /trophy/i.test(title) && hasKey(title, keys) && !NOT_THE_TROPHY.test(title)
    && !/[^\p{Script=Latin}\p{N}\p{P}\p{S}\p{Z}\p{M}]/u.test(title);
  return hasKey(title, keys);
}
// A football place beat is a ground. A town, a mountain or an airport pulled
// a shopping street, a 1650 engraving and a Cheesecake Factory office (9 Nov).
const GROUND = /(stadium|stadion|stadio|\bstade\b|estadi|\barena\b|\bpark\b|\bground\b|camp nou|anfield|wembley|bernab|old trafford|san siro|maracan|kuip|stamford bridge|ibrox|parc des princes|bombonera|hillsborough|heysel)/i;
// A trophy beat needs the win in the same sentence as the trophy: "expected to
// be Germany's goalkeeper at the 2010 World Cup" is not winning it.
const WIN = /\b(won|win|wins|winning|lifted|lift|lifts|crowned|title|champions?(?!\s+league))\b/i;

/**
 * Photos for each planned beat: from its own article and Commons category,
 * the file name must name it (an Arsenal Community Shield photo is not
 * "Emiliano Martinez"), nothing dated after the episode, closest year first.
 * A trophy with no free photo of the winners falls back to the trophy itself.
 * Returns [{ names, photos: [image records], article }].
 */
// In a story from before photography, a place is shown by art, ruins and finds:
// not today's hospitals, aerial shots, stations or anything dated 19xx/20xx.
const MODERN = /(\bhospital|\bhotel|\bairport|aerial|wikiair|drone|\buniversity|\bstation|\bstreet|\bbus\b|\btram|\bmall|parking|\bstadium|\bhdr\b|panorama|skyline|pikiwiki|\b(19|20)\d\d\b)/i;

async function beatPhotos(archival, plan, year, { football = false, subject = '', text = '' } = {}) {
  const out = [];
  // Outside football a beat must be a NAME the narration says with a capital
  // (Caesar's "slaves" pulled an 18th-century British anti-slavery medallion).
  const named = (w) => new RegExp('(^|[^A-Za-z])' + w.charAt(0).toUpperCase() + w.slice(1).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), '').test(text);
  const ancient = !year;   // no 1800-2099 year in the moment
  for (const item of plan) {
    // football: a beat is a person, a team, a ground or a trophy; an event beat
    // ("the 2018 final") showed the OTHER side celebrating in a Salah story
    if (football && !['person', 'team', 'place', 'trophy'].includes(item.kind)) continue;
    if (football && item.kind === 'place' && /\b(final|cup|match|season|league|championship|tournament|game|derby)\b/i.test(item.article)) continue;
    if (football && item.kind === 'place' && !GROUND.test(item.article)) continue;
    // teams and trophies are football things; elsewhere "triumph" found Leopold I of Austria
    if (!football && (item.kind === 'team' || item.kind === 'trophy')) continue;
    if (item.kind === 'trophy') {
      const said = [...(item.words || []), item.article].map((w) => folded(String(w).split(/\s+/).pop())).filter((w) => w.length >= 3);
      const sentences = String(text).match(/[^.!?]+[.!?]+/g) || [String(text)];
      if (!sentences.some((s) => WIN.test(s) && said.some((w) => folded(s).includes(w)))) continue;
    }
    if (!football && !item.words.some((w) => named(String(w).split(/\s+/).pop()))) continue;
    const keys = titleKeys(item.article, item.kind);
    const subj = folded(subjectKey(subject));
    const team = folded(subjectKey(item.article));
    if (football && item.kind === 'team' && year && subj && team && subj !== team) {
      // the opponent: a photo of that match (both names, that year) or no photo
      // (England v Iran 2022, not Iran v China 2019 or Israel v Wales 1958)
      const match = await archival.eventPhotos([`${subj} ${team} ${year}`, `${team} ${subj} ${year}`], { year, must: [subj, team], minHits: 2, limit: 2 }).catch(() => []);
      const words = item.words.map((w) => String(w).toLowerCase().split(/\s+/).pop()).filter((w) => w.length >= 3);
      // and it must look like a match ("England 6–2 Iran", "v", a competition), not a coat of arms
      const ok = match.filter((x) => !OFF_TOPIC.test(x.title) && !NOT_A_PHOTO.test(x.title)
        && /(\b\d{1,2}\s*[–-]\s*\d{1,2}\b|\bvs?\.?\s|\bversus\b|\bmatch\b|world cup|\beuro\b|league|\bcup\b|fifa|uefa)/i.test(x.title));
      if (ok.length && words.length) out.push({ names: [...new Set(words)], photos: ok, article: item.article, kind: item.kind });
      continue;
    }
    const gathered = await archival.gatherForArticle(item.article, item.article.replace(/\([^)]*\)/g, '').trim(), { total: 25, year: item.kind === 'person' ? year : null }).catch(() => []);
    const ref = item.kind === 'person' ? gathered.find((x) => x.source === 'main') : null;
    let found = gathered
      .filter((x) => !OFF_TOPIC.test(x.title) && !SNAPSHOT.test(x.title) && !(football && item.kind === 'person' && NOT_THE_PLAYER.test(x.title)))
      // A football beat person (a referee, an opponent) is shown only by a file
      // that names them or their article's main image: Howard Webb's category
      // gave Neymar, another referee and Arsenal v Sunderland (9 Nov).
      .filter((x) => (item.kind === 'person' && (x.source === 'main' || (!football && x.source === 'category')) && !NOT_A_PHOTO.test(x.title) && !namesSomeoneElse(x.title, keys)) || shows(x.title, item, keys))
      .filter((x) => item.kind === 'trophy' || !tooLate(x, year))
      .filter((x) => !(ancient && item.kind !== 'person' && MODERN.test(x.title)));
    if (year) {
      found.sort(byEra(year));
      const near = found.filter((x) => !outOfEra(x, year, item.kind));
      if (near.length) found = near;
    }
    if (!found.length && item.kind === 'trophy') {
      found = (await archival.fetchArchivalImages(`${item.article} trophy`, { must: ['trophy'], bonus: keys }, { limit: 8 }).catch(() => []))
        .filter((x) => shows(x.title, item, keys));
    }
    const words = item.words.map((w) => String(w).toLowerCase().split(/\s+/).pop()).filter((w) => w.length >= 3);
    const withTeam = item.kind === 'person' && item.team ? teamFirst(found, item.team) : found;
    // more than are used (2): the photo checks turn some down
    if (found.length && words.length) out.push({ names: [...new Set(words)], photos: withTeam.slice(0, item.kind === 'person' ? 6 : 3), article: item.article, kind: item.kind, team: item.kind === 'person' ? item.team || null : null, ref });
  }
  return out;
}

/**
 * A part's photos, downloaded to `dir`, as { saved, chapters }: each group in
 * part.photos fetched from its own article (gatherForArticle), and every group
 * with `names` made a chapter, so the picture follows who the voice is naming.
 */
// Stadium and city articles carry whatever else happened there: Part 1 of
// Real Madrid 2022 showed "2025 NFL Madrid Game" as the Bernabeu.
// (It held two literal backspace characters where \b was meant, so it never matched.)
// a file named "<someone> @ <place>" is a personal snapshot
const SNAPSHOT = /\s@\s|@/;
const OFF_TOPIC = /\b(NFL|American football|rugby|baseball|basketball|NBA|concert|in concert|on tour|wrestling|WWE|AEW|All In 20\d+|Adele|Live 20\d+|festival|gig|selfie|luge|skiing|ski|bobsleigh|biathlon|curling|ice hockey|hockey|cricket|tennis|athletics|cycling|formula|motogp|golf|swimming|volleyball|handball)\b/i;

// When the episode happened, from its moment ("On 12 April 2017 ..."), or null.
const eventYear = (moment) => Number((String(moment).match(/\b(1[89]\d{2}|20\d{2})\b/) || [])[1]) || null;
// A photo dated after the episode (one season of grace) belongs to a later story.
const tooLate = (img, year) => Boolean(year && img.year && img.year > year + 1);
// For a footballer, things that carry his name but are not him playing.
const NOT_THE_PLAYER = /\b(museum|museu|hotel|airport|aeroporto|tussauds|wax|figure|statue|mural|graffiti|stamp|poster|logo|signature|autograph|banner|shop|store|jersey on display|potm|tots|totw|fut|player card|rating|casa|house|home|barrio|neighbou?rhood|birthplace|childhood|infancia)\b/i;
// Closest to the episode first; undated photos last.
const byEra = (year) => (a, b) => (a.year ? Math.abs(a.year - year) : 99) - (b.year ? Math.abs(b.year - year) : 99);
const NOT_NAMES = /^(On|In|At|The|A|An|After|Before|During|When|With|His|Her|Their|January|February|March|April|May|June|July|August|September|October|November|December)$/;
/** The proper names in a moment other than the subject: the opponent, the stadium, the competition. */
function eventNames(moment, subject) {
  const subj = new Set(String(subject).split(/\s+/).map((w) => w.toLowerCase()));
  return [...new Set((String(moment).match(/\b[A-Z][\p{L}'’.-]+(?:\s+[A-Z][\p{L}'’.-]+)*/gu) || [])
    .map((p) => p.split(/\s+/).filter((w) => !NOT_NAMES.test(w) && !subj.has(w.toLowerCase())).join(' '))
    .filter((p) => p.length >= 3))];
}
/** Commons searches for the episode: the subject with each other name and the year. */
// What a file name must say to be the subject: a person's surname, but a team's
// own name ("England national football team" gave "team", and a luge "Team
// Relay World Cup 2022" photo went into an England World Cup short).
const TEAMISH = /\b(national|team|club|f\.?c\.?|c\.?f\.?|united|city|real|athletic|sporting|inter|ac|as|ssc|afc)\b/i;
function subjectKey(subject) {
  const plain = String(subject).replace(/\([^)]*\)/g, '').trim();
  if (!TEAMISH.test(plain)) {
    // a surname, skipping suffixes (Vinicius Junior is "Vinicius", not "Junior")
    const w = plain.split(/\s+/).filter((x) => !/^(j[uú]nior|jr\.?|filho|neto|sobrinho)$/i.test(x));
    return (w.length ? w : plain.split(/\s+/)).pop();
  }
  return plain.replace(/\b(national|(association )?football|soccer|team|club|f\.?c\.?|c\.?f\.?|men's|women's)\b/gi, '').replace(/[^\p{L}\s]/gu, '').replace(/\s+/g, ' ').trim() || plain;
}
const isTeam = (subject) => TEAMISH.test(String(subject));
// Too far from the episode: after it (a season's grace), or long before it for
// a person (a teenage Vinicius in a 2022 story) or a team (1954 in a 2022 story).
function outOfEra(img, year, kind) {
  if (!year || !img.year) return false;
  if (img.year > year + 1) return true;
  if (kind === 'person') return img.year < year - 3;
  if (kind === 'team') return img.year < year - 4;
  return false;
}
// What the story is about decides how its photos are checked. A disaster or a
// final is shown by its own photos and memorials (the Munich clock, the plaque),
// with no name required in each file; a person or team must be named.
const EVENTISH = /\b(disaster|crash|tragedy|final|match|massacre|riot|cup|war|incident|collapse|fire|stampede|crush|affair|scandal|derby|clasico|clásico|miracle|season|championship|tournament|olympics|siege|battle)\b/i;
const MEMORIAL = /\b(memorial|plaque|monument|grave|tomb|tribute|remembrance|clock|wreath|gedenk\w*|commemorat\w*)\b/i;
const subjectKind = (subject) => (EVENTISH.test(String(subject)) ? 'event' : isTeam(subject) ? 'team' : 'person');

/** Photos that Commons itself says are from this team come first, the order otherwise kept. */
function teamFirst(list, team) {
  const key = folded(subjectKey(team));
  const has = (x) => key.length >= 3 && folded(`${x.title} ${x.description || ''} ${x.categories || ''}`).includes(key);
  return [...list.filter(has), ...list.filter((x) => !has(x))];
}

/**
 * The subject's own photos for an episode in `year`: up to 40 looked at (14
 * was mostly team sheets for Salah), named in the file when a person or team,
 * never long after the episode (memorials excepted for events), closest first.
 * Adults may fall back to photos up to 3 years after when nothing closer exists.
 */
async function subjectPhotos(archival, article, subject, year, { football = false, team = null, need = 3 } = {}) {
  const kind = subjectKind(subject);
  // The subject's own category is trusted as before: the someone-else rule cut
  // Zidane to 2 photos (9 Nov); it guards the side people's beats instead.
  // Found by search, a person needs the whole name in the file, not just the
  // surname: "Puerta" (Spanish for gate) filled Antonio Puerta's short with
  // Madrid's city gates (9 Nov preview).
  const fullName = titleKeys(subject, 'person').filter((w) => !/^(junior|jr|filho|neto|sr)$/.test(w));
  const named = (x) => x.source === 'main' || x.source === 'category'
    || (kind === 'person' ? hasAll(x.title, fullName) : hasKey(x.title, [folded(subjectKey(subject))]));
  const gathered = await archival.gatherForArticle(article, subject, { total: kind === 'person' && year ? 70 : 40, year: kind === 'person' ? year : null }).catch(() => []);
  // The story's own team, asked for by name: the general photos of a famous
  // player are mostly another club's or his country's.
  const withTeam = team ? gathered.filter((x) => folded(`${x.title} ${x.description || ''} ${x.categories || ''}`).includes(folded(subjectKey(team)))) : [];
  if (kind === 'person' && team && withTeam.length < need) {
    const more = await archival.fetchArchivalImages(`${subject} ${subjectKey(team)}`, { must: [subjectKey(subject)], bonus: [subjectKey(team)] }, { limit: 15 }).catch(() => []);
    const have = new Set(gathered.map((x) => x.title));
    gathered.push(...more.filter((x) => !have.has(x.title)).map((x) => ({ ...x, source: 'search' })));
  }
  // Kept whatever its year: the face every other photo is compared with.
  const ref = kind === 'person' ? gathered.find((x) => x.source === 'main') || null : null;
  const done = (list) => Object.assign(team ? teamFirst(list, team) : [...list], { ref });
  const all = gathered
    .filter((x) => !OFF_TOPIC.test(x.title) && !NOT_A_PHOTO.test(x.title))
    .filter((x) => !(football && kind === 'person' && NOT_THE_PLAYER.test(x.title)))
    .filter((x) => !(football && kind !== 'event' && (!named(x) || /\bdocument\b/i.test(x.title))));
  const sorted = (list) => (year ? list.sort(byEra(year)) : list);
  if (!year) return done(all);
  if (kind === 'event') return done(sorted(all.filter((x) => !tooLate(x, year) || MEMORIAL.test(x.title))));
  // dated tiers, nearest first; an undated photo only in the last one. For a
  // person, a few years AFTER comes before many years before (an adult looks
  // the same at 25 and 28; at 17 he does not: the teenage Vinicius).
  const tiers = kind === 'team'
    ? [[year - 4, year + 1], [year - 8, year + 1], [-Infinity, year + 1]]
    // Football stops at 6 years: Neymar's 2021 final was told over photos of him
    // as a teenager. Elsewhere any earlier photo may be all there is.
    : [[year - 3, year + 1], [year - 3, year + 3], ...(football ? [[year - 6, year + 4]] : [[year - 10, year + 3], [-Infinity, year + 3]])];
  for (const [i, [lo, hi]] of tiers.entries()) {
    const last = i === tiers.length - 1;
    const pick = all.filter((x) => (x.year ? x.year >= lo && x.year <= hi : last));
    if (pick.length >= need || last) return done(sorted(pick));
  }
  return done([]);
}
function eventQueries(moment, subject, year) {
  const surname = subjectKey(subject);
  const others = eventNames(moment, subject).slice(0, 3);
  return [...others.map((o) => `${surname} ${o} ${year}`), `${subject} ${year}`].slice(0, 4);
}
/** Words a file name must carry to count as the episode: the subject's surname or another name in it. */
function eventKeys(moment, subject) {
  const surname = subjectKey(subject);
  return [surname, ...eventNames(moment, subject).flatMap((p) => p.split(/\s+/)).filter((w) => w.length >= 4)];
}

async function seriesPhotos(archival, part, dir) {
  const groups = [];
  const year = eventYear(part.moment);
  for (const g of part.photos) {
    const skip = g.skip ? new RegExp(g.skip, 'i') : null;
    let found;
    if (g.files) {
      // Hand-picked for this beat: exactly these, in this order.
      found = await archival.fetchFiles(g.files).catch(() => []);
    } else {
      const subject = g.article.replace(/\([^)]*\)/g, '').trim();
      found = (await archival.gatherForArticle(g.article, subject, { total: g.n + 8 }).catch(() => []))
        .filter((x) => !OFF_TOPIC.test(x.title) && !NOT_THE_PLAYER.test(x.title) && (!skip || !skip.test(x.title)) && (g.anyYear || !tooLate(x, year)))
        // a person's group: the file name must name them (no club group shots)
        .filter((x) => !g.names?.length || hasAll(x.title, titleKeys(g.article, 'person')))
        .sort(year && !g.anyYear ? byEra(year) : () => 0);
    }
    groups.push({ ...g, found: found.slice(0, g.n || found.length) });
  }
  const all = groups.flatMap((g) => g.found);
  if (all.length < 4) throw new Error(`only ${all.length} usable photos`);
  const saved = await archival.downloadArchivalImages(all, dir);
  if (saved.length < 4) throw new Error('photo downloads failed');
  const pathOf = new Map(saved.map((p) => [p.title, p.path]));
  const chapters = groups.filter((g) => g.names?.length)
    .map((g) => ({ names: g.names, photos: g.found.map((x) => pathOf.get(x.title)).filter(Boolean), ...(g.firstOnce ? { firstOnce: g.firstOnce } : {}) }))
    .filter((c) => c.photos.length);
  return { saved, chapters };
}

/**
 * The planned series part `due` (series.js: { series, part, n, prev }):
 * checked, written, teased, rendered and queued like any story short.
 */
async function makeSeriesPart(lane, due, { dryRun = false, rerender = false } = {}) {
  const { series, part, n, prev } = due;
  const of = series.parts.length;
  const base = (...p) => path.join(ROOT, lane.dataRoot, ...p);
  const id = partId(series, n);
  const ledger = readJson(base('shorts', 'uploads.json'), {});
  // A preview may re-render a part already up (to replace it while private).
  if (ledger[id] && !rerender) throw new Error(`${id} is already posted`);

  const ai = new AITextService({});
  const research = new ResearchService();
  const brief = await seriesBrief(research, part);
  if (!(await supported(ai, part, brief))) throw new Error(`"${part.moment}" is not in its articles`);

  // Photos first. Ajax 1995 Part 1 was written in every run from 13 to 16 Nov
  // (three drafts and a hook contest each time, out of the script writer's ~20
  // free requests a day) and only then failed on "only 3 usable photos".
  const imgDir = base('reference', id);
  const dropPhotos = () => fsp.rm(imgDir, { recursive: true, force: true }).catch(() => {});
  const { saved, chapters } = dryRun ? { saved: [], chapters: [] }
    : await seriesPhotos(new ArchivalImageService(), part, imgDir);

  // What Part n-1 said, so it is not retold.
  const previously = prev
    ? (await fsp.readFile(base('shorts', 'copy', `${prev.id}_short.txt`), 'utf8').catch(() => ''))
      .split(/\n\nSource/)[0].replace(/^◀.*\n+/, '').trim() || series.parts[n - 2].moment
    : null;
  const nextPart = series.parts[n] || null;
  // Parts tell a whole act, so they run a little longer than a one-off story.
  // ~30s: a part is one act, told as tight as a one-off (2026-11-07 strategy).
  // ~32-50s + the teaser line: the series parts that pulled 1,000-2,900 views
  // ran 38-53s (Benzema Part 1, 46s: 2,871). At 48-70 words De la Fuente
  // Part 2 failed three drafts on length (9 Nov) and never posted.
  const WORDS = { min: 75, target: 95, max: 125 };
  const text = await narrate(ai, {
    subject: part.subject, moment: part.moment, title: part.title,
    ...(previously ? { previously, part: n } : { part: n }),
    series: { name: series.name, of, nextMoment: nextPart?.moment || null, note: part.note || null }
  }, brief, writerAI(), WORDS).catch(async (e) => { await dropPhotos(); throw e; });
  if (!text) { await dropPhotos(); throw new Error('no clean narration'); }

  // The line that sells the next part, checked against the NEXT part's
  // articles; one the checker cannot back is dropped, the promise is not.
  let ending = '';
  if (nextPart) {
    let teaser = part.teaser || '';
    if (teaser) {
      const flagged = await unsupportedSentences(ai, teaser, await seriesBrief(research, nextPart)).catch(() => null);
      if (!flagged || flagged.size) {
        logger.info(`teaser dropped (${flagged ? 'unsupported' : 'check unavailable'}): "${teaser}"`);
        teaser = '';
      }
    }
    ending = ` ${teaser ? `${teaser} ` : ''}Part ${NUMBER_WORDS[n + 1] || n + 1} is next.`;
  }
  const full = `${text}${ending}`;
  const title = (of > 1 ? `${part.title} (Part ${n})` : part.title).slice(0, 90);
  logger.success(`${id}: "${title}" — ${words(full)} words`);
  if (dryRun) return { id, title, text: full, subject: part.subject, article: brief.title, part: n, of };

  const done = readJson(base('stories.json'), []);
  // Checked like every other short: every shot looked at, what does not fit
  // taken out, and nothing posted that no look has passed. Until 23 Dec 2026
  // the reviewer's objections to a series part were only logged.
  const checked = await renderChecked({
    lane, id, text: full, photos: saved, minPhotos: 4, title, subject: part.subject,
    opts: {
      style: chooseStyle(lane, done), title: part.title,
      tag: of > 1 ? `Part ${n} of ${of}` : null, label: part.label || null,
      next: nextPart ? `Part ${n + 1}` : null, chapters, clipTeams: part.clipTeams || [],
      // hand-picked photos: no generic crowd clips (they show other clubs: Galatasaray in Real Madrid Part 4)
      stockClips: !part.photos.every((g) => g.files),
      archive: lane.archiveFootage ? await footageFor(part.subject, part.moment, eventYear(part.moment), logger) : []
    }
  }).finally(dropPhotos);
  if (checked.skip) throw new Error(checked.skip);
  const { rendered } = checked;

  const credits = checked.photos.map((p) => `• ${p.title.replace(/^File:/, '')} — ${String(p.artist || 'unknown').slice(0, 80)}, ${p.license}`);
  const back = prev ? `◀ Part ${n - 1}: https://youtube.com/shorts/${prev.videoId}\n\n` : '';
  await fsp.writeFile(base('shorts', 'copy', `${id}_short.txt`),
    `${back}${full}\n\nSources:\n${brief.urls.join('\n')}\nPhotos (Wikimedia Commons):\n${credits.join('\n')}${footageCredits(rendered.shots)}${rendered.music ? `\n\n${rendered.music}` : ''}`);

  const queuePath = base('queue.json');
  const queue = readJson(queuePath, { topics: [] });
  queue.topics.push({ id, topic: part.moment, keywords: [part.subject, series.name, ...(lane.story || DEFAULT_STORY).tags], status: 'short', shortTitle: title, article: brief.title, categoryId: lane.categoryId });
  await fsp.writeFile(queuePath, JSON.stringify(queue, null, 2));

  const root = partId(series, 1);
  done.push({
    id, subject: part.subject, article: brief.title, moment: part.moment, title, at: new Date().toISOString(), style: rendered.style,
    series: series.key, part: n, of, root, ...(prev ? { sequelOf: prev.id } : {})
  });
  await fsp.writeFile(base('stories.json'), JSON.stringify(done, null, 2));
  return { id, title, video: rendered.video, seconds: rendered.seconds, reviewed: true, part: n, root };
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const valueFlags = ['--sequel', '--article', '--subject', '--moment', '--title', '--series-part', '--variant'];
  const laneName = args.find((a, i) => !a.startsWith('--') && !valueFlags.includes(args[i - 1]));
  let sequelOf = null;
  if (args.includes('--sequel')) {
    const sid = args[args.indexOf('--sequel') + 1];
    const lane = LANES.find((l) => l.name.toLowerCase() === String(laneName).toLowerCase());
    const story = lane && readJson(path.join(ROOT, lane.dataRoot, 'stories.json'), []).find((s) => s.id === sid);
    const entry = lane && readJson(path.join(ROOT, lane.dataRoot, 'shorts', 'uploads.json'), {})[sid];
    if (!story || !entry?.videoId) { logger.error(`no uploaded story "${sid}" in ${laneName}`); process.exit(1); }
    sequelOf = { ...story, videoId: entry.videoId, url: entry.url };
  }
  const opt = (n) => (args.includes(n) ? args[args.indexOf(n) + 1] : null);
  const pinned = opt('--article')
    ? { article: opt('--article'), subject: opt('--subject') || opt('--article').replace(/\([^)]*\)/g, '').trim(), moment: opt('--moment'), title: opt('--title') }
    : null;
  if (pinned && (!pinned.moment || !pinned.title)) { logger.error('--article needs --moment and --title'); process.exit(1); }
  const seriesDue = args.includes('--series')
    ? seriesPartDue(LANES.find((l) => l.name.toLowerCase() === String(laneName).toLowerCase()) || {})
    : null;
  if (args.includes('--series') && !seriesDue) { logger.error(`no series part due on ${laneName}`); process.exit(1); }
  // --series-part <key>:<n> renders one named part whatever is due, for the
  // cloud preview (preview-short.yml); the link back to Part n-1 is a stand-in.
  let pickedPart = null;
  if (opt('--series-part')) {
    const [key, num] = String(opt('--series-part')).split(':');
    const s = SERIES.find((x) => x.key === key);
    const n = Number(num);
    if (!s || !s.parts[n - 1]) { logger.error(`no series part "${opt('--series-part')}"`); process.exit(1); }
    pickedPart = { series: s, part: s.parts[n - 1], n, prev: n > 1 ? { id: partId(s, n - 1), videoId: 'PREVIEW' } : null };
  }
  makeStoryShort(laneName, { dryRun: args.includes('--dry-run'), sequelOf, story: pinned, seriesDue: pickedPart || seriesDue, rerender: Boolean(pickedPart), variant: opt('--variant') })
    .then((r) => console.log(JSON.stringify({ ...r, text: r.text ? `${r.text.slice(0, 400)}…` : undefined }, null, 2)))
    .catch((e) => { logger.error(`story-short failed: ${e.message}`); process.exit(1); });
}

module.exports = { saysSubject, spokenDots, SENTENCE, isNamed, titleFits, fitTitle, isTrivia, makeStoryShort, hookProblem, promiseProblem, sharpenHook, sameEpisode, bankStories, propose, passedPhotos, renderChecked, teamFirst, subjectPhotos, __ownResults: ownResults, renderStills, chooseStyle, unsupportedSentences, parseJson, trending, seriesBrief, seriesPhotos };
