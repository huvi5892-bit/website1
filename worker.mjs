// Only Nedarim's authenticated history can change the public total. Signed
// webhooks wake reconciliation; their amounts (including test data) are ignored.
export const CAMPAIGN_START = '2026-12-06T12:14:49.000Z';
export const BASELINE = 1575400; // integer agorot
export const GOAL = 20000000;
const MOSAD = '7019349';
const HISTORY = 'https://matara.pro/nedarimplus/Reports/Manage3.aspx';
const encoder = new TextEncoder();
const json = (body, status = 200) => Response.json(body, {
  status, headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' },
});

export async function ensureSchema(db) {
  await db.batch([
    db.prepare(`CREATE TABLE IF NOT EXISTS donation_sync (
      id INTEGER PRIMARY KEY CHECK(id=1), cursor INTEGER NOT NULL DEFAULT 0,
      auditing INTEGER NOT NULL DEFAULT 1, audit_cursor INTEGER NOT NULL DEFAULT 0,
      next_audit INTEGER NOT NULL DEFAULT 0, initialized INTEGER NOT NULL DEFAULT 0,
      next_allowed INTEGER NOT NULL DEFAULT 0, lock_until INTEGER NOT NULL DEFAULT 0,
      lock_token TEXT, last_success TEXT, last_error TEXT,
      campaign_start TEXT NOT NULL, baseline INTEGER NOT NULL, goal INTEGER NOT NULL)`),
    db.prepare(`CREATE TABLE IF NOT EXISTS donation_ledger (
      transaction_id INTEGER PRIMARY KEY, amount INTEGER NOT NULL,
      opening_amount INTEGER NOT NULL, occurred_at TEXT NOT NULL)`),
    db.prepare(`INSERT OR IGNORE INTO donation_sync(id,campaign_start,baseline,goal) VALUES(1,?,?,?)`)
      .bind(CAMPAIGN_START, BASELINE, GOAL),
  ]);
}

export function amountInAgorot(value) {
  const text = String(value ?? '').trim();
  if (!/^-?\d+(?:\.\d{1,2})?$/.test(text)) throw new Error('invalid_amount');
  const amount = Math.round(Number(text) * 100);
  if (!Number.isSafeInteger(amount) || Math.abs(amount) > 1e12) throw new Error('invalid_amount');
  return amount;
}

// Nedarim uses Israeli local timestamps. Never rely on the Worker's UTC locale.
export function transactionTime(value) {
  const text = String(value ?? '').trim();
  if (/^\d{4}-\d\d-\d\dT.*(?:Z|[+-]\d\d:\d\d)$/.test(text)) {
    const t = Date.parse(text);
    if (!Number.isFinite(t)) throw new Error('invalid_time');
    return new Date(t).toISOString();
  }
  let m = text.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})[ T](\d{1,2}):(\d{2})(?::(\d{2}))?$/);
  let y, mo, d, h, mi, s;
  if (m) [,d,mo,y,h,mi,s='0'] = m;
  else {
    m = text.match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{1,2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?$/);
    if (!m) throw new Error('invalid_time');
    [,y,mo,d,h,mi,s='0'] = m;
  }
  const parts = [y,mo,d,h,mi,s].map(Number);
  const desired = Date.UTC(parts[0],parts[1]-1,parts[2],parts[3],parts[4],parts[5]);
  const fmt = new Intl.DateTimeFormat('en-GB', { timeZone:'Asia/Jerusalem',
    year:'numeric', month:'2-digit', day:'2-digit', hour:'2-digit', minute:'2-digit', second:'2-digit', hourCycle:'h23' });
  let utc = desired;
  for (let i=0;i<3;i++) {
    const p = Object.fromEntries(fmt.formatToParts(new Date(utc)).map(x=>[x.type,x.value]));
    const local = Date.UTC(+p.year,+p.month-1,+p.day,+p.hour,+p.minute,+p.second);
    if (local === desired) {
      const actual = [p.year,p.month,p.day,p.hour,p.minute,p.second].map(Number);
      if (actual.some((v,j)=>v !== parts[j])) throw new Error('invalid_time');
      return new Date(utc).toISOString();
    }
    utc += desired-local;
  }
  throw new Error('invalid_time');
}

export function normalizeHistory(rows, start) {
  if (!Array.isArray(rows) || rows.length > 2000) throw new Error('history_format');
  const result = [];
  for (const row of rows) {
    const id = Number(row.TransactionId);
    if (!Number.isSafeInteger(id) || id <= 0) throw new Error('invalid_id');
    if (String(row.Currency) !== '1') continue; // no speculative FX conversion
    const occurredAt = transactionTime(row.TransactionTime);
    const amount = amountInAgorot(row.Amount);
    const confirmed = String(row.Confirmation ?? '').trim();
    // Zero includes cancellations; negative rows are documented refunds.
    const received = amount <= 0 || (confirmed && confirmed !== '0') ? amount : 0;
    result.push({ id, amount: received, opening: occurredAt < start ? received : 0, time: occurredAt });
  }
  return result;
}

export async function verifySignature(request, raw, secret, now = Date.now()) {
  if (!secret) return false;
  const timestamp = request.headers.get('X-Nedarim-Timestamp') || '';
  const signature = request.headers.get('X-Nedarim-Signature') || '';
  if (!/^\d{10}$/.test(timestamp) || !/^v1=[a-f0-9]{64}$/.test(signature)) return false;
  if (Math.abs(now / 1000 - Number(timestamp)) > 300) return false;
  const prefix = encoder.encode(timestamp + '.');
  const signed = new Uint8Array(prefix.length + raw.byteLength);
  signed.set(prefix); signed.set(new Uint8Array(raw), prefix.length);
  const bytes = Uint8Array.from(signature.slice(3).match(/../g), x => parseInt(x,16));
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret), {name:'HMAC',hash:'SHA-256'}, false, ['verify']);
  return crypto.subtle.verify('HMAC',key,bytes,signed);
}

export async function readHistory(env, cursor, fetcher = fetch) {
  const url = new URL(HISTORY);
  // Provider documents GET. Never log this URL, provider responses or exceptions:
  // they may contain credentials, donor details or card fragments.
  url.search = new URLSearchParams({Action:'GetHistoryJson',MosadId:MOSAD,
    ApiPassword:env.NEDARIM_API_PASSWORD,LastId:String(cursor),MaxId:'2000'}).toString();
  let response;
  try { response = await fetcher(url, {redirect:'manual',signal:AbortSignal.timeout(20000)}); }
  catch { throw new Error('history_unavailable'); }
  if (!response.ok) throw new Error('history_http');
  let rows;
  try { rows = await response.json(); } catch { throw new Error('history_format'); }
  if (!Array.isArray(rows)) throw new Error('history_rejected');
  if (rows.length > 2000) throw new Error('history_format');
  let previous = cursor;
  for (const row of rows) {
    const id = Number(row.TransactionId);
    if (!Number.isSafeInteger(id) || id <= previous) throw new Error('history_order');
    previous = id;
  }
  return rows;
}

const UPSERT = `INSERT INTO donation_ledger(transaction_id,amount,opening_amount,occurred_at)
 SELECT json_extract(value,'$.id'),json_extract(value,'$.amount'),
 json_extract(value,'$.opening'),json_extract(value,'$.time') FROM json_each(?) WHERE true
 ON CONFLICT(transaction_id) DO UPDATE SET amount=excluded.amount,occurred_at=excluded.occurred_at`;

export async function syncHistory(env, fetcher = fetch) {
  if (!env.NEDARIM_API_PASSWORD) return;
  const db = env.DONATIONS_DB;
  await ensureSchema(db);
  const now = Math.floor(Date.now()/1000), token = crypto.randomUUID();
  // Shared across cron, webhooks and isolates; at most 18 non-continuation calls/hour.
  const lock = await db.prepare(`UPDATE donation_sync SET lock_until=?,lock_token=?,next_allowed=?
    WHERE id=1 AND lock_until<=? AND next_allowed<=? RETURNING *`)
    .bind(now+180,token,now+205,now,now).first();
  if (!lock) return;
  try {
    let auditing = !!lock.auditing || now >= lock.next_audit;
    let cursor = auditing ? (lock.auditing ? lock.audit_cursor : 0) : lock.cursor;
    // Consecutive full pages qualify for Nedarim's continuation allowance.
    for (let page=0;page<5;page++) {
      const rows = await readHistory(env,cursor,fetcher);
      const normalized = normalizeHistory(rows,lock.campaign_start);
      const last = rows.length ? Number(rows.at(-1).TransactionId) : cursor;
      const complete = rows.length < 2000;
      await db.batch([
        db.prepare(UPSERT).bind(JSON.stringify(normalized)),
        db.prepare(`UPDATE donation_sync SET cursor=MAX(cursor,?),auditing=?,audit_cursor=?,
          initialized=CASE WHEN ? THEN 1 ELSE initialized END,
          next_audit=CASE WHEN ? THEN ? ELSE next_audit END,
          last_success=?,last_error=NULL WHERE id=1 AND lock_token=?`)
          .bind(last,auditing && !complete ? 1 : 0,auditing && !complete ? last : 0,
            complete ? 1 : 0,auditing && complete ? 1 : 0,now+86400,new Date().toISOString(),token),
      ]);
      if (complete) break;
      cursor = last;
    }
  } catch(error) {
    // Only allow known diagnostic codes; never persist exception messages/PII.
    const allowed = ['history_unavailable','history_http','history_format','history_rejected',
      'history_order','invalid_id','invalid_time','invalid_amount'];
    const code = allowed.includes(error.message) ? error.message : 'storage_error';
    await db.prepare('UPDATE donation_sync SET last_error=? WHERE id=1 AND lock_token=?').bind(code,token).run();
    console.error('donation_sync_failed',code);
  } finally {
    await db.prepare('UPDATE donation_sync SET lock_until=0,lock_token=NULL WHERE id=1 AND lock_token=?').bind(token).run();
  }
}

export async function summary(db) {
  const state = await db.prepare(`SELECT baseline,goal,initialized,last_success,last_error,
    baseline+COALESCE((SELECT SUM(amount-opening_amount) FROM donation_ledger),0) AS total
    FROM donation_sync WHERE id=1`).first();
  return {raised:(state.initialized ? state.total : state.baseline)/100,goal:state.goal/100,currency:'ILS',
    updatedAt:state.last_success,mode:state.initialized ? 'automatic' : 'initializing',
    syncStatus:state.last_error || (state.initialized ? 'ok' : 'initializing'),
    healthy:!!state.initialized && !state.last_error && Date.now()-Date.parse(state.last_success)<20*60*1000};
}

async function bodyLimited(request) {
  if (Number(request.headers.get('Content-Length'))>65536) throw new Error('body_size');
  const reader = request.body?.getReader();
  if (!reader) return new ArrayBuffer(0);
  let size=0; const chunks=[];
  while(true) {
    const {done,value}=await reader.read(); if(done) break;
    size+=value.length; if(size>65536) { await reader.cancel(); throw new Error('body_size'); }
    chunks.push(value);
  }
  const body=new Uint8Array(size); let offset=0;
  for(const chunk of chunks) { body.set(chunk,offset); offset+=chunk.length; }
  return body.buffer;
}

export default {
  async fetch(request, env, ctx) {
    const path = new URL(request.url).pathname;
    if (!path.startsWith('/api/donations')) return env.ASSETS.fetch(request);
    if (path === '/api/donations' && request.method === 'GET') {
      try {
        await ensureSchema(env.DONATIONS_DB);
        const data = await summary(env.DONATIONS_DB);
        // Bootstrap once, rate-limited in the database; later sync is cron/webhook only.
        if(data.mode==='initializing') ctx.waitUntil(syncHistory(env));
        return json(data);
      } catch { return json({error:'temporarily_unavailable'},503); }
    }
    if (path === '/api/donations/nedarim' && request.method === 'POST') {
      if(!env.NEDARIM_WEBHOOK_SECRET) return json({error:'not_configured'},503);
      let raw;
      try { raw=await bodyLimited(request); } catch { return json({error:'body_too_large'},413); }
      if(!await verifySignature(request,raw,env.NEDARIM_WEBHOOK_SECRET)) return json({error:'invalid_signature'},401);
      let payload;
      try { payload=JSON.parse(new TextDecoder().decode(raw)); } catch { return json({error:'invalid_json'},400); }
      if(!payload || typeof payload!=='object' || Array.isArray(payload)) return json({error:'invalid_payload'},400);
      if(String(payload.MosadNumber)!==MOSAD) return json({error:'wrong_institution'},400);
      // Even signed test events cannot create transactions. Real records come from history.
      ctx.waitUntil(syncHistory(env));
      return json({received:true});
    }
    return json({error:'not_found'},404);
  },
  async scheduled(event,env,ctx) { ctx.waitUntil(syncHistory(env)); },
};
