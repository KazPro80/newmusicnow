// KazPicks alerts Worker.
//
// It does one job: keep a list of people who asked for email alerts.
// The daily GitHub Action (scripts/send-alerts.mjs) does the matching and sending.
//
//   POST /subscribe     page -> sign up, or change your artist list (both need an email click)
//   GET  /confirm?t=    link in the confirmation email
//   GET  /unsubscribe?t=  shows a button; POST /unsubscribe?t= does it (one-click mail clients use POST)
//   GET  /export        admin only: confirmed subscribers, for the daily send
//   POST /mark-sent     admin only: remember what was emailed so nobody gets repeats
//
// Storage (KV namespace ALERTS):
//   sub:<email>   { email, artists, frequency, confirmed, since, sent[], unsubToken, pending }
//   tok:<token>   { email, kind }
//   rl:...        rate-limit counters

const DAY = 86400;

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, '') || '/';
    const cors = corsHeaders(request, env);

    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });

    try {
      if (path === '/health') return json({ ok: true }, 200, cors);
      if (path === '/apple-token' && request.method === 'GET') return await appleToken(request, env, cors);
      if (path === '/subscribe' && request.method === 'POST') return await subscribe(request, env, cors);
      if (path === '/confirm' && request.method === 'GET') return await confirm(url, env);
      if (path === '/unsubscribe') return await unsubscribe(request, url, env);
      if (path === '/export' && request.method === 'GET') return await exportSubs(request, env);
      if (path === '/mark-sent' && request.method === 'POST') return await markSent(request, env);
      return json({ error: 'Not found' }, 404, cors);
    } catch (e) {
      console.error('worker error:', e.message);
      return json({ error: 'Something went wrong. Try again in a minute.' }, 500, cors);
    }
  },
};

// ── helpers ──────────────────────────────────────────────────────────────────
function allowedOrigins(env) {
  return (env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);
}
function corsHeaders(request, env) {
  const origin = request.headers.get('Origin');
  const ok = origin && allowedOrigins(env).includes(origin);
  return {
    'Access-Control-Allow-Origin': ok ? origin : 'null',
    'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Vary': 'Origin',
  };
}
function json(data, status = 200, extra = {}) {
  return new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json', ...extra } });
}
function page(title, body, status = 200) {
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title>
<style>body{font-family:Georgia,serif;background:#f4ecd8;color:#20180f;display:flex;min-height:100vh;align-items:center;justify-content:center;margin:0;padding:24px}
.c{max-width:440px}h1{font-size:26px;margin:0 0 12px}p{line-height:1.5}button,a.b{display:inline-block;background:#b3401e;color:#fff;border:0;border-radius:999px;padding:11px 22px;font:inherit;cursor:pointer;text-decoration:none}</style></head>
<body><div class="c">${body}</div></body></html>`;
  return new Response(html, { status, headers: { 'Content-Type': 'text/html; charset=utf-8' } });
}
const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

function token() {
  const b = crypto.getRandomValues(new Uint8Array(24));
  return btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
const today = () => new Date().toISOString().slice(0, 10);
const validEmail = e => typeof e === 'string' && e.length <= 254 && /^[^\s@<>"']+@[^\s@<>"']+\.[^\s@<>"']{2,}$/.test(e);

async function rateLimit(env, key, max, ttl = 3600) {
  const k = `rl:${key}:${Math.floor(Date.now() / 1000 / ttl)}`;
  const n = parseInt((await env.ALERTS.get(k)) || '0', 10);
  if (n >= max) return false;
  await env.ALERTS.put(k, String(n + 1), { expirationTtl: ttl + 60 });
  return true;
}

function cleanArtists(list) {
  if (!Array.isArray(list)) return [];
  const out = [], seen = new Set();
  for (const a of list.slice(0, 500)) {
    const name = typeof a?.name === 'string' ? a.name.trim().slice(0, 120) : '';
    if (!name || seen.has(name.toLowerCase())) continue;
    seen.add(name.toLowerCase());
    out.push({
      name,
      appleId: Number.isInteger(a.appleId) ? a.appleId : null,
      mbid: typeof a.mbid === 'string' && /^[0-9a-f-]{36}$/i.test(a.mbid) ? a.mbid : null,
    });
  }
  return out;
}

// ── email ────────────────────────────────────────────────────────────────────
async function sendMail(env, { to, subject, html, text, headers }) {
  if (!env.RESEND_API_KEY) {
    // Local dev and tests: no key, so print instead of sending.
    console.log(`[dry-run email] to=${to} subject=${subject}\n${text}`);
    return { dry: true };
  }
  const r = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ from: env.FROM_ADDRESS, to, subject, html, text, headers }),
  });
  if (!r.ok) throw new Error(`Resend ${r.status}`);
  return r.json();
}

function confirmEmail(env, link, artists, frequency) {
  const names = artists.slice(0, 8).map(a => a.name).join(', ') + (artists.length > 8 ? `, and ${artists.length - 8} more` : '');
  const text = `Someone (hopefully you) asked KazPicks to email new releases by: ${names}.\n\nHow often: ${frequency}.\n\nTo start, confirm here:\n${link}\n\nIf this wasn't you, ignore this email and nothing will happen.`;
  const html = `<p style="font-family:Georgia,serif;font-size:16px;color:#20180f">Someone (hopefully you) asked KazPicks to email new releases by <b>${esc(names)}</b>.</p>
<p style="font-family:Georgia,serif;font-size:16px;color:#20180f">How often: ${esc(frequency)}.</p>
<p><a href="${esc(link)}" style="display:inline-block;background:#b3401e;color:#fff;padding:12px 24px;border-radius:999px;text-decoration:none;font-family:Georgia,serif">Confirm my alerts</a></p>
<p style="font-family:Georgia,serif;font-size:13px;color:#6e5a42">If this wasn't you, ignore this email and nothing will happen.</p>`;
  return { subject: 'Confirm your KazPicks alerts', text, html };
}

// ── Apple Music developer token ──────────────────────────────────────────────
// MusicKit needs a short-lived signed token (JWT, ES256). The private key never leaves the Worker.
const b64url = buf => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const b64urlText = str => b64url(new TextEncoder().encode(str));
let appleKey = null;
async function appleSigningKey(env) {
  if (appleKey) return appleKey;
  const pem = String(env.APPLE_PRIVATE_KEY || '').replace(/-----(BEGIN|END) PRIVATE KEY-----/g, '').replace(/\s+/g, '');
  const der = Uint8Array.from(atob(pem), c => c.charCodeAt(0));
  appleKey = await crypto.subtle.importKey('pkcs8', der, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  return appleKey;
}
async function appleToken(request, env, cors) {
  const origin = request.headers.get('Origin');
  if (!origin || !allowedOrigins(env).includes(origin)) return json({ error: 'Not allowed from this site.' }, 403, cors);
  if (!env.APPLE_PRIVATE_KEY || !env.APPLE_TEAM_ID || !env.APPLE_KEY_ID) return json({ error: 'Apple Music is not set up yet.' }, 503, cors);
  const ip = request.headers.get('CF-Connecting-IP') || 'local';
  if (!(await rateLimit(env, `at:${ip}`, 40))) return json({ error: 'Too many tries. Wait an hour.' }, 429, cors);
  const now = Math.floor(Date.now() / 1000);
  const head = b64urlText(JSON.stringify({ alg: 'ES256', kid: env.APPLE_KEY_ID, typ: 'JWT' }));
  const body = b64urlText(JSON.stringify({ iss: env.APPLE_TEAM_ID, iat: now, exp: now + 3600, origin: allowedOrigins(env) }));
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, await appleSigningKey(env), new TextEncoder().encode(`${head}.${body}`));
  return json({ token: `${head}.${body}.${b64url(sig)}` }, 200, { ...cors, 'Cache-Control': 'no-store' });
}

// ── routes ───────────────────────────────────────────────────────────────────
async function subscribe(request, env, cors) {
  const origin = request.headers.get('Origin');
  if (!origin || !allowedOrigins(env).includes(origin)) return json({ error: 'Not allowed from this site.' }, 403, cors);

  let body;
  try { body = await request.json(); } catch { return json({ error: 'Bad request.' }, 400, cors); }
  if (body.website) return json({ ok: true }, 200, cors);       // honeypot: bots fill this in

  const email = String(body.email || '').trim().toLowerCase();
  const frequency = body.frequency === 'weekly' ? 'weekly' : 'daily';
  const artists = cleanArtists(body.artists);
  if (!validEmail(email)) return json({ error: 'That email address doesn\'t look right.' }, 400, cors);
  if (!artists.length) return json({ error: 'Follow at least one artist first.' }, 400, cors);

  const ip = request.headers.get('CF-Connecting-IP') || 'local';
  if (!(await rateLimit(env, `ip:${ip}`, 8)) || !(await rateLimit(env, `em:${email}`, 3))) {
    return json({ error: 'Too many tries. Wait an hour and try again.' }, 429, cors);
  }

  const key = `sub:${email}`;
  const existing = JSON.parse((await env.ALERTS.get(key)) || 'null');
  const confirmToken = token();
  let sub;
  if (existing && existing.confirmed) {
    // Changing a confirmed list also needs an email click, so nobody can rewrite someone else's alerts.
    sub = { ...existing, pending: { artists, frequency, token: confirmToken } };
  } else {
    sub = { email, artists, frequency, confirmed: false, since: null, created: today(), sent: [],
      unsubToken: existing?.unsubToken || token(), pending: { artists, frequency, token: confirmToken } };
  }
  await env.ALERTS.put(key, JSON.stringify(sub));
  await env.ALERTS.put(`tok:${confirmToken}`, JSON.stringify({ email, kind: 'confirm' }), { expirationTtl: 7 * DAY });
  await env.ALERTS.put(`tok:${sub.unsubToken}`, JSON.stringify({ email, kind: 'unsub' }));

  const link = `${new URL(request.url).origin}/confirm?t=${confirmToken}`;
  await sendMail(env, { to: email, ...confirmEmail(env, link, artists, frequency) });
  // Same answer whether or not the address was already subscribed.
  return json({ ok: true, message: 'Check your email and click the link to confirm.' }, 200, cors);
}

async function confirm(url, env) {
  const t = url.searchParams.get('t') || '';
  const tok = JSON.parse((await env.ALERTS.get(`tok:${t}`)) || 'null');
  if (!tok || tok.kind !== 'confirm') return page('Link expired', '<h1>That link has expired</h1><p>Go back to the site and request alerts again.</p>', 410);
  const key = `sub:${tok.email}`;
  const sub = JSON.parse((await env.ALERTS.get(key)) || 'null');
  if (!sub || !sub.pending || sub.pending.token !== t) return page('Link expired', '<h1>That link has expired</h1><p>Go back to the site and request alerts again.</p>', 410);

  sub.artists = sub.pending.artists;
  sub.frequency = sub.pending.frequency;
  sub.pending = null;
  if (!sub.confirmed) { sub.confirmed = true; sub.since = today(); }
  await env.ALERTS.put(key, JSON.stringify(sub));
  await env.ALERTS.delete(`tok:${t}`);
  const site = env.SITE_URL || '/';
  return page('Alerts confirmed',
    `<h1>You're set</h1><p>We'll email you when artists you follow (${sub.artists.length}) release something. Every email has an unsubscribe link.</p><p><a class="b" href="${esc(site)}">Back to KazPicks</a></p>`);
}

async function unsubscribe(request, url, env) {
  const t = url.searchParams.get('t') || '';
  const tok = JSON.parse((await env.ALERTS.get(`tok:${t}`)) || 'null');
  if (!tok || tok.kind !== 'unsub') return page('Not found', '<h1>Link not recognised</h1><p>You may already be unsubscribed.</p>', 404);

  if (request.method === 'POST') {
    await env.ALERTS.delete(`sub:${tok.email}`);
    await env.ALERTS.delete(`tok:${t}`);
    if ((request.headers.get('Content-Type') || '').includes('x-www-form-urlencoded') && url.searchParams.get('page') === '1') {
      return page('Unsubscribed', '<h1>You\'re unsubscribed</h1><p>No more emails. You can sign up again any time from the site.</p>');
    }
    return new Response('ok');
  }
  // GET only shows a button. Mail scanners fetch links automatically, and that shouldn't unsubscribe anyone.
  return page('Unsubscribe', `<h1>Unsubscribe?</h1><p>This stops all KazPicks emails to ${esc(tok.email.replace(/^(.).*(@.*)$/, '$1***$2'))}.</p>
<form method="post" action="?t=${esc(t)}&page=1"><button>Unsubscribe</button></form>`);
}

function isAdmin(request, env) {
  const h = request.headers.get('Authorization') || '';
  return env.ADMIN_TOKEN && h === `Bearer ${env.ADMIN_TOKEN}`;
}

async function exportSubs(request, env) {
  if (!isAdmin(request, env)) return json({ error: 'Unauthorized' }, 401);
  const origin = new URL(request.url).origin;
  const subs = [];
  let cursor;
  do {
    const page = await env.ALERTS.list({ prefix: 'sub:', cursor });
    for (const k of page.keys) {
      const s = JSON.parse((await env.ALERTS.get(k.name)) || 'null');
      if (!s || !s.confirmed) continue;
      subs.push({ email: s.email, artists: s.artists, frequency: s.frequency, since: s.since,
        sent: s.sent || [], unsubUrl: `${origin}/unsubscribe?t=${s.unsubToken}` });
    }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  return json({ subs });
}

async function markSent(request, env) {
  if (!isAdmin(request, env)) return json({ error: 'Unauthorized' }, 401);
  const list = await request.json();
  let n = 0;
  for (const { email, keys } of Array.isArray(list) ? list : []) {
    const k = `sub:${email}`;
    const s = JSON.parse((await env.ALERTS.get(k)) || 'null');
    if (!s) continue;
    s.sent = [...new Set([...(s.sent || []), ...keys])].slice(-400);
    s.lastSent = today();
    await env.ALERTS.put(k, JSON.stringify(s));
    n++;
  }
  return json({ ok: true, updated: n });
}
