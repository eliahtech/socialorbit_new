import test from 'node:test';import assert from 'node:assert/strict';
import {generateIngestKey,INGEST_KEY_RE,validateRtmpUrl,joinRtmp,buildFfmpegArgs,redactSecrets,relaySignature,verifyRelaySignature,liveScopeCheck} from '../packages/core/src/live.ts';

test('ingest keys are 32 random hex characters and unique',()=>{
  const a=generateIngestKey(),b=generateIngestKey();
  assert.match(a,INGEST_KEY_RE);assert.notEqual(a,b);
});
test('real-looking platform URLs are accepted',()=>{
  for(const ok of [
    'rtmp://a.rtmp.youtube.com/live2/abcd-efgh-ijkl-mnop-qrst',
    'rtmps://live-api-s.facebook.com:443/rtmp/FB-123456789-0-AbCdEf?s_bl=1&s_hmac=abc123&s_sc=xyz&s_sw=0&s_vt=api-s&a=AbZ',
    'rtmp://push-rtmp-l6-ex.tiktokcdn.com/game/stream-1234567890?expire=1700000000&sign=a1b2',
    'rtmp://203.0.113.10:1935/live/key',
    'rtmp://example.xn--p1ai/live/x'])
    assert.equal(validateRtmpUrl(ok),ok,ok);
  assert.equal(validateRtmpUrl('  rtmp://a.rtmp.youtube.com/live2/key  '),'rtmp://a.rtmp.youtube.com/live2/key');
});
test('unsafe or internal destinations are refused',()=>{
  const bad=[
    'http://a.rtmp.youtube.com/live2/k','https://example.com/x','file:///etc/passwd','rtsp://example.com/x','ftp://example.com/x',
    'rtmp://localhost/live/k','rtmp://127.0.0.1/live/k','rtmp://10.0.0.5/live/k','rtmp://192.168.1.1/live/k','rtmp://172.16.0.9/live/k',
    'rtmp://169.254.169.254/latest/meta-data','rtmp://0.0.0.0/x','rtmp://100.64.0.1/x','rtmp://224.0.0.1/x',
    'rtmp://0x7f.1/live/k','rtmp://2130706433/live/k','rtmp://127.1/live/k','rtmp://017700000001/live/k','rtmp://01.2.3.4/x','rtmp://256.1.1.1/x',
    'rtmp://intranet/live/k','rtmp://db.internal/live/k','rtmp://printer.local/live/k','rtmp://host.lan/x','rtmp://foo.corp/x',
    'rtmp://user:pw@example.com/live/k','rtmp://example.com:99999/live/k','rtmp://example.com:0/live/k',
    'rtmp://example.com/live/k|rtmp://evil.example.net/x','rtmp://example.com/live/k]x','rtmp://example.com/[f=flv]x','rtmp://example.com/a b',
    "rtmp://example.com/a'b",'rtmp://example.com/a\\b','rtmp://example.com/a\nb','rtmp://.example.com/x','rtmp://example..com/x','rtmp://example.123/x',
    '','   ',undefined,null,42,'rtmp://'+'a'.repeat(300)+'.com/x'];
  for(const b of bad)assert.equal(validateRtmpUrl(b),null,String(b).slice(0,60));
});
test('joinRtmp tolerates trailing slashes',()=>{
  assert.equal(joinRtmp('rtmp://a.example.com/live2/','key'),'rtmp://a.example.com/live2/key');
  assert.equal(joinRtmp('rtmp://a.example.com/live2','  key '),'rtmp://a.example.com/live2/key');
});
test('ffmpeg arguments remux one destination without re-encoding',()=>{
  const url='rtmps://b.example.com/y/2?s=1&t=2';
  const args=buildFfmpegArgs('rtmp://127.0.0.1:1935/live/abc',url);
  assert.ok(args.includes('copy'));assert.ok(!args.includes('libx264'));
  assert.equal(args[args.indexOf('-i')+1],'rtmp://127.0.0.1:1935/live/abc');
  assert.deepEqual(args.slice(-3),['-f','flv',url]);
  assert.equal(args.at(-1),url);assert.equal(args.at(-2),'flv');assert.equal(args.at(-3),'-f');
  assert.ok(!args.includes('-re'));assert.ok(buildFfmpegArgs('in.mp4','rtmp://a.example.com/x',{realtime:true}).includes('-re'));
  assert.throws(()=>buildFfmpegArgs('in',''));
  assert.ok(args.every(a=>typeof a==='string'));
  assert.ok(!args.some(a=>a.includes('|')||a.includes('tee')));            // no tee syntax: nothing to inject into
});
test('stream URLs are redacted from log text',()=>{
  assert.equal(redactSecrets('Error opening rtmps://live.example.com/x?s_hmac=SECRET for output'),'Error opening [stream-url] for output');
  assert.equal(redactSecrets('plain text'),'plain text');
});
test('relay webhook signatures: valid, tampered, wrong secret, stale',()=>{
  const secret='s'.repeat(40),now=1_700_000_000_000,sig=relaySignature(secret,now,'sess1','live');
  assert.equal(verifyRelaySignature(secret,now,'sess1','live',sig,now),true);
  assert.equal(verifyRelaySignature(secret,String(now),'sess1','live',sig,now+10_000),true);
  assert.equal(verifyRelaySignature(secret,now,'sess1','ended',sig,now),false);
  assert.equal(verifyRelaySignature(secret,now,'sess2','live',sig,now),false);
  assert.equal(verifyRelaySignature('x'.repeat(40),now,'sess1','live',sig,now),false);
  assert.equal(verifyRelaySignature(secret,now,'sess1','live',sig,now+301_000),false);
  assert.equal(verifyRelaySignature(secret,now,'sess1','live',sig,now-301_000),false);
  assert.equal(verifyRelaySignature(secret,'abc','sess1','live',sig,now),false);
  assert.equal(verifyRelaySignature(secret,now,'sess1','live',undefined,now),false);
  assert.equal(verifyRelaySignature('',now,'sess1','live',sig,now),false);
  assert.equal(verifyRelaySignature(secret,now,'sess1','live','short',now),false);
});
test('going live needs the right OAuth permissions',()=>{
  assert.equal(liveScopeCheck('youtube',['https://www.googleapis.com/auth/youtube.readonly']).ok,false);
  assert.equal(liveScopeCheck('youtube',['https://www.googleapis.com/auth/youtube.upload']).ok,false);
  assert.equal(liveScopeCheck('youtube',['https://www.googleapis.com/auth/youtube.force-ssl']).ok,true);
  assert.equal(liveScopeCheck('youtube','https://www.googleapis.com/auth/youtube.readonly https://www.googleapis.com/auth/youtube').ok,true);
  assert.match(liveScopeCheck('youtube',null).reason,/Reconnect YouTube/);
  assert.equal(liveScopeCheck('facebook',['pages_show_list','publish_video']).ok,true);
  assert.equal(liveScopeCheck('facebook',['pages_manage_posts']).ok,false);
});
