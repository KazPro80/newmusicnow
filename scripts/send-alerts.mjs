// Emails subscribers about new releases by the artists they follow.
// Runs after scripts/build-data.mjs in the daily GitHub Action.
//
// Needs (as GitHub secrets / env):
//   ALERTS_URL       the Worker's address
//   ADMIN_TOKEN      same value as the Worker's ADMIN_TOKEN secret
//   RESEND_API_KEY   from resend.com
//   FROM_ADDRESS     e.g. "KazPicks <alerts@yourdomain.com>"
//   FOOTER_ADDRESS   a mailing address or contact line (legally required in the footer)
// Optional: SITE_URL, DRY_RUN=1 (print counts, send nothing), MAX_EMAILS (default 90 = Resend free tier)
//
// Public repo: workflow logs are public. This script prints counts only, never addresses.

import { readFile } from 'node:fs/promises';

const { ALERTS_URL, ADMIN_TOKEN, RESEND_API_KEY, FROM_ADDRESS, FOOTER_ADDRESS } = process.env;
const SITE_URL = process.env.SITE_URL || 'https://kazpro80.github.io/newmusicnow/';
const DRY = !!process.env.DRY_RUN;
const MAX_EMAILS = parseInt(process.env.MAX_EMAILS || '90', 10);
const DAY = 86400000;
const NOW = Date.now();
const TODAY = new Date().toISOString().slice(0, 10);

if (!ALERTS_URL || !ADMIN_TOKEN) { console.log('Alerts not configured. Skipping.'); process.exit(0); }
if (!DRY && (!RESEND_API_KEY || !FROM_ADDRESS || !FOOTER_ADDRESS)) {
  console.log('Missing RESEND_API_KEY, FROM_ADDRESS or FOOTER_ADDRESS. Skipping (nothing sent).');
  process.exit(0);
}

const norm = s => (s || '').toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '')
  .replace(/['’`]/g, '').replace(/&/g, 'and').replace(/[^a-z0-9]+/g, ' ').trim();
const relKey = r => norm(r.artist) + '|' + norm(r.title);
const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const sleep = ms => new Promise(r => setTimeout(r, ms));
const daysAgo = d => Math.floor((NOW - Date.parse(d + 'T00:00:00Z')) / DAY);

async function admin(path, opts = {}) {
  const r = await fetch(ALERTS_URL.replace(/\/+$/, '') + path, {
    ...opts, headers: { Authorization: `Bearer ${ADMIN_TOKEN}`, 'Content-Type': 'application/json' } });
  if (!r.ok) throw new Error(`${path} -> HTTP ${r.status}`);
  return r.json();
}

// ── Apple lookups (one per unique followed artist, cached for this run) ──────
const appleCache = new Map();
let lookups = 0;
async function appleReleases(appleId) {
  if (appleCache.has(appleId)) return appleCache.get(appleId);
  let items = [];
  if (lookups < 200) {
    lookups++;
    try {
      const r = await fetch(`https://itunes.apple.com/lookup?id=${appleId}&entity=album&limit=50`, { signal: AbortSignal.timeout(20000) });
      if (r.ok) {
        const d = await r.json();
        items = (d.results || []).filter(x => x.wrapperType === 'collection').map(x => {
          const raw = x.collectionName || '';
          let title = raw, type = 'Album';
          if (/\s-\s*single$/i.test(raw)) { title = raw.replace(/\s*-\s*single$/i, ''); type = 'Single'; }
          else if (/\s-\s*ep$/i.test(raw)) { title = raw.replace(/\s*-\s*ep$/i, ''); type = 'EP'; }
          return { title, artist: x.artistName, type, dateRaw: (x.releaseDate || '').slice(0, 10),
            img: (x.artworkUrl100 || '').replace('100x100bb', '300x300bb'), url: x.collectionViewUrl };
        });
      }
    } catch {}
    await sleep(3200);   // Apple allows roughly 20 requests a minute
  }
  appleCache.set(appleId, items);
  return items;
}

// ── build one subscriber's list ──────────────────────────────────────────────
function nameMatches(creditNorm, nameNorm) {
  if (creditNorm === nameNorm) return true;
  return nameNorm.length >= 4 && (' ' + creditNorm + ' ').includes(' ' + nameNorm + ' ');
}

async function newForSubscriber(sub, releases) {
  const names = sub.artists.map(a => norm(a.name));
  const mbids = new Set(sub.artists.map(a => a.mbid).filter(Boolean));
  const found = new Map();   // relKey -> release

  const add = r => {
    if (!r.dateRaw || r.dateRaw > new Date(NOW + DAY).toISOString().slice(0, 10)) return;   // not out yet
    if (daysAgo(r.dateRaw) > 30) return;                                                      // alerts cover 30 days at most
    if (sub.since && r.dateRaw < new Date(Date.parse(sub.since) - 2 * DAY).toISOString().slice(0, 10)) return;   // no backlog dump on sign-up
    const k = relKey(r);
    if (!found.has(k)) found.set(k, r);
  };

  for (const r of releases) {
    const c = norm(r.artist);
    if ((r.artistIds || []).some(id => mbids.has(id)) || names.some(n => nameMatches(c, n))) add(r);
  }
  for (const a of sub.artists) {
    if (a.appleId) for (const r of await appleReleases(a.appleId)) add(r);
  }
  const sent = new Set(sub.sent || []);
  return [...found.values()].filter(r => !sent.has(relKey(r))).sort((a, b) => b.dateRaw.localeCompare(a.dateRaw));
}

// ── email ────────────────────────────────────────────────────────────────────
function buildEmail(sub, list) {
  const n = list.length;
  const subject = n === 1 ? `New from ${list[0].artist}: ${list[0].title}` : `${n} new releases from artists you follow`;
  const label = r => `${r.type} · ${r.dateRaw}`;
  const text = list.map(r => `${r.artist}: ${r.title} (${label(r)})${r.url ? '\n' + r.url : ''}`).join('\n\n')
    + `\n\n--\nYou get this because you asked for alerts at ${SITE_URL}\nUnsubscribe: ${sub.unsubUrl}\n${FOOTER_ADDRESS || ''}`;
  const rows = list.map(r => `<tr>
    <td style="padding:10px 14px 10px 0;vertical-align:top">${r.img ? `<img src="${esc(r.img)}" width="72" height="72" alt="" style="border-radius:4px;display:block">` : ''}</td>
    <td style="padding:10px 0;vertical-align:top;font-family:Georgia,serif;color:#20180f">
      <div style="font-size:17px;font-weight:bold">${esc(r.title)}</div>
      <div style="font-size:15px;font-style:italic">${esc(r.artist)}</div>
      <div style="font-size:12px;color:#6e5a42;margin-top:3px">${esc(label(r))}${r.url ? ` · <a href="${esc(r.url)}" style="color:#b3401e">Listen</a>` : ''}</div>
    </td></tr>`).join('');
  const html = `<div style="background:#f4ecd8;padding:24px"><div style="max-width:520px;margin:0 auto">
    <div style="font-family:Georgia,serif;font-size:22px;font-weight:bold;color:#20180f;margin-bottom:4px">KazPicks</div>
    <div style="font-family:Georgia,serif;font-size:14px;color:#6e5a42;margin-bottom:14px">${n === 1 ? 'A new release' : n + ' new releases'} from artists you follow</div>
    <table role="presentation" cellspacing="0" cellpadding="0" style="width:100%;border-top:1px solid #20180f">${rows}</table>
    <p style="font-family:Georgia,serif;font-size:12px;color:#6e5a42;margin-top:22px;line-height:1.5">
      You get this because you asked for alerts at <a href="${esc(SITE_URL)}" style="color:#6e5a42">${esc(SITE_URL)}</a>.
      <a href="${esc(sub.unsubUrl)}" style="color:#6e5a42">Unsubscribe</a><br>${esc(FOOTER_ADDRESS || '')}</p>
  </div></div>`;
  return { subject, text, html };
}

async function send(to, { subject, text, html }, unsubUrl) {
  const r = await fetch(process.env.RESEND_URL || 'https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${RESEND_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ from: FROM_ADDRESS, to, subject, text, html,
      headers: { 'List-Unsubscribe': `<${unsubUrl}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' } }),
  });
  if (!r.ok) throw new Error(`Resend HTTP ${r.status}`);
}

// ── run ──────────────────────────────────────────────────────────────────────
const { releases } = JSON.parse(await readFile(new URL('../data/releases.json', import.meta.url), 'utf8'));
const { subs } = await admin('/export');
const isFriday = new Date().getUTCDay() === 5;

let due = 0, withNew = 0, sentCount = 0, failed = 0;
const marks = [];
for (const sub of subs) {
  if (sub.frequency === 'weekly' && !isFriday) continue;
  due++;
  const list = await newForSubscriber(sub, releases);
  if (!list.length) continue;
  withNew++;
  if (DRY) continue;
  if (sentCount >= MAX_EMAILS) { console.warn(`Hit MAX_EMAILS (${MAX_EMAILS}); the rest go out tomorrow.`); break; }
  try {
    await send(sub.email, buildEmail(sub, list), sub.unsubUrl);
    marks.push({ email: sub.email, keys: list.map(relKey) });
    sentCount++;
    await sleep(600);   // Resend's rate limit is about 2 requests a second
  } catch (e) { failed++; console.warn('send failed:', e.message); }
}
if (marks.length) await admin('/mark-sent', { method: 'POST', body: JSON.stringify(marks) });

console.log(`Alerts ${DRY ? '(dry run) ' : ''}${TODAY}: ${subs.length} subscribers, ${due} due today, ${withNew} with new releases, ${sentCount} sent, ${failed} failed, ${lookups} Apple lookups`);
