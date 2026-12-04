// Builds data/releases.json: this week's new releases, ranked.
//
//   Spine   ListenBrainz "fresh releases" (every real release in the last 14 days)
//   Charts  Apple Music + Deezer top albums   -> marks what people are actually playing
//   Press   Pitchfork, Stereogum, NME, ...    -> marks what critics are covering
//
// No API keys. Run with:  node scripts/build-data.mjs
// Each source is isolated: if one breaks, the others still publish and the
// failure is recorded under "sources" in the output so the page can show it.

import { writeFile, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';

const OUT = new URL('../data/releases.json', import.meta.url).pathname;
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
    status[name] = { ok: true, count: Array.isArray(out) ? out.length : undefined };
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
const isJunk = r => JUNK_TITLE.test(r.title) || JUNK_ARTIST.test(r.artist.trim());

// ── 1. ListenBrainz: the spine ───────────────────────────────────────────────
async function fetchFresh() {
  const d = await get('https://api.listenbrainz.org/1/explore/fresh-releases/?days=14&sort=release_date');
  const seen = new Set();
  const out = [];
  for (const x of d.payload.releases) {
    const id = x.release_group_mbid || x.release_mbid;
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const type = x.release_group_primary_type || 'Other';
    if (!['Album', 'EP', 'Single'].includes(type)) continue;
    const tags = Array.isArray(x.release_tags) ? x.release_tags : [];
    const genre = tags.length ? String(tags[0].tag ?? tags[0]) : null;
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
      listens: x.listen_count || 0,
      sources: ['listenbrainz'],
      press: [],
      rank: null,
    });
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
        genre: e.category?.attributes?.label || null,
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

if (!fresh.length) {
  console.error('ListenBrainz returned nothing, refusing to overwrite data.');
  process.exit(1);
}

const byKey = new Map(fresh.map(r => [key(r.artist, r.title), r]));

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
  r.isNew = age <= 7;
  const outlets = r.press.length;
  r.srcCount = r.sources.length + (outlets ? 1 : 0);
  r.buzz = Math.round(
    (r.rank ? Math.max(0, 110 - r.rank) : 0) +
    outlets * 45 +
    (r.rank && outlets ? 30 : 0) +
    Math.min(40, Math.log10(1 + r.listens) * 12) +
    (r.img ? 5 : 0) + (r.type === 'Album' ? 4 : r.type === 'EP' ? 2 : 0) + (r.isNew ? 10 : 0));
  // Keep: albums/EPs always; singles only if they chart or draw press.
  if (r.type === 'Single' && !r.rank && !outlets) continue;
  if (!['Album', 'EP', 'Single'].includes(r.type)) continue;
  out.push(r);
}
out.sort((a, b) => b.buzz - a.buzz || b.dateRaw.localeCompare(a.dateRaw));
const releases = out.slice(0, 500);

const payload = {
  generated: new Date().toISOString(),
  total: out.length,
  sources: status,
  releases,
};
await mkdir(dirname(OUT), { recursive: true });
await writeFile(OUT, JSON.stringify(payload));

console.log(`Wrote ${releases.length} of ${out.length} releases`);
console.log(`  charting: ${releases.filter(r => r.rank).length}   in press: ${releases.filter(r => r.press.length).length}   with art: ${releases.filter(r => r.img).length}`);
for (const [k, v] of Object.entries(status)) console.log(`  ${v.ok ? 'ok ' : 'FAIL'} ${k}${v.ok ? ' ' + (v.count ?? '') : ' ' + v.error}`);
console.log('Top 15:');
releases.slice(0, 15).forEach(r => console.log(`  ${String(r.buzz).padStart(3)}  ${r.artist} - ${r.title} [${r.type}] rank:${r.rank ?? '-'} press:${r.press.map(p => p.outlet).join(',') || '-'}`));
