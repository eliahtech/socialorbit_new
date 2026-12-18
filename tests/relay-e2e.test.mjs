// The relay manager driving REAL ffmpeg processes against REAL RTMP listeners (stand-ins for the platforms).
import test from 'node:test';import assert from 'node:assert/strict';
import {spawn,spawnSync} from 'node:child_process';
import {mkdtempSync,existsSync,statSync,rmSync} from 'node:fs';import {tmpdir} from 'node:os';import {join} from 'node:path';
import {RelayManager} from '../apps/relay/src/relay.ts';

const has=spawnSync('ffmpeg',['-version']).status===0&&spawnSync('ffprobe',['-version']).status===0;
const dir=has?mkdtempSync(join(tmpdir(),'relay-e2e-')):'';
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const ID='11111111-1111-4111-8111-111111111111',KEY='ab'.repeat(16);
const base=40000+Math.floor(Math.random()*15000);
const listener=(port,out)=>{const p=spawn('ffmpeg',['-hide_banner','-loglevel','error','-nostdin','-listen','1','-i',`rtmp://127.0.0.1:${port}/live/k`,'-c','copy','-f','flv',out],{stdio:['ignore','ignore','pipe']});return new Promise(r=>p.on('exit',code=>r(code))).then(code=>({code}))&&{p,done:new Promise(r=>p.on('exit',r))}};
const frames=f=>{if(!existsSync(f)||statSync(f).size<1000)return 0;const r=spawnSync('ffprobe',['-v','error','-count_packets','-select_streams','v','-show_entries','stream=nb_read_packets','-of','csv=p=0',f]);return Number(String(r.stdout).trim())||0};

test('real processes: both live destinations receive the stream; the dead one fails alone with a redacted error',{skip:!has&&'ffmpeg not installed',timeout:90000},async()=>{
  const src=join(dir,'src.mp4');
  const gen=spawnSync('ffmpeg',['-hide_banner','-loglevel','error','-f','lavfi','-i','testsrc=size=320x240:rate=25','-f','lavfi','-i','sine=frequency=440','-t','4','-c:v','libx264','-preset','ultrafast','-g','50','-pix_fmt','yuv420p','-c:a','aac','-shortest',src]);
  assert.equal(gen.status,0,String(gen.stderr));
  const fa=join(dir,'a.flv'),fb=join(dir,'b.flv'),pa=base,pb=base+1,dead=base+2;
  const la=listener(pa,fa),lb=listener(pb,fb);await sleep(900);

  const hooks=[];
  const m=new RelayManager({webhookUrl:'https://app.example.com/hook',webhookSecret:'w'.repeat(40),mediamtxApi:'http://127.0.0.1:9997',inputFor:()=>src,
    graceMs:60000,waitTtlMs:3600000,maxSessions:2,maxRestarts:0,restartDelayMs:500,liveConfirmMs:60000},{
    now:()=>Date.now(),log:()=>{},
    spawn:(cmd,args)=>spawn(cmd,args,{stdio:['ignore','ignore','pipe']}),
    fetch:async(url,init)=>{
      if(String(url).includes('/v3/paths/list'))return new Response(JSON.stringify({items:[{name:`live/${KEY}`,ready:true}]}));
      hooks.push(JSON.parse(init.body));return new Response('{}')}});
  // register with public-looking addresses (validation is exercised elsewhere), then point them at the local test listeners
  m.register({id:ID,key:KEY,destinations:[{name:'youtube',url:'rtmp://a.rtmp.youtube.com/live2/k'},{name:'facebook',url:'rtmps://live-api-s.facebook.com:443/rtmp/k'},{name:'tiktok',url:'rtmp://push.tiktokcdn.com/game/SECRETKEY'}]});
  const [yt,fbk,tt]=m.sessions.get(ID).dests;
  yt.url=`rtmp://127.0.0.1:${pa}/live/k`;fbk.url=`rtmp://127.0.0.1:${pb}/live/k`;tt.url=`rtmp://127.0.0.1:${dead}/live/SECRETKEY`;

  await m.tick();await m.flush();
  assert.ok(hooks.some(h=>h.event==='live'),'session reported live');
  await Promise.all([la.done,lb.done]);await sleep(500);                      // input finished; listeners closed their files
  assert.ok(frames(fa)>80,'destination A received the stream: '+frames(fa));
  assert.ok(frames(fb)>80,'destination B received the stream: '+frames(fb));
  const st=m.status(ID).destinations;
  assert.equal(st.find(d=>d.name==='tiktok').status,'failed','the unreachable destination is marked failed on its own');
  assert.ok(!JSON.stringify(st).includes('SECRETKEY'),'stream key is not exposed in status');
  await m.flush();
  const failed=hooks.find(h=>h.event==='destination_failed');
  assert.ok(failed&&failed.destination==='tiktok','the API is told which destination failed');
  assert.ok(!JSON.stringify(failed).includes('SECRETKEY'));
  m.remove(ID);
});
test.after(()=>{if(dir)rmSync(dir,{recursive:true,force:true})});
