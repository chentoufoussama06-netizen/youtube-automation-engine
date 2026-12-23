/**
 * Stories that were tried and could not be made, so a run does not spend an
 * hour on them again (<dataRoot>/story-failures.json, saved with the state).
 * An entry is one episode: its article and year. Two failures rest it for a
 * month; an article with four rests as a whole, so the bank offers others.
 */
const DAYS = 30;
const MAX = 2;
const TIRED = 4;

const fold = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/_/g, ' ').trim();
const yearOf = (s) => (String(s).match(/\b(1[89]\d{2}|20\d{2})\b|\b\d{1,4}\s?BCE?\b|\bAD\s?\d{1,4}\b/i) || [''])[0].toLowerCase().replace(/\s/g, '');
const keyOf = (story) => `${fold(story.article)}|${yearOf(story.moment)}`;

/** Only what is recent enough to count. */
const fresh = (all, now = Date.now()) => Object.fromEntries(Object.entries(all || {}).filter(([, v]) => now - Date.parse(v.last) < DAYS * 86400000));
const blocked = (all, story) => (all[keyOf(story)]?.n || 0) >= MAX;
const why = (all, story) => all[keyOf(story)]?.why || '';
const tired = (all, article) => Object.entries(all).filter(([k]) => k.startsWith(`${fold(article)}|`)).reduce((n, [, v]) => n + v.n, 0) >= TIRED;
function note(all, story, reason, now = Date.now()) {
  const k = keyOf(story);
  all[k] = { n: (all[k]?.n || 0) + 1, last: new Date(now).toISOString(), why: String(reason).slice(0, 160) };
}

module.exports = { fresh, blocked, why, tired, note, keyOf };
