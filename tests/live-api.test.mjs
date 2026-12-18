import test from 'node:test';import assert from 'node:assert/strict';
import {createYoutubeLive,youtubeLiveError,createFacebookLive,endFacebookLive,endYoutubeLive} from '../apps/api/src/services/live.ts';
import {relayConfigured,ingestServer,registerRelaySession,removeRelaySession} from '../apps/api/src/services/relay.ts';

const realFetch=globalThis.fetch,realEnv={...process.env};
const json=(status,body)=>new Response(JSON.stringify(body),{status,headers:{'content-type':'application/json'}});
test.afterEach(()=>{globalThis.fetch=realFetch;for(const k of Object.keys(process.env))if(!(k in realEnv))delete process.env[k];Object.assign(process.env,realEnv)});

test('YouTube: creates a stream and a broadcast, binds them, and returns the ingest address',async()=>{
  const calls=[];
  globalThis.fetch=async(url,init)=>{
    url=String(url);calls.push({url,body:init.body?JSON.parse(init.body):null,auth:init.headers.Authorization});
    if(url.includes('/liveStreams?'))return json(200,{id:'s1',cdn:{ingestionInfo:{ingestionAddress:'rtmp://a.rtmp.youtube.com/live2',streamName:'abcd-1234-efgh'}}});
    if(url.includes('/liveBroadcasts?'))return json(200,{id:'b1'});
    if(url.includes('/liveBroadcasts/bind'))return json(200,{});
    throw Error('unexpected '+url);
  };
  const r=await createYoutubeLive('tok',{title:'My <b>show</b>',description:'About it',privacy:'unlisted'});
  assert.deepEqual(r,{externalId:'b1',url:'rtmp://a.rtmp.youtube.com/live2/abcd-1234-efgh',watchUrl:'https://www.youtube.com/watch?v=b1'});
  assert.equal(calls.length,3);assert.ok(calls.every(c=>c.auth==='Bearer tok'));
  assert.equal(calls[0].body.snippet.title,'My show');assert.equal(calls[0].body.cdn.ingestionType,'rtmp');
  const b=calls[1].body;assert.equal(b.status.privacyStatus,'unlisted');assert.equal(b.status.selfDeclaredMadeForKids,false);
  assert.equal(b.contentDetails.enableAutoStart,true);assert.equal(b.contentDetails.enableAutoStop,true);assert.ok(Date.parse(b.snippet.scheduledStartTime)>0);
  assert.match(calls[2].url,/id=b1/);assert.match(calls[2].url,/streamId=s1/);
});
test('YouTube: a channel without live streaming gets an actionable message',async()=>{
  globalThis.fetch=async()=>json(403,{error:{errors:[{reason:'liveStreamingNotEnabled'}]}});
  await assert.rejects(()=>createYoutubeLive('t',{title:'x',description:'',privacy:'public'}),e=>e.code==='PROVIDER_REJECTED'&&/YouTube Studio/.test(e.message)&&/24 hours/.test(e.message));
});
test('YouTube: if binding fails the new broadcast is ended and the error surfaces',async()=>{
  const calls=[];
  globalThis.fetch=async(url)=>{url=String(url);calls.push(url);
    if(url.includes('/liveStreams?'))return json(200,{id:'s1',cdn:{ingestionInfo:{ingestionAddress:'rtmp://a.rtmp.youtube.com/live2',streamName:'k-1234567'}}});
    if(url.includes('/liveBroadcasts?'))return json(200,{id:'b9'});
    if(url.includes('/bind'))return json(500,{error:{errors:[{reason:'backendError'}]}});
    return json(200,{})};
  await assert.rejects(()=>createYoutubeLive('t',{title:'x',description:'',privacy:'public'}),/backendError/);
  assert.ok(calls.some(u=>u.includes('transition?broadcastStatus=complete')&&u.includes('id=b9')),'cleanup call made');
});
test('YouTube: refuses an unusable ingest address',async()=>{
  globalThis.fetch=async(url)=>{url=String(url);
    if(url.includes('/liveStreams?'))return json(200,{id:'s1',cdn:{ingestionInfo:{ingestionAddress:'rtmp://127.0.0.1/live2',streamName:'k-1234567'}}});
    if(url.includes('/liveBroadcasts?'))return json(200,{id:'b1'});return json(200,{})};
  await assert.rejects(()=>createYoutubeLive('t',{title:'x',description:'',privacy:'public'}),e=>e.status===502&&/unusable/.test(e.message));
});
test('YouTube error mapping is specific',()=>{
  assert.match(youtubeLiveError('quotaExceeded'),/quota/);assert.match(youtubeLiveError('insufficientPermissions'),/Reconnect YouTube/);
  assert.match(youtubeLiveError('youtubeSignupRequired'),/no YouTube channel/);assert.match(youtubeLiveError('weird'),/weird/);
});
test('YouTube: ending an already-finished broadcast never throws',async()=>{
  globalThis.fetch=async()=>json(403,{error:{errors:[{reason:'redundantTransition'}]}});
  await endYoutubeLive('t','b1');
});

test('Facebook: creates a live video and prefers the secure (rtmps) address',async()=>{
  let seen;
  globalThis.fetch=async(url,init)=>{seen={url:String(url),body:new URLSearchParams(init.body)};return json(200,{id:'777',stream_url:'rtmp://live-api-s.facebook.com:80/rtmp/FB-1-0-abc',secure_stream_url:'rtmps://live-api-s.facebook.com:443/rtmp/FB-1-0-abc?s_bl=1&s_hmac=h&s_sc=x'})};
  const r=await createFacebookLive('page-token','PAGE1',{title:'Show',description:'Hi'});
  assert.equal(seen.url,'https://graph.facebook.com/v27.0/PAGE1/live_videos');
  assert.equal(seen.body.get('status'),'LIVE_NOW');assert.equal(seen.body.get('title'),'Show');assert.equal(seen.body.get('access_token'),'page-token');
  assert.match(r.url,/^rtmps:\/\/live-api-s\.facebook\.com:443\/rtmp\/FB-1-0-abc\?s_bl=1/);
  assert.equal(r.externalId,'777');assert.equal(r.watchUrl,'https://www.facebook.com/777');
});
test('Facebook: permission errors are explained; bad stream addresses are refused',async()=>{
  globalThis.fetch=async()=>json(400,{error:{code:200}});
  await assert.rejects(()=>createFacebookLive('t','P',{title:'x',description:''}),e=>e.code==='PROVIDER_REJECTED'&&/publish_video/.test(e.message)&&/200/.test(e.message));
  globalThis.fetch=async()=>json(200,{id:'1',secure_stream_url:'http://evil.example.com/x'});
  await assert.rejects(()=>createFacebookLive('t','P',{title:'x',description:''}),/usable stream address/);
  globalThis.fetch=async()=>json(200,{id:'1',stream_url:'rtmp://10.0.0.1/live/k'});
  await assert.rejects(()=>createFacebookLive('t','P',{title:'x',description:''}),/usable stream address/);
});
test('Facebook: ending posts end_live_video and swallows failures',async()=>{
  let body;globalThis.fetch=async(url,init)=>{body=new URLSearchParams(init.body);return json(200,{success:true})};
  await endFacebookLive('t','777');assert.equal(body.get('end_live_video'),'true');
  globalThis.fetch=async()=>{throw new TypeError('network')};await endFacebookLive('t','777');
});

const relayEnv=()=>{process.env.RELAY_URL='https://relay.example.com/';process.env.RELAY_API_TOKEN='t'.repeat(40);process.env.RELAY_INGEST_URL='rtmp://live.example.com/live/';process.env.RELAY_WEBHOOK_SECRET='w'.repeat(40)};
test('relay configuration requires https, strong secrets and an rtmp ingest address',()=>{
  relayEnv();assert.equal(relayConfigured(),true);assert.equal(ingestServer(),'rtmp://live.example.com/live');
  process.env.RELAY_URL='http://relay.example.com';assert.equal(relayConfigured(),false);
  process.env.RELAY_URL='http://localhost:8080';assert.equal(relayConfigured(),true);
  relayEnv();process.env.RELAY_API_TOKEN='short';assert.equal(relayConfigured(),false);
  relayEnv();process.env.RELAY_WEBHOOK_SECRET='short';assert.equal(relayConfigured(),false);
  relayEnv();process.env.RELAY_INGEST_URL='https://x.example.com';assert.equal(relayConfigured(),false);
  relayEnv();delete process.env.RELAY_URL;assert.equal(relayConfigured(),false);
});
test('relay client: authenticated registration and clear failures',async()=>{
  relayEnv();let seen;
  globalThis.fetch=async(url,init)=>{seen={url:String(url),init};return json(201,{id:'x'})};
  await registerRelaySession({id:'11111111-1111-4111-8111-111111111111',key:'ab'.repeat(16),destinations:[{name:'youtube',url:'rtmp://a.example.com/x'}]});
  assert.equal(seen.url,'https://relay.example.com/v1/sessions');assert.equal(seen.init.headers.authorization,'Bearer '+'t'.repeat(40));
  assert.equal(JSON.parse(seen.init.body).destinations[0].name,'youtube');
  globalThis.fetch=async()=>json(401,{error:'Unauthorized'});
  await assert.rejects(()=>registerRelaySession({id:'a',key:'b',destinations:[]}),e=>e.code==='RELAY_REJECTED'&&/RELAY_API_TOKEN/.test(e.message));
  globalThis.fetch=async()=>json(400,{error:'Destination youtube has an invalid or disallowed address'});
  await assert.rejects(()=>registerRelaySession({id:'a',key:'b',destinations:[]}),/invalid or disallowed/);
  globalThis.fetch=async()=>{throw new TypeError('fetch failed')};
  await assert.rejects(()=>registerRelaySession({id:'a',key:'b',destinations:[]}),e=>e.code==='RELAY_UNREACHABLE');
  await removeRelaySession('11111111-1111-4111-8111-111111111111');   // never throws
});
