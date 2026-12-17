// Opello tester-registration API.
// POST /api/tester        — public form endpoint (opello.co.uk/tester)
// GET  /ops/early-access  — passcode-gated tester list + CSV (ops hand-off to Algbra)
// GET  /health            — Render health check
import http from 'node:http';
import pg from 'pg';

const PORT = Number(process.env.PORT ?? 3000);
const ZAP_URL = process.env.TESTER_ZAP_URL ?? 'https://hooks.zapier.com/hooks/catch/28517696/4r25cjh/';
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[a-z]{2,}$/i;
const ALLOWED_ORIGINS = new Set(['https://opello.co.uk', 'https://www.opello.co.uk']);

const pool = new pg.Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false },
  max: 3,
});

let schemaReady = null;
function ensureSchema() {
  schemaReady ??= pool.query(`create table if not exists opello_testers (
    id serial primary key,
    name text not null,
    email text not null unique,
    platform text,
    device_make_model text,
    identifier_type text,
    identifier text,
    willing_feedback boolean,
    created_at timestamptz not null default now()
  )`).then(() => undefined).catch((err) => { schemaReady = null; throw err; });
  return schemaReady;
}

// ---- rate limit: 10 submits / 15 min per IP ----
const hits = new Map();
const LIMIT = 10, WINDOW = 15 * 60 * 1000;
function limited(ip) {
  const now = Date.now();
  const list = (hits.get(ip) ?? []).filter((t) => now - t < WINDOW);
  if (list.length >= LIMIT) { hits.set(ip, list); return true; }
  list.push(now); hits.set(ip, list); return false;
}

function corsHeaders(req) {
  const origin = req.headers.origin;
  if (origin && ALLOWED_ORIGINS.has(origin)) {
    return {
      'access-control-allow-origin': origin,
      'access-control-allow-methods': 'POST, OPTIONS',
      'access-control-allow-headers': 'content-type',
      vary: 'origin',
    };
  }
  return {};
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let buf = '';
    req.on('data', (c) => { buf += c; if (buf.length > 64 * 1024) req.destroy(); });
    req.on('end', () => resolve(buf));
    req.on('error', reject);
  });
}

function parseBody(req, raw) {
  const ct = String(req.headers['content-type'] ?? '');
  if (ct.includes('application/x-www-form-urlencoded')) {
    return Object.fromEntries(new URLSearchParams(raw));
  }
  return JSON.parse(raw || '{}');
}

const esc = (v) => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

async function handleTester(req, res) {
  const json = (status, body) => {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...corsHeaders(req) });
    res.end(JSON.stringify(body));
  };

  const ip = String(req.headers['cf-connecting-ip'] ?? req.headers['x-forwarded-for'] ?? req.socket.remoteAddress ?? '').split(',')[0].trim();
  if (limited(ip)) { json(429, { ok: false, error: 'Too many attempts. Try again shortly.' }); return; }

  let data = {};
  try { data = parseBody(req, await readBody(req)); }
  catch { json(400, { ok: false, error: 'Could not read that submission.' }); return; }

  const name = String(data.name ?? '').trim().slice(0, 200);
  const email = String(data.email ?? '').trim().slice(0, 254).toLowerCase();
  const platform = String(data.platform ?? '').trim().slice(0, 20);
  const device = String(data.device_make_model ?? '').trim().slice(0, 200);
  const identifierType = String(data.identifier_type ?? '').trim().slice(0, 20);
  const identifier = String(data.identifier ?? '').trim().slice(0, 200);
  const willing = data.willing_feedback === true || data.willing_feedback === 'true';

  if (!name) { json(400, { ok: false, error: 'Name is required.' }); return; }
  if (!EMAIL_RE.test(email)) { json(400, { ok: false, error: 'That email address does not look right.' }); return; }
  if (!identifier) { json(400, { ok: false, error: 'Device identifier is required.' }); return; }

  try {
    await ensureSchema();
    // Upsert on email: a re-registration refreshes device details but keeps the
    // original row and its created_at history.
    const { rows } = await pool.query(
      `insert into opello_testers (name, email, platform, device_make_model, identifier_type, identifier, willing_feedback)
       values ($1, $2, $3, $4, $5, $6, $7)
       on conflict (email) do update set
         name = excluded.name,
         platform = excluded.platform,
         device_make_model = excluded.device_make_model,
         identifier_type = excluded.identifier_type,
         identifier = excluded.identifier,
         willing_feedback = excluded.willing_feedback
       returning id, (xmax = 0) as inserted`,
      [name, email, platform || null, device || null, identifierType || null, identifier, willing]
    );
    const isNew = Boolean(rows[0]?.inserted);
    console.log(`[tester] ${isNew ? 'new' : 'updated'} tester #${rows[0]?.id}: ${name} <${email}> ${platform} ${identifierType}`);
    // Ops Zapier hook: push each submission with full details.
    // Fire-and-forget — never blocks or fails the registration.
    fetch(ZAP_URL, {
      method: 'post',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name, email,
        platform: platform || null,
        device_make_model: device || null,
        identifier_type: identifierType || null,
        identifier,
        willing_feedback: willing,
        is_new_tester: isNew,
        registered_at: new Date().toISOString(),
      }),
    }).catch((e) => console.error('[tester] zapier forward failed', e));
    json(200, { ok: true });
  } catch (err) {
    console.error('[tester] failed', err);
    json(500, { ok: false, error: 'Could not save that right now.' });
  }
}

// ---- ops view ----
function opsAuthed(url) {
  const given = String(url.searchParams.get('pc') ?? '').trim();
  const expected = String(process.env.OPS_PASSCODE ?? '').trim();
  if (!expected || given.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= given.charCodeAt(i) ^ expected.charCodeAt(i);
  return diff === 0;
}

const csvCell = (v) => { const s = v == null ? '' : String(v); return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
const fmt = (v) => (v instanceof Date ? v.toISOString().replace('T', ' ').slice(0, 16) + ' UTC' : v == null ? '' : String(v));

async function testerRows() {
  await ensureSchema();
  const { rows } = await pool.query('select id, name, email, platform, device_make_model, identifier_type, identifier, willing_feedback, created_at from opello_testers order by id desc');
  return rows;
}

async function opsCsv(res) {
  const rows = await testerRows();
  const header = 'id,name,email,platform,device_make_model,identifier_type,identifier,willing_feedback,created_at';
  const lines = rows.map((r) => [r.id, r.name, r.email, r.platform, r.device_make_model, r.identifier_type, r.identifier, r.willing_feedback, fmt(r.created_at)].map(csvCell).join(','));
  res.writeHead(200, {
    'content-type': 'text/csv; charset=utf-8',
    'content-disposition': `attachment; filename="opello-testers-${new Date().toISOString().slice(0, 10)}.csv"`,
    'cache-control': 'no-store', 'x-robots-tag': 'noindex, nofollow',
  });
  res.end('﻿' + header + '\n' + lines.join('\n') + (lines.length ? '\n' : ''));
}

function opsLoginPage(wrong) {
  return `<!doctype html><html lang="en-GB"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow"><title>Early Access · Opello</title>
<style>body{margin:0;min-height:100svh;display:grid;place-items:center;background:#001431;color:#e9e4e0;font-family:'Nimbus Sans','Helvetica Neue',Helvetica,Arial,sans-serif}
.card{background:rgba(233,228,224,.05);border:1px solid rgba(233,228,224,.14);border-radius:18px;padding:36px 32px;max-width:340px;width:calc(100% - 40px)}
h1{font-size:1.35rem;letter-spacing:-0.01em;margin:0 0 6px}.eyebrow{font-size:11px;letter-spacing:.2em;text-transform:uppercase;color:rgba(233,228,224,.6);margin:0 0 18px}
label{display:block;font-size:13px;margin:0 0 8px;color:rgba(233,228,224,.75)}
input{width:100%;box-sizing:border-box;background:rgba(0,0,0,.25);border:1px solid rgba(233,228,224,.25);border-radius:10px;color:#e9e4e0;font:inherit;padding:11px 12px;outline:none}input:focus{border-color:#f58851}
button{margin-top:14px;width:100%;background:#f58851;color:#001431;border:0;border-radius:999px;font:inherit;font-weight:500;padding:12px;cursor:pointer}button:hover{filter:brightness(1.06)}
.err{color:#f3a183;font-size:13px;margin:12px 0 0}</style></head><body>
<form class="card" method="get" action="/ops/early-access"><div>
<p class="eyebrow">Opello · Ops</p><h1>Early Access</h1>
<label for="pc">Passcode</label><input id="pc" name="pc" type="password" autocomplete="off" autofocus>
${wrong ? '<p class="err">That passcode is not right. Try again.</p>' : ''}
<button type="submit">Open</button></div></form></body></html>`;
}

async function opsPage(res) {
  const rows = await testerRows();
  const pc = encodeURIComponent(process.env.OPS_PASSCODE ?? '');
  const body = `<!doctype html><html lang="en-GB"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow"><title>Early Access · Opello</title>
<style>body{margin:0;background:#001431;color:#e9e4e0;font-family:'Nimbus Sans','Helvetica Neue',Helvetica,Arial,sans-serif;padding:32px 20px 64px}
.wrap{max-width:1080px;margin:0 auto}.eyebrow{font-size:11px;letter-spacing:.2em;text-transform:uppercase;color:rgba(233,228,224,.6);margin:0 0 8px}
h1{font-size:1.6rem;letter-spacing:-0.01em;margin:0 0 4px}.sub{color:rgba(233,228,224,.6);font-size:14px;margin:0 0 22px}
.bar{display:flex;align-items:center;gap:14px;flex-wrap:wrap;margin:0 0 18px}.count{font-size:13px;color:rgba(233,228,224,.65)}
.btn{display:inline-block;background:#f58851;color:#001431;border-radius:999px;padding:9px 18px;font-size:13px;letter-spacing:.08em;text-transform:uppercase;text-decoration:none;font-weight:500}.btn:hover{filter:brightness(1.06)}
.twrap{overflow-x:auto;border:1px solid rgba(233,228,224,.14);border-radius:14px}
table{border-collapse:collapse;width:100%;font-size:13.5px;min-width:820px}th{position:sticky;top:0;text-align:left;font-size:11px;letter-spacing:.12em;text-transform:uppercase;color:rgba(233,228,224,.55);background:#04203a;padding:12px 14px;border-bottom:1px solid rgba(233,228,224,.14)}
td{padding:11px 14px;border-bottom:1px solid rgba(233,228,224,.08);vertical-align:top}tr:last-child td{border-bottom:0}
td.mono{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px}.pill{display:inline-block;border-radius:999px;padding:2px 10px;font-size:11.5px;border:1px solid rgba(233,228,224,.25)}
.pill.yes{color:#f58851;border-color:rgba(245,136,81,.5)}.empty{padding:28px 14px;color:rgba(233,228,224,.6)}</style></head><body><div class="wrap">
<p class="eyebrow">Opello · Ops</p><h1>Early Access</h1>
<p class="sub">Registered testers, newest first. Ready to hand to Algbra.</p>
<div class="bar"><span class="count">${rows.length} tester${rows.length === 1 ? '' : 's'}</span><a class="btn" href="/ops/early-access/csv?pc=${pc}">Download CSV</a></div>
<div class="twrap"><table><thead><tr><th>#</th><th>Name</th><th>Email</th><th>Platform</th><th>Device</th><th>Identifier</th><th>Feedback</th><th>Registered</th></tr></thead><tbody>
${rows.length === 0 ? '<tr><td class="empty" colspan="8">No testers registered yet.</td></tr>' : ''}
${rows.map((r) => `<tr><td>${r.id}</td><td>${esc(r.name)}</td><td>${esc(r.email)}</td><td><span class="pill">${esc(r.platform)}</span></td><td>${esc(r.device_make_model)}</td><td class="mono">${esc(r.identifier_type)}<br>${esc(r.identifier)}</td><td><span class="pill ${r.willing_feedback ? 'yes' : ''}">${r.willing_feedback ? 'Yes' : 'No'}</span></td><td>${esc(fmt(r.created_at))}</td></tr>`).join('\n')}
</tbody></table></div></div></body></html>`;
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-robots-tag': 'noindex, nofollow' });
  res.end(body);
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const path = url.pathname;
    const method = req.method ?? 'GET';

    if (path === '/health') { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('ok'); return; }

    if (method === 'OPTIONS' && path === '/api/tester') {
      res.writeHead(204, { ...corsHeaders(req), 'cache-control': 'no-store' }); res.end(); return;
    }
    if (method === 'POST' && (path === '/api/tester' || path === '/api/tester/')) { await handleTester(req, res); return; }

    if (method === 'GET' && (path === '/ops/early-access' || path === '/ops/early-access/')) {
      if (!opsAuthed(url)) {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-robots-tag': 'noindex, nofollow' });
        res.end(opsLoginPage(!!url.searchParams.get('pc'))); return;
      }
      await opsPage(res); return;
    }
    if (method === 'GET' && path === '/ops/early-access/csv') {
      if (!opsAuthed(url)) { res.writeHead(403, { 'content-type': 'text/plain' }); res.end('Forbidden'); return; }
      await opsCsv(res); return;
    }

    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: 'Not found' }));
  } catch (err) {
    console.error('[server] error', err);
    if (!res.headersSent) res.writeHead(500);
    res.end();
  }
});

server.listen(PORT, () => console.log(`tester-api listening on :${PORT}`));
