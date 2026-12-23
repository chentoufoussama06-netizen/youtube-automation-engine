// node recreated/schedule.js <tokens env name> <@handle it must be> <file> <publish time ISO> <meta.json>
// Uploads one video as private with a publish time. Stops if the login belongs to another channel or the title is already there.
const fs = require('fs'), { google } = require('googleapis');
const [env, handle, file, when, metaFile] = process.argv.slice(2), un = (n) => JSON.parse(Buffer.from(process.env[n], 'base64').toString()).youtube;
(async () => {
  const c = un('YT_CREDENTIALS'), o = new google.auth.OAuth2(c.client_id, c.client_secret); o.setCredentials(un(env));
  const y = google.youtube({ version: 'v3', auth: o }), me = (await y.channels.list({ part: 'snippet,contentDetails', mine: true })).data.items[0];
  console.log('CHANNEL', me.snippet.title, me.snippet.customUrl);
  if (me.snippet.customUrl.toLowerCase() !== handle.toLowerCase()) throw new Error(`wrong channel, expected ${handle}`);
  const meta = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
  const last = (await y.playlistItems.list({ part: 'snippet', playlistId: me.contentDetails.relatedPlaylists.uploads, maxResults: 50 })).data.items || [];
  if (last.some((i) => i.snippet.title === meta.title)) throw new Error('already uploaded');
  const at = new Date(Math.max(Date.parse(when), Date.now() + 5 * 60e3)).toISOString();
  const r = await y.videos.insert({ part: 'snippet,status', requestBody: { snippet: { title: meta.title, description: meta.description, tags: meta.tags, categoryId: meta.categoryId, defaultLanguage: 'en', defaultAudioLanguage: 'en' }, status: { privacyStatus: 'private', publishAt: at, selfDeclaredMadeForKids: false } }, media: { body: fs.createReadStream(file) } });
  console.log('SCHEDULED', r.data.id, r.data.status.publishAt, r.data.snippet.title);
})().catch((e) => { console.error('FAILED', e.message); process.exit(1); });
