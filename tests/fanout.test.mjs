// Real ffmpeg, real RTMP: proves the tee command fans one stream out to several destinations and survives one being down.
import test from 'node:test';import assert from 'node:assert/strict';
import {spawn,spawnSync} from 'node:child_process';
import {mkdtempSync,existsSync,statSync,rmSync} from 'node:fs';import {tmpdir} from 'node:os';import {join} from 'node:path';
import {buildFfmpegArgs} from '../packages/core/src/live.ts';

const hasFfmpeg=spawnSync('ffmpeg',['-version']).status===0&&spawnSync('ffprobe',['-version']).status===0;
const dir=hasFfmpeg?mkdtempSync(join(tmpdir(),'fanout-')):'';
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const run=(args)=>new Promise(res=>{const p=spawn('ffmpeg',args,{stdio:['ignore','ignore','pipe']});let err='';p.stderr.on('data',d=>err+=d);p.on('exit',code=>res({code,err}))});
const listener=(port,out)=>{const p=spawn('ffmpeg',['-hide_banner','-loglevel','error','-nostdin','-listen','1','-i',`rtmp://127.0.0.1:${port}/live/key`,'-c','copy','-f','flv',out],{stdio:['ignore','ignore','pipe']});let err='';p.stderr.on('data',d=>err+=d);return {p,done:new Promise(r=>p.on('exit',code=>r({code,err})))}};
const probe=(file)=>{if(!existsSync(file)||statSync(file).size<1000)return {video:0,audio:0};const r=spawnSync('ffprobe',['-v','error','-count_packets','-show_entries','stream=codec_type,nb_read_packets','-of','json',file]);const j=JSON.parse(r.stdout||'{"streams":[]}');const n=t=>Number(j.streams.find(s=>s.codec_type===t)?.nb_read_packets||0);return {video:n('video'),audio:n('audio')}};
const portBase=20000+Math.floor(Math.random()*20000);

test('one input is delivered to every destination without re-encoding',{skip:!hasFfmpeg&&'ffmpeg not installed',timeout:60000},async()=>{
  const src=join(dir,'src.mp4');
  const gen=await run(['-hide_banner','-loglevel','error','-f','lavfi','-i','testsrc=size=320x240:rate=25','-f','lavfi','-i','sine=frequency=440','-t','5','-c:v','libx264','-preset','ultrafast','-g','50','-pix_fmt','yuv420p','-c:a','aac','-shortest',src]);
  assert.equal(gen.code,0,gen.err);
  const a=join(dir,'a.flv'),b=join(dir,'b.flv'),pa=portBase,pb=portBase+1;
  const la=listener(pa,a),lb=listener(pb,b);await sleep(800);
  const [pushA,pushB]=await Promise.all([run(buildFfmpegArgs(src,`rtmp://127.0.0.1:${pa}/live/key`,{realtime:true})),run(buildFfmpegArgs(src,`rtmp://127.0.0.1:${pb}/live/key`,{realtime:true}))]);
  assert.equal(pushA.code,0,pushA.err);assert.equal(pushB.code,0,pushB.err);
  await Promise.all([la.done,lb.done]);
  const [ra,rb]=[probe(a),probe(b)];
  assert.ok(ra.video>50&&ra.audio>50,'destination A got video and audio '+JSON.stringify(ra));
  assert.ok(rb.video>50&&rb.audio>50,'destination B got video and audio '+JSON.stringify(rb));
  assert.ok(Math.abs(ra.video-rb.video)<=3,'both destinations received the same stream');
  const info=spawnSync('ffprobe',['-v','error','-show_entries','stream=codec_name','-of','csv=p=0',a]).stdout.toString();
  assert.match(info,/h264/);assert.match(info,/aac/);                         // remuxed, not transcoded
});

test('a destination that is down does not stop the others (separate processes)',{skip:!hasFfmpeg&&'ffmpeg not installed',timeout:60000},async()=>{
  const src=join(dir,'src.mp4');const a=join(dir,'a2.flv'),pa=portBase+10,deadPort=portBase+11;
  const la=listener(pa,a);await sleep(800);
  const [dead,good]=await Promise.all([run(buildFfmpegArgs(src,`rtmp://127.0.0.1:${deadPort}/live/key`,{realtime:true})),run(buildFfmpegArgs(src,`rtmp://127.0.0.1:${pa}/live/key`,{realtime:true}))]);
  assert.notEqual(dead.code,0,'the unreachable destination fails on its own');
  assert.equal(good.code,0,'the healthy destination is unaffected: '+good.err);
  await la.done;
  const r=probe(a);assert.ok(r.video>50&&r.audio>50,'the healthy destination still received everything '+JSON.stringify(r));
});
test.after(()=>{if(dir)rmSync(dir,{recursive:true,force:true})});
