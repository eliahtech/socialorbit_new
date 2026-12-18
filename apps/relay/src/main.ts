// Entry point of the live relay container: supervises MediaMTX (RTMP ingest), the control API and the tick loop.
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {RelayManager,type ProcLike} from './relay.ts';
import {createControlServer,createAuthServer} from './server.ts';

const env=(k:string,d='')=>process.env[k]??d;
const need=(k:string,min=1)=>{const v=env(k);if(v.length<min){console.error(`Missing or too short environment variable ${k} (minimum ${min} characters)`);process.exit(1);}return v;};

const apiToken=need('RELAY_API_TOKEN',32),webhookSecret=need('RELAY_WEBHOOK_SECRET',32),webhookUrl=need('RELAY_WEBHOOK_URL',12);
if(!/^https:\/\//.test(webhookUrl)&&!/^http:\/\/localhost[:/]/.test(webhookUrl)){console.error('RELAY_WEBHOOK_URL must be https://');process.exit(1);}
const port=Number(env('PORT','8080')),rtmpPort=Number(env('RTMP_PORT','1935'));

const manager=new RelayManager({
  webhookUrl,webhookSecret,mediamtxApi:'http://127.0.0.1:9997',
  inputFor:key=>`rtmp://127.0.0.1:${rtmpPort}/live/${key}`,
  graceMs:Number(env('GRACE_MS','20000')),waitTtlMs:Number(env('WAIT_TTL_MS',String(24*3600*1000))),
  maxSessions:Number(env('MAX_SESSIONS','5')),maxRestarts:Number(env('MAX_RESTARTS','5')),restartDelayMs:2000,liveConfirmMs:6000
},{
  spawn:(cmd,args)=>spawn(cmd,args,{stdio:['ignore','ignore','pipe']}) as unknown as ProcLike,
  fetch,now:()=>Date.now(),log:m=>console.log(m)
});

const control=createControlServer(manager,apiToken).listen(port,'0.0.0.0',()=>console.log(`relay control API on :${port}`));
const auth=createAuthServer(manager).listen(8081,'127.0.0.1');

let stopping=false,mtx:ReturnType<typeof spawn>|null=null;
function startMediaMtx(){
  const config=fileURLToPath(new URL('../mediamtx.yml',import.meta.url));
  mtx=spawn('mediamtx',[config],{stdio:'inherit'});
  mtx.on('exit',code=>{if(stopping)return;console.error(`mediamtx exited (${code}); restarting in 2s`);setTimeout(startMediaMtx,2000);});
}
startMediaMtx();
const timer=setInterval(()=>{manager.tick().catch(e=>console.error('tick failed',e instanceof Error?e.message:e));},2000);

function shutdown(){
  if(stopping)return;stopping=true;clearInterval(timer);
  for(const id of [...manager.sessions.keys()])manager.remove(id);
  mtx?.kill('SIGTERM');control.close();auth.close();
  setTimeout(()=>process.exit(0),1500);
}
process.on('SIGTERM',shutdown);process.on('SIGINT',shutdown);
