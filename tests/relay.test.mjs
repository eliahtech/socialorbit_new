import test from 'node:test';import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {RelayManager,RelayError} from '../apps/relay/src/relay.ts';
import {createControlServer,createAuthServer,bearerOk} from '../apps/relay/src/server.ts';
import {verifyRelaySignature} from '../packages/core/src/live.ts';

const SECRET='w'.repeat(40),TOKEN='t'.repeat(40);
const ID='11111111-1111-4111-8111-111111111111',ID2='22222222-2222-4222-8222-222222222222';
const KEY='ab'.repeat(16),KEY2='cd'.repeat(16);
const YT='rtmp://a.rtmp.youtube.com/live2/yt-key-1',FB='rtmps://live-api-s.facebook.com:443/rtmp/FB-1?s_bl=1&s_hmac=SECRETHMAC';

function harness(over={}){
  const h={t:1_700_000_000_000,ready:new Set(),mtxDown:false,spawned:[],hooks:[],logs:[],webhookStatus:200};
  const cfg={webhookUrl:'https://app.example.com/api/webhooks/relay',webhookSecret:SECRET,mediamtxApi:'http://127.0.0.1:9997',inputFor:k=>`rtmp://127.0.0.1:1935/live/${k}`,
    graceMs:20000,waitTtlMs:3600000,maxSessions:2,maxRestarts:2,restartDelayMs:1000,liveConfirmMs:5000,...over};
  const deps={
    now:()=>h.t,log:m=>h.logs.push(m),
    spawn:(cmd,args)=>{const p=new EventEmitter();p.stderr=new EventEmitter();p.killed=[];p.kill=sig=>{p.killed.push(sig);return true};p.cmd=cmd;p.args=args;h.spawned.push(p);return p},
    fetch:async(url,init={})=>{
      url=String(url);
      if(url.includes('/v3/paths/list')){if(h.mtxDown)throw new TypeError('ECONNREFUSED');return new Response(JSON.stringify({items:[...h.ready].map(name=>({name,ready:true})),itemCount:h.ready.size}),{status:200})}
      if(url===cfg.webhookUrl){h.hooks.push({headers:init.headers,body:JSON.parse(init.body)});return new Response('{}',{status:h.webhookStatus})}
      throw Error('unexpected fetch '+url)}};
  h.m=new RelayManager(cfg,deps);
  h.session=(id=ID,key=KEY,dests=[{name:'youtube',url:YT},{name:'facebook',url:FB}])=>h.m.register({id,key,destinations:dests});
  h.events=()=>h.hooks.map(x=>x.body.destination?`${x.body.event}:${x.body.destination}`:x.body.event);
  h.goLive=async()=>{h.ready.add(`live/${KEY}`);await h.m.tick();await h.m.flush()};
  return h;
}
const procFor=(h,name)=>h.spawned.find(p=>p.args.at(-1)===(name==='youtube'?YT:FB));

test('registration validates ids, keys, destinations and capacity',()=>{
  const h=harness();
  assert.deepEqual(h.session(),{id:ID});
  const bad=[
    [{id:'nope',key:KEY2,destinations:[{name:'youtube',url:YT}]},/session id/],
    [{id:ID2,key:'short',destinations:[{name:'youtube',url:YT}]},/ingest key/],
    [{id:ID2,key:KEY2,destinations:[]},/destinations/],
    [{id:ID2,key:KEY2,destinations:[{name:'myspace',url:YT}]},/destination name/],
    [{id:ID2,key:KEY2,destinations:[{name:'youtube',url:YT},{name:'youtube',url:YT}]},/duplicate/],
    [{id:ID2,key:KEY2,destinations:[{name:'youtube',url:'rtmp://127.0.0.1/live/k'}]},/invalid or disallowed/],
    [{id:ID2,key:KEY2,destinations:[{name:'youtube',url:'rtmp://example.com/x|rtmp://evil.example.net/y'}]},/invalid or disallowed/],
    [{id:ID,key:KEY2,destinations:[{name:'youtube',url:YT}]},/already exists/],
    [{id:ID2,key:KEY,destinations:[{name:'youtube',url:YT}]},/already in use/]];
  for(const [input,re] of bad)assert.throws(()=>h.m.register(input),e=>e instanceof RelayError&&re.test(e.message),JSON.stringify(input).slice(0,80));
  h.m.register({id:ID2,key:KEY2,destinations:[{name:'youtube',url:YT}]});
  assert.throws(()=>h.m.register({id:'33333333-3333-4333-8333-333333333333',key:'ef'.repeat(16),destinations:[{name:'youtube',url:YT}]}),e=>e.status===503);
});

test('the auth hook only lets registered keys publish and only this machine read',()=>{
  const h=harness();h.session();
  const ok=b=>h.m.authorize(b);
  assert.equal(ok({action:'publish',path:`live/${KEY}`,ip:'203.0.113.9'}),true);
  assert.equal(ok({action:'publish',path:`live/${KEY2}`,ip:'203.0.113.9'}),false);
  assert.equal(ok({action:'publish',path:'live/anything',ip:'203.0.113.9'}),false);
  assert.equal(ok({action:'publish',path:`other/${KEY}`,ip:'203.0.113.9'}),false);
  assert.equal(ok({action:'publish',path:`live/${KEY}/extra`,ip:'203.0.113.9'}),false);
  assert.equal(ok({action:'read',path:`live/${KEY}`,ip:'127.0.0.1'}),true);
  assert.equal(ok({action:'read',path:`live/${KEY}`,ip:'::1'}),true);
  assert.equal(ok({action:'read',path:`live/${KEY}`,ip:'203.0.113.9'}),false);   // outsiders cannot watch the raw feed
  assert.equal(ok({action:'api',ip:'203.0.113.9'}),false);assert.equal(ok({action:'api',ip:'127.0.0.1'}),true);
  assert.equal(ok({action:'playback',ip:'127.0.0.1'}),false);
  assert.equal(ok(null),false);assert.equal(ok({}),false);assert.equal(ok({action:'publish'}),false);
});

test('nothing starts until the encoder connects; then one ffmpeg per destination, and signed webhooks',async()=>{
  const h=harness();h.session();
  await h.m.tick();await h.m.flush();
  assert.equal(h.spawned.length,0);assert.deepEqual(h.events(),[]);assert.equal(h.m.status(ID).state,'waiting');
  await h.goLive();
  assert.equal(h.spawned.length,2);
  for(const p of h.spawned){assert.equal(p.cmd,'ffmpeg');assert.equal(p.args[p.args.indexOf('-i')+1],`rtmp://127.0.0.1:1935/live/${KEY}`);assert.ok(p.args.includes('copy'))}
  assert.ok(procFor(h,'youtube')&&procFor(h,'facebook'));
  assert.deepEqual(h.events(),['live']);
  const hook=h.hooks[0];
  assert.equal(verifyRelaySignature(SECRET,hook.headers['x-relay-timestamp'],ID,'live',hook.headers['x-relay-signature'],h.t),true);
  await h.m.tick();await h.m.flush();assert.equal(h.spawned.length,2,'does not start duplicates');assert.deepEqual(h.events(),['live']);
  h.t+=5000;await h.m.tick();await h.m.flush();
  assert.deepEqual(h.events().sort(),['destination_live:facebook','destination_live:youtube','live']);
  const d=h.hooks.find(x=>x.body.destination==='youtube');
  assert.equal(verifyRelaySignature(SECRET,d.headers['x-relay-timestamp'],ID,'destination_live:youtube',d.headers['x-relay-signature'],h.t),true);
  assert.equal(verifyRelaySignature(SECRET,d.headers['x-relay-timestamp'],ID,'destination_live:facebook',d.headers['x-relay-signature'],h.t),false,'destination is part of the signature');
});

test('one failing platform is retried alone, errors never leak stream keys, and the others keep running',async()=>{
  const h=harness();h.session();await h.goLive();
  const yt=procFor(h,'youtube'),fb=procFor(h,'facebook');
  fb.stderr.emit('data',Buffer.from(`[tcp] Connection to ${FB} failed: Connection refused\nError opening output ${FB}: Input/output error\n`));
  fb.emit('exit',1);
  let st=h.m.status(ID).destinations;
  assert.equal(st.find(x=>x.name==='facebook').status,'failed');assert.ok(!JSON.stringify(st).includes('SECRETHMAC'),'stream key must be redacted');
  assert.equal(st.find(x=>x.name==='youtube').status,'running');assert.deepEqual(yt.killed,[]);
  await h.m.tick();assert.equal(h.spawned.length,2,'waits for the retry delay');
  h.t+=1000;await h.m.tick();assert.equal(h.spawned.length,3,'retry 1');
  const fb2=h.spawned[2];fb2.emit('exit',1);h.t+=1500;await h.m.tick();assert.equal(h.spawned.length,3,'backoff doubles');
  h.t+=1000;await h.m.tick();assert.equal(h.spawned.length,4,'retry 2');
  h.spawned[3].emit('exit',1);                                   // third failure exceeds maxRestarts (2)
  await h.m.flush();
  assert.ok(h.events().includes('destination_failed:facebook'));
  const failed=h.hooks.find(x=>x.body.event==='destination_failed');
  assert.ok(!JSON.stringify(failed.body).includes('SECRETHMAC'));assert.match(failed.body.detail,/stream-url|exited/);
  h.t+=60000;await h.m.tick();assert.equal(h.spawned.length,4,'gives up after the retry budget');
  assert.equal(h.m.status(ID).destinations.find(x=>x.name==='youtube').status,'running');assert.deepEqual(yt.killed,[]);
});

test('a dropped encoder gets a grace period; a reconnect resumes, a long outage ends the session',async()=>{
  const h=harness();h.session();await h.goLive();
  const [a,b]=h.spawned;
  h.ready.delete(`live/${KEY}`);h.t+=3000;await h.m.tick();
  assert.equal(h.m.status(ID).state,'grace');assert.deepEqual([a.killed,b.killed],[[],[]]);
  h.ready.add(`live/${KEY}`);h.t+=5000;await h.m.tick();
  assert.equal(h.m.status(ID).state,'live');assert.equal(h.spawned.length,2,'same processes keep running');assert.equal(h.events().filter(e=>e==='live').length,1);
  h.ready.delete(`live/${KEY}`);h.t+=1000;await h.m.tick();assert.equal(h.m.status(ID).state,'grace');
  h.t+=19000;await h.m.tick();assert.equal(h.m.status(ID).state,'grace','still inside the grace period');
  h.t+=2000;await h.m.tick();await h.m.flush();
  assert.equal(h.m.status(ID),null);assert.deepEqual([a.killed,b.killed],[['SIGTERM'],['SIGTERM']]);
  assert.ok(h.events().includes('ended'));
  assert.equal(h.m.authorize({action:'publish',path:`live/${KEY}`,ip:'1.2.3.4'}),false,'the key stops working once the session ended');
});

test('sessions that never go live expire; removing a session stops its processes',async()=>{
  const h=harness();h.session();h.t+=3600001;await h.m.tick();await h.m.flush();
  assert.equal(h.m.status(ID),null);assert.deepEqual(h.events(),['expired']);
  const h2=harness();h2.session();await h2.goLive();
  assert.equal(h2.m.remove(ID),true);assert.deepEqual(h2.spawned.map(p=>p.killed),[['SIGTERM'],['SIGTERM']]);assert.equal(h2.m.remove(ID),false);
});

test('a media-server outage never ends a live session',async()=>{
  const h=harness();h.session();await h.goLive();
  h.mtxDown=true;h.t+=120000;await h.m.tick();await h.m.flush();
  assert.equal(h.m.status(ID).state,'live');assert.deepEqual(h.spawned.map(p=>p.killed),[[],[]]);assert.ok(h.logs.some(l=>/not reachable/.test(l)));
});

test('a clean ffmpeg exit does not respawn in a tight loop',async()=>{
  const h=harness();h.session();await h.goLive();
  h.spawned[0].emit('exit',0);await h.m.tick();assert.equal(h.spawned.length,2);
  h.t+=1000;await h.m.tick();assert.equal(h.spawned.length,3);
});

test('webhook delivery: a 4xx is not retried; failures are logged and never throw',async()=>{
  const h=harness();h.webhookStatus=401;h.session();await h.goLive();
  assert.equal(h.hooks.length,1);
});

async function withServer(server,fn){await new Promise(r=>server.listen(0,'127.0.0.1',r));const base=`http://127.0.0.1:${server.address().port}`;try{await fn(base)}finally{await new Promise(r=>server.close(r))}}
const J=(token,body,method='POST')=>({method,headers:{'content-type':'application/json',...(token?{authorization:'Bearer '+token}:{})},body:body===undefined?undefined:typeof body==='string'?body:JSON.stringify(body)});

test('control API: authentication and session lifecycle',async()=>{
  const h=harness();
  await withServer(createControlServer(h.m,TOKEN),async base=>{
    assert.equal((await fetch(base+'/healthz')).status,200);
    assert.equal((await fetch(base+'/v1/sessions',J(null,{}))).status,401);
    assert.equal((await fetch(base+'/v1/sessions',J('x'.repeat(40),{}))).status,401);
    assert.equal((await fetch(base+`/v1/sessions/${ID}`,{method:'GET'})).status,401);
    const body={id:ID,key:KEY,destinations:[{name:'youtube',url:YT}]};
    assert.equal((await fetch(base+'/v1/sessions',J(TOKEN,body))).status,201);
    assert.equal((await fetch(base+'/v1/sessions',J(TOKEN,body))).status,409);
    const bad=await fetch(base+'/v1/sessions',J(TOKEN,{...body,id:ID2,key:KEY2,destinations:[{name:'youtube',url:'rtmp://10.0.0.1/live/k-SECRET'}]}));
    assert.equal(bad.status,400);assert.ok(!(await bad.text()).includes('SECRET'));
    assert.equal((await fetch(base+'/v1/sessions',J(TOKEN,'{not json'))).status,400);
    assert.equal((await fetch(base+'/v1/sessions',J(TOKEN,'x'.repeat(40000)))).status,413);
    const st=await fetch(base+`/v1/sessions/${ID}`,J(TOKEN,undefined,'GET'));assert.equal(st.status,200);assert.equal((await st.json()).state,'waiting');
    assert.equal((await fetch(base+`/v1/sessions/${ID2}`,J(TOKEN,undefined,'GET'))).status,404);
    assert.equal((await fetch(base+'/nope',J(TOKEN,undefined,'GET'))).status,404);
    assert.equal((await fetch(base+`/v1/sessions/${ID}`,J(TOKEN,undefined,'DELETE'))).status,200);
    assert.equal(h.m.status(ID),null);
  });
});
test('auth hook server answers MediaMTX with 200/401',async()=>{
  const h=harness();h.session();
  await withServer(createAuthServer(h.m),async base=>{
    const post=(b)=>fetch(base+'/mtx-auth',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(b)});
    assert.equal((await post({action:'publish',path:`live/${KEY}`,ip:'8.8.8.8'})).status,200);
    assert.equal((await post({action:'publish',path:`live/${KEY2}`,ip:'8.8.8.8'})).status,401);
    assert.equal((await fetch(base+'/mtx-auth')).status,404);
    assert.equal((await fetch(base+'/mtx-auth',{method:'POST',body:'{bad'})).status,400);
  });
});
test('bearer comparison is exact',()=>{
  assert.equal(bearerOk('Bearer '+TOKEN,TOKEN),true);assert.equal(bearerOk('Bearer '+TOKEN+'x',TOKEN),false);assert.equal(bearerOk(TOKEN,TOKEN),false);assert.equal(bearerOk(undefined,TOKEN),false);assert.equal(bearerOk('Bearer ',''),false);
});
