import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import worker, { ensureSchema, syncHistory, summary, verifySignature, readHistory, normalizeHistory, amountInAgorot, transactionTime, CAMPAIGN_START } from '../worker.mjs';
function database() {
  const sqlite=new DatabaseSync(':memory:');
  function prepare(sql,args=[]) {
    return {bind(...next){return prepare(sql,next);},
      async first(){return sqlite.prepare(sql).get(...args)??null;},
      async run(){return sqlite.prepare(sql).run(...args);}};
  }
  return {prepare,async batch(stmts){sqlite.exec('BEGIN');try{const r=[];for(const s of stmts)r.push(await s.run());sqlite.exec('COMMIT');return r;}catch(e){sqlite.exec('ROLLBACK');throw e;}},sqlite};
}
const row=(id,amount,time='06/12/2026 15:00:00',extra={})=>({TransactionId:String(id),Amount:String(amount),Currency:'1',Confirmation:'1234',TransactionTime:time,...extra});
const history=rows=>async()=>Response.json(rows);
const readyEnv=()=>({DONATIONS_DB:database(),NEDARIM_API_PASSWORD:'test-not-a-real-key'});
const unlock=env=>env.DONATIONS_DB.prepare('UPDATE donation_sync SET next_allowed=0').run();
async function signedRequest(body,secret='test-secret',timestamp=Math.floor(Date.now()/1000)) {
 const key=await crypto.subtle.importKey('raw',new TextEncoder().encode(secret),{name:'HMAC',hash:'SHA-256'},false,['sign']);
 const sig=await crypto.subtle.sign('HMAC',key,new TextEncoder().encode(timestamp+'.'+body));
 return new Request('https://example.com/api/donations/nedarim',{method:'POST',body,
 headers:{'X-Nedarim-Timestamp':String(timestamp),'X-Nedarim-Signature':'v1='+Buffer.from(sig).toString('hex')}});
}
test('raw bytes, Hebrew and whitespace are signed; tampering, missing signature and replay fail',async()=>{
 const body=' {"ClientName": "בדיקה"} ';
 const req=await signedRequest(body);
 assert.equal(await verifySignature(req,await req.clone().arrayBuffer(),'test-secret'),true);
 assert.equal(await verifySignature(req,new TextEncoder().encode(body.trim()).buffer,'test-secret'),false);
 assert.equal(await verifySignature(req,await req.clone().arrayBuffer(),'wrong'),false);
 assert.equal(await verifySignature(new Request('https://example.com'),new ArrayBuffer(0),'test-secret'),false);
 const stale=await signedRequest(body,'test-secret',Math.floor(Date.now()/1000)-301);
 assert.equal(await verifySignature(stale,await stale.arrayBuffer(),'test-secret'),false);
});
test('money and Israeli timestamps normalize without floating-point or timezone errors',()=>{
 assert.equal(amountInAgorot('18.29'),1829); assert.equal(amountInAgorot('-18.29'),-1829);
 for(const bad of ['','NaN','1.234','1e3','1,000']) assert.throws(()=>amountInAgorot(bad));
 assert.equal(transactionTime('06/12/2026 14:14:49'),CAMPAIGN_START);
 assert.equal(transactionTime('01/07/2026 14:00:00'),'2026-07-01T11:00:00.000Z');
 assert.throws(()=>transactionTime('31/02/2026 14:00:00'));
 assert.throws(()=>transactionTime('garbage'));
});
test('baseline stays intact; duplicate sync adds once, monthly payments add each actual charge',async()=>{
 const env=readyEnv();
 await syncHistory(env,history([row(1,15754,'01/12/2026 12:00:00'),row(2,180),row(3,180,undefined,{KevaId:'555'})]));
 assert.equal((await summary(env.DONATIONS_DB)).raised,16114);
 await unlock(env);
 await syncHistory(env,history([]));
 assert.equal((await summary(env.DONATIONS_DB)).raised,16114);
 assert.equal((await summary(env.DONATIONS_DB)).mode,'automatic');
});
test('refunds lower total; daily audit detects cancellation without rewriting opening amounts',async()=>{
 const env=readyEnv(); await syncHistory(env,history([row(1,100,'01/12/2026 12:00:00'),row(2,180)]));
 await unlock(env); await syncHistory(env,history([row(3,-50)]));
 assert.equal((await summary(env.DONATIONS_DB)).raised,15884);
 await env.DONATIONS_DB.prepare('UPDATE donation_sync SET next_allowed=0,next_audit=0').run();
 await syncHistory(env,history([row(1,0,'01/12/2026 12:00:00'),row(2,0),row(3,-50)]));
 assert.equal((await summary(env.DONATIONS_DB)).raised,15604);
});
test('unconfirmed charges and USD are excluded; refunds need no confirmation',()=>{
 const result=normalizeHistory([row(1,10,undefined,{Confirmation:''}),row(2,10,undefined,{Currency:'2'}),row(3,-5,undefined,{Confirmation:''})],CAMPAIGN_START);
 assert.deepEqual(result.map(r=>r.amount),[0,-500]);
});
test('database lease and rate gate suppress concurrent webhook and cron calls',async()=>{
 const env=readyEnv(); await ensureSchema(env.DONATIONS_DB);
 let calls=0; const fetcher=async()=>{calls++;return Response.json([]);};
 await syncHistory(env,fetcher); await syncHistory(env,fetcher);
 assert.equal(calls,1);
});
test('full pages continue from last ID and atomically save checkpoints',async()=>{
 const env=readyEnv(),cursors=[];
 await syncHistory(env,async url=>{
  const cursor=Number(url.searchParams.get('LastId')); cursors.push(cursor);
  return Response.json(cursor===0?Array.from({length:2000},(_,i)=>row(i+1,1)): [row(2001,2)]);
 });
 assert.deepEqual(cursors,[0,2000]);
 assert.equal((await summary(env.DONATIONS_DB)).raised,17756);
});
test('API errors preserve total/cursor and expose only a fixed diagnostic code',async()=>{
 const env=readyEnv(); await syncHistory(env,history([row(1,180)]));
 await unlock(env); await syncHistory(env,async()=>Response.json({Result:'Error',Message:'secret donor data'}));
 const data=await summary(env.DONATIONS_DB);
 assert.equal(data.raised,15934); assert.equal(data.syncStatus,'history_rejected');
 assert.equal(data.healthy,false); assert.ok(!JSON.stringify(data).includes('secret'));
 assert.equal((await env.DONATIONS_DB.prepare('SELECT cursor FROM donation_sync').first()).cursor,1);
});
test('invalid page rolls back rather than silently dropping transactions',async()=>{
 const env=readyEnv(); await syncHistory(env,history([row(1,180),row(2,'bad')]));
 assert.equal((await summary(env.DONATIONS_DB)).raised,15754);
 assert.equal((await env.DONATIONS_DB.prepare('SELECT COUNT(*) AS n FROM donation_ledger').first()).n,0);
});
test('unsigned webhook rejected before storage or work scheduling',async()=>{
 let scheduled=false;
 const req=new Request('https://example.com/api/donations/nedarim',{method:'POST',body:'{}'});
 const res=await worker.fetch(req,{NEDARIM_WEBHOOK_SECRET:'secret'},{waitUntil(){scheduled=true;}});
 assert.equal(res.status,401);assert.equal(scheduled,false);
});
test('signed test or recurring-creation webhook cannot directly add money',async()=>{
 const env={DONATIONS_DB:database(),NEDARIM_WEBHOOK_SECRET:'test-secret'};
 const waits=[];
 const req=await signedRequest(JSON.stringify({MosadNumber:'7019349',TransactionId:9999,Amount:1000000,Confirmation:'test'}));
 const res=await worker.fetch(req,env,{waitUntil(p){waits.push(p);}});
 await Promise.all(waits); await ensureSchema(env.DONATIONS_DB);
 assert.equal(res.status,200); assert.equal((await summary(env.DONATIONS_DB)).raised,15754);
 const wrong=await signedRequest('{"MosadNumber":"0000000"}');
 assert.equal((await worker.fetch(wrong,env,{waitUntil(){}})).status,400);
});

test('provider request uses compatible manual redirects and refuses redirect responses',async()=>{
 await assert.rejects(()=>readHistory({NEDARIM_API_PASSWORD:'test'},0,async(url,options)=>{
  assert.equal(options.redirect,'manual');
  return new Response(null,{status:302,headers:{Location:'https://example.com'}});
 }),/history_http/);
});
