// Builds data/releases.json: this week's new releases, ranked.
//
//   Spine   ListenBrainz "fresh releases" (every real release in the last 90 days)
//   Charts  Apple Music + Deezer top albums   -> marks what people are actually playing
//   Press   Pitchfork, Stereogum, NME, ...    -> marks what critics are covering
//
// No API keys. Run with:  node scripts/build-data.mjs
// Each source is isolated: if one breaks, the others still publish and the
// failure is recorded under "sources" in the output so the page can show it.

import { writeFile, readFile, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';

const OUT = new URL('../data/releases.json', import.meta.url).pathname;
const GENRE_CACHE = new URL('../data/artist-genres.json', import.meta.url).pathname;
const UA = 'NewMusicNow/2.0 (https://github.com/KazPro80/newmusicnow)';
const DAY = 86400000;
const NOW = Date.now();

const norm = s => (s || '').toLowerCase()
  .normalize('NFKD').replace(/[̀-ͯ]/g, '')
  .replace(/['\u2019`]/g, '').replace(/&/g, 'and').replace(/\b(feat|ft)\b.*$/, '')
  .replace(/[^a-z0-9]+/g, ' ').trim();
const key = (artist, title) => norm(artist) + '|' + norm(title);

async function get(url, as = 'json') {
  const r = await fetch(url, { headers: { 'User-Agent': UA, Accept: '*/*' }, signal: AbortSignal.timeout(30000) });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return as === 'json' ? r.json() : r.text();
}

const status = {};
async function source(name, fn) {
  try {
    const out = await fn();
    status[name] = { ok: true, count: Array.isArray(out) ? out.length : out instanceof Map ? out.size : undefined };
    return out;
  } catch (e) {
    status[name] = { ok: false, error: e.message };
    console.warn(`! ${name} failed: ${e.message}`);
    return [];
  }
}

// ── junk filter (yoga playlists, karaoke, tribute, catch-all artists) ────────
const JUNK_TITLE = /\b(yoga|meditation|relaxing|sleep (music|aid)|white noise|rain sounds|nature sounds|asmr|binaural|study music|lullab|karaoke|backing track|tribute to|in the style of|made famous by|workout (mix|hits|music)|party (mix|hits)|hits of the \d{4}s)\b/i;
const JUNK_ARTIST = /^(various artists?|various|v\.?a\.?|unknown artist|karaoke.*)$/i;
// Raw tags are all over the place ("barber beats", "1st december"). Fold them into
// a short list of broad genres the page can filter on. Order matters: first hit wins.
const BUCKETS = [
  ['Holiday',    /christmas|xmas|holiday|1st december|\d+(st|nd|rd|th) december|advent/],
  ['K-Pop',      /k-?pop|korean/],
  ['Latin',      /latin|reggaeton|salsa|bachata|mexican|m[uú]sica|cumbia|corrido|urbano/],
  ['Metal',      /metal|grindcore|deathcore/],
  ['Punk',       /punk|hardcore|emo\b|screamo/],
  ['Hip-Hop',    /hip.?hop|\brap\b|trap|drill|cloud rap|grime/],
  ['R&B / Soul', /r&b|rnb|\bsoul\b|neo.?soul|funk|gospel/],
  ['Country',    /country|bluegrass|americana|honky/],
  ['Folk',       /folk|singer.?songwriter|acoustic/],
  ['Jazz',       /jazz|bebop|swing/],
  ['Classical',  /classical|orchestra|opera|baroque|chamber|piano music|score|soundtrack|film|video game/],
  ['Ambient',    /ambient|drone|new age|chillout|downtempo|lo-?fi|lofi|meditation/],
  ['Electronic', /electro|house|techno|trance|dubstep|drum and bass|drum'n'bass|jungle|edm|dance|idm|synth|vaporwave|garage|breakbeat|disco/],
  ['Indie / Alt',/indie|alternative|shoegaze|dream pop|post-punk|lo-fi rock|art rock|grunge|emo/],
  ['Rock',       /rock|psychedelic|prog|blues/],
  ['Pop',        /\bpop\b|dance-pop|synth-pop|electropop/],
  ['Christian',  /christian|worship/],
  ['Reggae / World', /reggae|dancehall|afro|world|highlife|ska|bollywood|arab/],
  ['Experimental', /experimental|noise|avant|industrial|improvis/],
];
const bucket = tag => {
  const t = String(tag || '').toLowerCase();
  for (const [name, re] of BUCKETS) if (re.test(t)) return name;
  return null;
};
// Deluxe editions and anniversary reissues chart high but aren't "new". (Live albums are new, so they're not here.)
const REISSUE = /\b(deluxe|anniversary|remaster(ed)?|reissue|expanded|collector'?s|special edition|bonus (tracks|edition)|the \d{4} sessions?)\b|\(\d{4} (remix|mix)\)|tour \d{4}/i;
const isJunk = r => JUNK_TITLE.test(r.title) || JUNK_ARTIST.test(r.artist.trim());

// ── 1. ListenBrainz: the spine ───────────────────────────────────────────────
async function fetchFresh() {
  const d = await get('https://api.listenbrainz.org/1/explore/fresh-releases/?days=90&sort=release_date');
  const seen = new Set();
  const out = [];
  for (const x of d.payload.releases) {
    const id = x.release_group_mbid || x.release_mbid;
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const type = x.release_group_primary_type || 'Other';
    if (!['Album', 'EP', 'Single'].includes(type)) continue;
    const tags = Array.isArray(x.release_tags) ? x.release_tags : [];
    let genre = null;
    for (const g of tags) { genre = bucket(g.tag ?? g); if (genre) break; }
    out.push({
      id: 'lb-' + id,
      title: x.release_name,
      artist: x.artist_credit_name,
      type,
      dateRaw: x.release_date,
      genre,
      img: x.caa_id && x.caa_release_mbid
        ? `https://coverartarchive.org/release/${x.caa_release_mbid}/${x.caa_id}-500.jpg` : null,
      url: `https://musicbrainz.org/release-group/${id}`,
      artistIds: x.artist_mbids || [],
      listens: x.listen_count || 0,
      sources: ['listenbrainz'],
      press: [],
      rank: null,
    });
  }
  return out;
}

// ── 1b. Listener base ────────────────────────────────────────────────────────
// Charts and press miss artists with a loyal following but no radio hits. ListenBrainz
// can say how many people listen to an artist, in batches of 1,000 (about 1 second each).
async function fetchPopularity(ids) {
  const out = new Map();
  for (let i = 0; i < ids.length; i += 1000) {
    const r = await fetch('https://api.listenbrainz.org/1/popularity/artist', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'User-Agent': UA },
      body: JSON.stringify({ artist_mbids: ids.slice(i, i + 1000) }), signal: AbortSignal.timeout(60000),
    });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    for (const x of await r.json()) if (x.total_user_count) out.set(x.artist_mbid, x.total_user_count);
  }
  return out;
}

// ── 2. Charts ────────────────────────────────────────────────────────────────
// Apple's feed carries a release date, so recent chart albums that ListenBrainz
// missed can be added as releases in their own right.
async function fetchApple() {
  const out = [];
  for (const store of ['us', 'gb']) {
    const d = await get(`https://itunes.apple.com/${store}/rss/topalbums/limit=100/json`);
    (d.feed.entry || []).forEach((e, i) => {
      const imgs = e['im:image'] || [];
      out.push({
        artist: e['im:artist']?.label || '',
        title: (e['im:name']?.label || '').replace(/\s*-\s*(single|ep)$/i, '').trim(),
        type: /- ep$/i.test(e['im:name']?.label || '') ? 'EP' : /- single$/i.test(e['im:name']?.label || '') ? 'Single' : 'Album',
        rank: i + 1, store,
        dateRaw: (e['im:releaseDate']?.label || '').slice(0, 10),
        genre: bucket(e.category?.attributes?.label) || null,
        img: imgs.at(-1)?.label?.replace(/\d+x\d+bb/, '600x600bb') || null,
        url: e.link?.attributes?.href || null,
      });
    });
  }
  return out;
}

async function fetchDeezer() {
  const d = await get('https://api.deezer.com/chart/0/albums?limit=100');
  return (d.data || []).map((a, i) => ({
    artist: a.artist?.name || '', title: a.title || '', rank: i + 1,
    img: a.cover_xl || a.cover_big || null, url: a.link || null,
  }));
}

// ── 3. Press (RSS) ───────────────────────────────────────────────────────────
const FEEDS = {
  Pitchfork: 'https://pitchfork.com/feed/feed-album-reviews/rss',
  Stereogum: 'https://www.stereogum.com/feed/',
  Consequence: 'https://consequence.net/feed/',
  NME: 'https://www.nme.com/reviews/album/feed',
  'Rolling Stone': 'https://www.rollingstone.com/music/music-album-reviews/feed/',
  Spin: 'https://www.spin.com/feed/',
  'NPR Music': 'https://feeds.npr.org/1039/rss.xml',
};

const tag = (xml, t) => {
  const m = xml.match(new RegExp(`<${t}[^>]*>(?:<!\\[CDATA\\[([\\s\\S]*?)\\]\\]>|([\\s\\S]*?))</${t}>`, 'i'));
  return m ? (m[1] ?? m[2] ?? '') : '';
};
const strip = s => s.replace(/<[^>]+>/g, ' ').replace(/&amp;/g, '&').replace(/&#8217;|&#039;/g, "'").replace(/\s+/g, ' ').trim();

async function fetchFeed(outlet) {
  const xml = await get(FEEDS[outlet], 'text');
  const items = [];
  for (const m of xml.matchAll(/<item>([\s\S]*?)<\/item>/g)) {
    const c = m[1];
    const date = Date.parse(tag(c, 'pubDate'));
    if (!date || NOW - date > 14 * DAY) continue;
    items.push({
      outlet,
      title: strip(tag(c, 'title')),
      // the URL slug often carries the artist name (Pitchfork's titles are album-only)
      text: strip(tag(c, 'title') + ' ' + tag(c, 'description')).slice(0, 600) + ' ' + (strip(tag(c, 'link')).split('/').filter(Boolean).slice(-1)[0] || ''),
      link: strip(tag(c, 'link')) || strip(tag(c, 'guid')),
    });
  }
  return items;
}

// Does this article plausibly cover this release? Artist must appear, and either
// the release title appears too, or the title is in the headline itself.
function mentions(article, rel) {
  const a = norm(rel.artist), t = norm(rel.title);
  if (a.length < 3 || t.length < 3) return false;
  const text = ' ' + norm(article.text) + ' ';
  const head = ' ' + norm(article.title) + ' ';
  if (!text.includes(' ' + a + ' ')) return false;
  return head.includes(' ' + t + ' ') || (t.length >= 5 && text.includes(' ' + t + ' '));
}

// ── build ────────────────────────────────────────────────────────────────────
const [fresh, apple, deezer, ...feeds] = await Promise.all([
  source('listenbrainz', fetchFresh),
  source('apple', fetchApple),
  source('deezer', fetchDeezer),
  ...Object.keys(FEEDS).map(o => source(o, () => fetchFeed(o))),
]);
const articles = feeds.flat();

const popularity = await source('popularity', () => fetchPopularity([...new Set(fresh.map(r => r.artistIds?.[0]).filter(Boolean))]));
for (const r of fresh) r.fans = (popularity instanceof Map ? popularity.get(r.artistIds?.[0]) : 0) || 0;

if (!fresh.length) {
  console.error('ListenBrainz returned nothing, refusing to overwrite data.');
  process.exit(1);
}

const byKey = new Map(fresh.map(r => [key(r.artist, r.title), r]));

// History: charts and press feeds only show the last week or two, so a release from
// October would lose its badges. Carry rank and press forward from the previous run.
let prev = [];
try { prev = JSON.parse(await readFile(OUT, 'utf8')).releases || []; } catch {}
for (const p of prev) {
  const r = byKey.get(key(p.artist, p.title));
  if (!r) continue;
  if (p.rank && (!r.rank || p.rank < r.rank)) r.rank = p.rank;
  for (const x of p.press || []) if (!r.press.some(y => y.outlet === x.outlet)) r.press.push(x);
  if (!r.genre && p.genre) r.genre = p.genre;
  if (!r.img && p.img) r.img = p.img;
}

// Chart ranks
const applyRank = (c, name) => {
  let r = byKey.get(key(c.artist, c.title));
  if (!r) {
    // Not in ListenBrainz: only add if it came out recently (Apple gives dates).
    const t = Date.parse(c.dateRaw);
    if (!c.dateRaw || !t || NOW - t > 10 * DAY || NOW - t < -3 * DAY) return;
    r = { id: 'am-' + norm(c.artist + c.title).replace(/ /g, '-'), title: c.title, artist: c.artist,
      type: c.type || 'Album', dateRaw: c.dateRaw, genre: c.genre || null, img: c.img || null,
      url: c.url || null, listens: 0, sources: [], press: [], rank: null };
    byKey.set(key(c.artist, c.title), r);
  }
  if (!r.rank || c.rank < r.rank) r.rank = c.rank;
  if (!r.img && c.img) r.img = c.img;
  if (!r.genre && c.genre) r.genre = c.genre;
  if (c.url && name === 'apple') r.url = c.url;
  if (!r.sources.includes(name)) r.sources.push(name);
};
apple.forEach(c => applyRank(c, 'apple'));
deezer.forEach(c => applyRank(c, 'deezer'));

// Press mentions (albums and EPs only; singles get coverage too but matching is noisier)
for (const r of byKey.values()) {
  if (r.type === 'Single') continue;
  const seen = new Set();
  for (const art of articles) {
    if (seen.has(art.outlet) || !mentions(art, r)) continue;
    seen.add(art.outlet);
    r.press.push({ outlet: art.outlet, url: art.link });
  }
}

// Score, filter, sort
const out = [];
for (const r of byKey.values()) {
  if (isJunk(r)) continue;
  const age = (NOW - Date.parse(r.dateRaw)) / DAY;
  if (age < -1) continue;            // announced but not out yet
  r.isNew = age <= 7;
  r.reissue = REISSUE.test(r.title);
  const outlets = r.press.length;
  r.srcCount = r.sources.length + (outlets ? 1 : 0);
  r.buzz = Math.round(
    (r.rank ? Math.max(0, 110 - r.rank) : 0) +
    outlets * 45 +
    (r.rank && outlets ? 30 : 0) +
    Math.min(60, Math.log10(1 + (r.fans || 0)) * 15) +     // 4,500 listeners is about +55; 50 is about +25
    (r.img ? 5 : 0) + (r.type === 'Album' ? 4 : r.type === 'EP' ? 2 : 0) + (r.isNew ? 10 : 0) - (r.reissue ? 45 : 0));
  // Keep: albums/EPs always; singles only if they chart or draw press.
  if (r.type === 'Single' && !r.rank && !outlets) continue;
  if (!['Album', 'EP', 'Single'].includes(r.type)) continue;
  out.push(r);
}
out.sort((a, b) => b.buzz - a.buzz || b.dateRaw.localeCompare(a.dateRaw));
// Keep the best of every week instead of one global top list, which would be all this
// week's releases. The last two weeks get a bigger share because that's the default view.
const byWeek = new Map();
for (const r of out) {
  const w = Math.max(0, Math.floor((NOW - Date.parse(r.dateRaw)) / (7 * DAY)));
  if (!byWeek.has(w)) byWeek.set(w, []);
  byWeek.get(w).push(r);                       // `out` is already sorted by buzz
}
const kept = [];
for (const [w, list] of byWeek) kept.push(...list.slice(0, w < 2 ? 250 : 110));
kept.sort((a, b) => b.buzz - a.buzz || b.dateRaw.localeCompare(a.dateRaw));
const releases = kept.map(({ sources, listens, srcCount, ...r }) => ({ ...r, artistIds: (r.artistIds || []).slice(0, 3) }));

// ── genre enrichment ─────────────────────────────────────────────────────────
// Only ~7% of releases arrive with a tag. For the ones we keep, ask MusicBrainz for the
// first artist's genres. 1 request/second is the rule, so results are cached in
// data/artist-genres.json and each run only looks up new artists (max 400).
let gcache = {};
try { gcache = JSON.parse(await readFile(GENRE_CACHE, 'utf8')); } catch {}
const need = [...new Set(releases.filter(r => !r.genre && r.artistIds?.[0]).map(r => r.artistIds[0]))]
  .filter(id => !(id in gcache)).slice(0, 400);
let looked = 0;
const BUDGET_MS = 4 * 60 * 1000;   // MusicBrainz is sometimes overloaded; never let this step run long
const started = Date.now();
for (const id of need) {
  if (Date.now() - started > BUDGET_MS) { console.warn('genre lookups: time budget reached, will continue next run'); break; }
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const d = await get(`https://musicbrainz.org/ws/2/artist/${id}?inc=genres+tags&fmt=json`);
      const names = [...(d.genres || []), ...(d.tags || [])].sort((a, b) => (b.count || 0) - (a.count || 0)).map(g => g.name);
      gcache[id] = names.map(bucket).find(Boolean) || '';
      looked++;
      break;
    } catch (e) {
      if (/503|429/.test(e.message)) { await new Promise(r => setTimeout(r, 4000)); continue; }  // rate limited: wait, retry
      gcache[id] = ''; break;                                                                      // 404 etc: skip this artist
    }
  }
  await new Promise(r => setTimeout(r, 1100));
}
for (const r of releases) if (!r.genre && r.artistIds?.[0] && gcache[r.artistIds[0]]) r.genre = gcache[r.artistIds[0]];
await mkdir(dirname(GENRE_CACHE), { recursive: true });
await writeFile(GENRE_CACHE, JSON.stringify(gcache));
status.genres = { ok: true, count: looked };

const payload = {
  generated: new Date().toISOString(),
  total: out.length,
  sources: status,
  releases,
};
await mkdir(dirname(OUT), { recursive: true });
await writeFile(OUT, JSON.stringify(payload));

console.log(`Wrote ${releases.length} of ${out.length} releases across ${byWeek.size} weeks`);
console.log(`  genres: ${releases.filter(r => r.genre).length} (looked up ${looked} artists)`);
console.log(`  charting: ${releases.filter(r => r.rank).length}   in press: ${releases.filter(r => r.press.length).length}   with art: ${releases.filter(r => r.img).length}`);
for (const [k, v] of Object.entries(status)) console.log(`  ${v.ok ? 'ok ' : 'FAIL'} ${k}${v.ok ? ' ' + (v.count ?? '') : ' ' + v.error}`);
console.log('Top 15:');
releases.slice(0, 15).forEach(r => console.log(`  ${String(r.buzz).padStart(3)}  ${r.artist} - ${r.title} [${r.type}] rank:${r.rank ?? '-'} press:${r.press.map(p => p.outlet).join(',') || '-'}`));
