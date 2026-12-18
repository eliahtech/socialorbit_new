// The live-session lifecycle (create, details, end, relay events, cleanup) against an in-memory database that rejects
// unknown columns, with provider and relay HTTP calls mocked.
import test from 'node:test';import assert from 'node:assert/strict';
import {fakeDb} from './helpers/fakeDb.mjs';

const HEX='ab'.repeat(32);
process.env.ENCRYPTION_KEY_HEX=HEX;process.env.RELAY_URL='https://relay.example.com';process.env.RELAY_API_TOKEN='t'.repeat(40);process.env.RELAY_INGEST_URL='rtmp://live.example.com/live';process.env.RELAY_WEBHOOK_SECRET='w'.repeat(40);
const {createLiveSession,getLiveSession,endLiveSession,applyRelayEvent,expireStaleLiveSessions}=await import('../apps/api/src/services/live.ts');
const {encryptToken,decryptToken,requireEncryptionKey}=await import('../packages/core/src/security.ts');
const KEY=requireEncryptionKey(HEX);
const realFetch=globalThis.fetch;test.afterEach(()=>{globalThis.fetch=realFetch});

const W='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',OTHER_W='bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',U='cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const schema={
  live_sessions:['id','workspace_id','created_by','title','description','privacy','status','ingest_key_ciphertext','error','created_at','started_at','ended_at'],
  live_destinations:['id','session_id','workspace_id','provider','account_id','status','rtmp_url_ciphertext','external_id','watch_url','error','created_at'],
  social_accounts:['id','workspace_id','provider','provider_account_id','display_name','status','granted_scopes'],
  oauth_credentials:['account_id','access_token_ciphertext','refresh_token_ciphertext','expires_at']};
const hooks={beforeInsert(table,row,tables){
  if(table==='live_sessions'&&['ready','live','ending'].includes(row.status)&&tables.live_sessions.some(s=>s.workspace_id===row.workspace_id&&['ready','live','ending'].includes(s.status)))return {code:'23505',message:'duplicate key (one active session per workspace)'};
  if(table==='live_destinations'&&tables.live_destinations.some(d=>d.session_id===row.session_id&&d.provider===row.provider))return {code:'23505',message:'duplicate destination'};
  return null;}};
const YT_SCOPES=['https://www.googleapis.com/auth/youtube.force-ssl'],FB_SCOPES=['pages_show_list','publish_video'];
const accounts=(over={})=>[
  {id:'yt-acc',workspace_id:W,provider:'youtube',provider_account_id:'UC123',display_name:'My Channel',status:'connected',granted_scopes:YT_SCOPES,...over.yt},
  {id:'fb-acc',workspace_id:W,provider:'facebook',provider_account_id:'PAGE9',display_name:'My Page',status:'connected',granted_scopes:FB_SCOPES,...over.fb},
  {id:'other-acc',workspace_id:OTHER_W,provider:'youtube',provider_account_id:'UC999',display_name:'Not mine',status:'connected',granted_scopes:YT_SCOPES}];
const creds=()=>['yt-acc','fb-acc','other-acc'].map(id=>({account_id:id,access_token_ciphertext:encryptToken('access-token-'+id,KEY),refresh_token_ciphertext:null,expires_at:new Date(Date.now()+3600e3).toISOString()}));

function world(opts={}){
  const db=fakeDb(schema,{social_accounts:accounts(opts),oauth_credentials:creds(),live_sessions:opts.sessions||[],live_destinations:opts.dests||[]},hooks);
  const calls=[];let relayBody=null;
  globalThis.fetch=async(url,init={})=>{
    url=String(url);calls.push({url,method:init.method||'GET',body:init.body});
    const j=(s,b)=>new Response(JSON.stringify(b),{status:s,headers:{'content-type':'application/json'}});
    if(url.includes('googleapis.com/youtube')){
      if(opts.ytError)return j(403,{error:{errors:[{reason:opts.ytError}]}});
      if(url.includes('/liveStreams?'))return j(200,{id:'s1',cdn:{ingestionInfo:{ingestionAddress:'rtmp://a.rtmp.youtube.com/live2',streamName:'yt-stream-key-1'}}});
      if(url.includes('/liveBroadcasts?'))return j(200,{id:'yt-b1'});
      return j(200,{});
    }
    if(url.includes('graph.facebook.com')){
      if(opts.fbError)return j(400,{error:{code:200}});
      if(url.endsWith('/live_videos'))return j(200,{id:'fb-live-1',secure_stream_url:'rtmps://live-api-s.facebook.com:443/rtmp/FB-key-1?s_bl=1&s_hmac=abc'});
      return j(200,{success:true});
    }
    if(url.startsWith('https://relay.example.com')){
      if(opts.relayDown)throw new TypeError('fetch failed');
      if((init.method||'GET')==='POST'){relayBody=JSON.parse(init.body);return j(201,{id:relayBody.id})}
      return j(200,{ok:true});
    }
    throw Error('unexpected fetch '+url);
  };
  return {db,calls,relayBody:()=>relayBody,count:(re,method)=>calls.filter(c=>re.test(c.url)&&(!method||c.method===method)).length};
}
const base=(over={})=>({workspaceId:W,userId:U,input:{title:'Friday show',description:'Hello',privacy:'public',...over}});
const all={youtubeAccountId:'yt-acc',facebookAccountId:'fb-acc',tiktok:{serverUrl:'rtmp://push-rtmp-l6.tiktokcdn.com/game',streamKey:'stream-1234567890?expire=1&sign=a1'}};

test('create: prepares every platform, stores secrets encrypted, registers the relay, and returns no secrets',async()=>{
  const w=world();
  const r=await createLiveSession({...base(all),db:w.db});
  assert.deepEqual(r.destinations.map(d=>[d.provider,d.status]),[['youtube','ready'],['facebook','ready'],['tiktok','ready']]);
  assert.equal(r.destinations[0].watchUrl,'https://www.youtube.com/watch?v=yt-b1');
  const s=w.db.tables.live_sessions[0];assert.equal(s.status,'ready');assert.equal(s.workspace_id,W);assert.equal(s.created_by,U);
  const relay=w.relayBody();assert.equal(relay.id,s.id);assert.match(relay.key,/^[a-f0-9]{32}$/);
  assert.deepEqual(relay.destinations.map(d=>d.name),['youtube','facebook','tiktok']);
  assert.equal(relay.destinations[0].url,'rtmp://a.rtmp.youtube.com/live2/yt-stream-key-1');
  assert.match(relay.destinations[1].url,/^rtmps:\/\/live-api-s\.facebook\.com:443\/rtmp\/FB-key-1\?/);
  assert.equal(decryptToken(s.ingest_key_ciphertext,KEY),relay.key);assert.ok(!s.ingest_key_ciphertext.includes(relay.key));
  for(const d of w.db.tables.live_destinations){const url=relay.destinations.find(x=>x.name===d.provider).url;assert.equal(decryptToken(d.rtmp_url_ciphertext,KEY),url);assert.ok(!d.rtmp_url_ciphertext.includes('stream'))}
  assert.ok(!JSON.stringify(r).includes('rtmp'),'response leaks no stream address');assert.ok(!JSON.stringify(r).includes(relay.key));
  assert.equal(w.db.tables.live_destinations.find(d=>d.provider==='tiktok').account_id,null);
});
test('create: one platform failing does not block the others',async()=>{
  const w=world({ytError:'liveStreamingNotEnabled'});
  const r=await createLiveSession({...base(all),db:w.db});
  assert.equal(r.destinations.find(d=>d.provider==='youtube').status,'failed');assert.match(r.destinations.find(d=>d.provider==='youtube').error,/YouTube Studio/);
  assert.deepEqual(w.relayBody().destinations.map(d=>d.name),['facebook','tiktok']);
  assert.equal(w.db.tables.live_sessions[0].status,'ready');
  assert.equal(w.db.tables.live_destinations.find(d=>d.provider==='youtube').status,'failed');
});
test('create: if no platform can be prepared the session fails cleanly and the relay is never contacted',async()=>{
  const w=world({ytError:'quotaExceeded',fbError:true});
  await assert.rejects(()=>createLiveSession({...base({youtubeAccountId:'yt-acc',facebookAccountId:'fb-acc'}),db:w.db}),e=>e.code==='NO_DESTINATION_READY'&&/youtube: /.test(e.message)&&/facebook: /.test(e.message));
  assert.equal(w.relayBody(),null);assert.equal(w.db.tables.live_sessions[0].status,'failed');
  assert.ok(w.db.tables.live_sessions[0].error.length>10);
  await createLiveSession({...base({tiktok:all.tiktok}),db:w.db});    // a failed session no longer blocks a new one
});
test('create: if the relay is down the new broadcasts are ended so nothing is left half-open',async()=>{
  const w=world({relayDown:true});
  await assert.rejects(()=>createLiveSession({...base(all),db:w.db}),e=>e.code==='RELAY_UNREACHABLE');
  assert.ok(w.count(/transition\?broadcastStatus=complete.*id=yt-b1/,'POST')>=1,'YouTube broadcast ended');
  assert.ok(w.calls.some(c=>/graph\.facebook\.com.*fb-live-1/.test(c.url)&&/end_live_video=true/.test(c.body)),'Facebook live ended');
  assert.equal(w.db.tables.live_sessions[0].status,'failed');
});
test('create: validation happens before anything is created',async()=>{
  let w=world();
  await assert.rejects(()=>createLiveSession({...base({youtubeAccountId:'yt-acc'}),db:world({yt:{granted_scopes:['https://www.googleapis.com/auth/youtube.readonly']}}).db}),e=>e.code==='MISSING_PERMISSION'&&e.status===403);
  w=world({fb:{granted_scopes:['pages_manage_posts']}});
  await assert.rejects(()=>createLiveSession({...base({facebookAccountId:'fb-acc'}),db:w.db}),e=>e.code==='MISSING_PERMISSION'&&/publish_video/.test(e.message));
  assert.equal(w.db.tables.live_sessions.length,0);assert.equal(w.calls.length,0);
  w=world();
  await assert.rejects(()=>createLiveSession({...base({tiktok:{serverUrl:'rtmp://127.0.0.1/live',streamKey:'12345678'}}),db:w.db}),e=>e.status===400&&/TikTok/.test(e.message)&&!/127/.test(e.message));
  await assert.rejects(()=>createLiveSession({...base({youtubeAccountId:'other-acc'}),db:w.db}),e=>e.status===404);   // another workspace's account
  await assert.rejects(()=>createLiveSession({...base({}),db:w.db}),e=>e.status===400);
  await assert.rejects(()=>createLiveSession({...base({youtubeAccountId:'yt-acc'}),db:world({yt:{status:'needs_reauth'}}).db}),e=>e.status===409);
  assert.equal(w.db.tables.live_sessions.length,0);assert.equal(w.calls.length,0,'no network calls were made');
});
test('create: only one active session per workspace',async()=>{
  const w=world();
  await createLiveSession({...base({tiktok:all.tiktok}),db:w.db});
  await assert.rejects(()=>createLiveSession({...base({tiktok:all.tiktok}),db:w.db}),e=>e.code==='LIVE_ALREADY_ACTIVE'&&e.status===409);
  assert.equal(w.db.tables.live_sessions.length,1);
});

test('details: the ingest key is shown only to people who can stream, and only while active',async()=>{
  const w=world();const r=await createLiveSession({...base(all),db:w.db});const key=w.relayBody().key;
  const ed=await getLiveSession({id:r.id,workspaceId:W,role:'editor',db:w.db});
  assert.deepEqual(ed.ingest,{server:'rtmp://live.example.com/live',key});assert.ok(!('ingest_key_ciphertext' in ed));
  assert.deepEqual(ed.destinations.map(d=>d.provider),['facebook','tiktok','youtube']);
  assert.ok(!JSON.stringify(ed.destinations).includes('rtmp'));
  assert.equal((await getLiveSession({id:r.id,workspaceId:W,role:'viewer',db:w.db})).ingest,null);
  assert.equal((await getLiveSession({id:r.id,workspaceId:W,role:'analyst',db:w.db})).ingest,null);
  await assert.rejects(()=>getLiveSession({id:r.id,workspaceId:OTHER_W,role:'owner',db:w.db}),e=>e.status===404);
  await endLiveSession({id:r.id,workspaceId:W,db:w.db});
  assert.equal((await getLiveSession({id:r.id,workspaceId:W,role:'owner',db:w.db})).ingest,null);
});
test('end: stops the relay, ends each broadcast, marks everything ended, and is idempotent',async()=>{
  const w=world();const r=await createLiveSession({...base(all),db:w.db});w.calls.length=0;
  const out=await endLiveSession({id:r.id,workspaceId:W,db:w.db});
  assert.deepEqual(out,{ok:true,status:'ended'});
  assert.equal(w.count(new RegExp('relay\\.example\\.com/v1/sessions/'+r.id),'DELETE'),1);
  assert.equal(w.count(/transition\?broadcastStatus=complete.*id=yt-b1/,'POST'),1);
  assert.ok(w.calls.some(c=>/fb-live-1/.test(c.url)&&/end_live_video=true/.test(c.body)));
  assert.equal(w.db.tables.live_sessions[0].status,'ended');assert.ok(w.db.tables.live_sessions[0].ended_at);
  assert.ok(w.db.tables.live_destinations.every(d=>d.status==='ended'));
  w.calls.length=0;assert.deepEqual(await endLiveSession({id:r.id,workspaceId:W,db:w.db}),{ok:true,status:'ended'});assert.equal(w.calls.length,0);
  await assert.rejects(()=>endLiveSession({id:r.id,workspaceId:OTHER_W,db:w.db}),e=>e.status===404);
  await createLiveSession({...base({tiktok:all.tiktok}),db:w.db});   // the workspace is free again
});
test('relay events update the session and destinations',async()=>{
  const w=world();const r=await createLiveSession({...base(all),db:w.db});const dest=p=>w.db.tables.live_destinations.find(d=>d.provider===p);
  await applyRelayEvent({sessionId:r.id,event:'live'},w.db);
  assert.equal(w.db.tables.live_sessions[0].status,'live');assert.ok(w.db.tables.live_sessions[0].started_at);
  const started=w.db.tables.live_sessions[0].started_at;await applyRelayEvent({sessionId:r.id,event:'live'},w.db);assert.equal(w.db.tables.live_sessions[0].started_at,started,'start time is not overwritten');
  await applyRelayEvent({sessionId:r.id,event:'destination_live',destination:'youtube'},w.db);
  assert.equal(dest('youtube').status,'live');assert.equal(dest('facebook').status,'ready');
  await applyRelayEvent({sessionId:r.id,event:'destination_failed',destination:'tiktok',detail:'Connection refused'},w.db);
  assert.equal(dest('tiktok').status,'failed');assert.equal(dest('tiktok').error,'Connection refused');assert.equal(w.db.tables.live_sessions[0].status,'live','one platform failing keeps the session live');
  await applyRelayEvent({sessionId:'ffffffff-ffff-4fff-8fff-ffffffffffff',event:'live'},w.db);   // unknown session is ignored
  w.calls.length=0;await applyRelayEvent({sessionId:r.id,event:'ended'},w.db);
  assert.equal(w.db.tables.live_sessions[0].status,'ended');assert.equal(dest('tiktok').status,'failed','failed stays failed');assert.equal(dest('youtube').status,'ended');
  assert.ok(w.count(/transition\?broadcastStatus=complete/,'POST')>=1);
});
test('maintenance ends sessions that have been active for more than a day',async()=>{
  const old=new Date(Date.now()-25*3600e3).toISOString(),fresh=new Date().toISOString();
  const w=world({sessions:[{id:'s-old',workspace_id:W,created_by:U,title:'t',description:'',privacy:'public',status:'live',ingest_key_ciphertext:'x',created_at:old},{id:'s-new',workspace_id:OTHER_W,created_by:U,title:'t',description:'',privacy:'public',status:'live',ingest_key_ciphertext:'x',created_at:fresh}]});
  await expireStaleLiveSessions(w.db);
  assert.equal(w.db.tables.live_sessions.find(s=>s.id==='s-old').status,'ended');assert.equal(w.db.tables.live_sessions.find(s=>s.id==='s-new').status,'live');
  assert.equal(w.count(/relay\.example\.com\/v1\/sessions\/s-old/,'DELETE'),1);
});
