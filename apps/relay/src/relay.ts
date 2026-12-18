// Live relay core: authorizes publishers, watches MediaMTX for a live input, and runs ONE ffmpeg process per destination.
// Written as erasable TypeScript so it runs directly under Node's type stripping (no build step). All I/O is injected.
import {buildFfmpegArgs,validateRtmpUrl,INGEST_KEY_RE,relaySignature,redactSecrets,LIVE_PROVIDERS} from '../../../packages/core/src/live.ts';

export class RelayError extends Error{
  status:number;
  constructor(status:number,message:string){super(message);this.status=status;}
}
export type Destination={name:string;url:string};
export type ProcLike={kill(signal?:string):unknown;on(event:string,cb:(...args:any[])=>void):unknown;stderr?:{on(event:string,cb:(chunk:any)=>void):unknown}|null};
export type RelayDeps={spawn:(cmd:string,args:string[])=>ProcLike;fetch:typeof fetch;now:()=>number;log:(message:string)=>void};
export type RelayConfig={webhookUrl:string;webhookSecret:string;mediamtxApi:string;inputFor:(key:string)=>string;
  graceMs:number;waitTtlMs:number;maxSessions:number;maxRestarts:number;restartDelayMs:number;liveConfirmMs:number};

type DestState={name:string;url:string;proc:ProcLike|null;status:'idle'|'running'|'failed';restarts:number;error:string;startedAt:number;nextStartAt:number;confirmed:boolean;permanentlyFailed:boolean};
type Session={id:string;key:string;dests:DestState[];state:'waiting'|'live'|'grace';createdAt:number;graceStart:number;liveSent:boolean};

const UUID_RE=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isLoopback=(ip:unknown)=>typeof ip==='string'&&(ip==='127.0.0.1'||ip==='::1'||ip==='::ffff:127.0.0.1');

export class RelayManager{
  cfg:RelayConfig;deps:RelayDeps;sessions:Map<string,Session>=new Map();pending:Set<Promise<unknown>>=new Set();
  constructor(cfg:RelayConfig,deps:RelayDeps){this.cfg=cfg;this.deps=deps;}

  register(input:unknown):{id:string}{
    const b=input as {id?:unknown;key?:unknown;destinations?:unknown};
    if(!b||typeof b.id!=='string'||!UUID_RE.test(b.id))throw new RelayError(400,'Invalid session id');
    if(typeof b.key!=='string'||!INGEST_KEY_RE.test(b.key))throw new RelayError(400,'Invalid ingest key');
    if(!Array.isArray(b.destinations)||b.destinations.length<1||b.destinations.length>5)throw new RelayError(400,'Between 1 and 5 destinations are required');
    const dests:DestState[]=[];const seen=new Set<string>();
    for(const d of b.destinations as Array<{name?:unknown;url?:unknown}>){
      if(typeof d?.name!=='string'||!(LIVE_PROVIDERS as string[]).includes(d.name)||seen.has(d.name))throw new RelayError(400,'Invalid or duplicate destination name');
      const url=validateRtmpUrl(d.url);if(!url)throw new RelayError(400,`Destination ${d.name} has an invalid or disallowed address`);
      seen.add(d.name);dests.push({name:d.name,url,proc:null,status:'idle',restarts:0,error:'',startedAt:0,nextStartAt:0,confirmed:false,permanentlyFailed:false});
    }
    if(this.sessions.has(b.id))throw new RelayError(409,'Session already exists');
    for(const s of this.sessions.values())if(s.key===b.key)throw new RelayError(409,'Ingest key already in use');
    if(this.sessions.size>=this.cfg.maxSessions)throw new RelayError(503,'The relay is at capacity');
    this.sessions.set(b.id,{id:b.id,key:b.key,dests,state:'waiting',createdAt:this.deps.now(),graceStart:0,liveSent:false});
    return {id:b.id};
  }
  remove(id:string):boolean{
    const s=this.sessions.get(id);if(!s)return false;
    this.stopAll(s);this.sessions.delete(id);return true;
  }
  status(id:string){
    const s=this.sessions.get(id);if(!s)return null;
    return {state:s.state,destinations:s.dests.map(d=>({name:d.name,status:d.status,restarts:d.restarts,error:d.error}))};
  }
  /** MediaMTX HTTP authentication hook. Only registered ingest keys may publish; only this machine may read or call the API. */
  authorize(body:unknown):boolean{
    const r=body as {action?:unknown;path?:unknown;ip?:unknown;protocol?:unknown};
    if(!r||typeof r.action!=='string')return false;
    if(r.action==='publish'){
      if(typeof r.path!=='string')return false;
      const m=/^live\/([a-f0-9]{32})$/.exec(r.path);if(!m)return false;
      for(const s of this.sessions.values())if(s.key===m[1])return true;
      return false;
    }
    if(['read','api','metrics','pprof'].includes(r.action))return isLoopback(r.ip);
    return false;
  }

  async tick():Promise<void>{
    let ready:Set<string>;
    try{
      const res=await this.deps.fetch(`${this.cfg.mediamtxApi}/v3/paths/list?itemsPerPage=1000`,{signal:AbortSignal.timeout(3000)});
      if(!res.ok)throw Error('MediaMTX API '+res.status);
      const data=await res.json() as {items?:Array<{name:string;ready:boolean}>};
      ready=new Set((data.items||[]).filter(i=>i.ready).map(i=>i.name));
    }catch(e){this.deps.log('media server not reachable: '+(e instanceof Error?e.message:'unknown'));return;}   // never end sessions on our own outage
    const now=this.deps.now();
    for(const s of [...this.sessions.values()]){
      const live=ready.has(`live/${s.key}`);
      if(live){
        if(s.state!=='live'){s.state='live';s.graceStart=0;}
        if(!s.liveSent){s.liveSent=true;this.notify(s.id,'live');}
        for(const d of s.dests)this.maybeStart(s,d,now);
      }else if(s.state==='live'){
        s.state='grace';s.graceStart=now;                      // encoder dropped: keep destinations open briefly for a reconnect
      }else if(s.state==='grace'&&now-s.graceStart>this.cfg.graceMs){
        this.stopAll(s);this.sessions.delete(s.id);this.notify(s.id,'ended');
      }else if(s.state==='waiting'&&now-s.createdAt>this.cfg.waitTtlMs){
        this.stopAll(s);this.sessions.delete(s.id);this.notify(s.id,'expired');
      }
      // confirm destinations that have stayed connected long enough
      if(s.state!=='waiting')for(const d of s.dests)if(d.status==='running'&&!d.confirmed&&now-d.startedAt>=this.cfg.liveConfirmMs){d.confirmed=true;this.notify(s.id,'destination_live',d.name);}
    }
  }

  maybeStart(s:Session,d:DestState,now:number){
    if(d.proc||d.permanentlyFailed||now<d.nextStartAt)return;
    const args=buildFfmpegArgs(this.cfg.inputFor(s.key),d.url);
    const proc=this.deps.spawn('ffmpeg',args);
    d.proc=proc;d.status='running';d.startedAt=now;d.confirmed=false;d.error='';
    let tail:string[]=[];
    proc.stderr?.on('data',(chunk:any)=>{tail=[...tail,...String(chunk).split('\n').map(x=>x.trim()).filter(Boolean)].slice(-5);});
    proc.on('error',(err:Error)=>this.onExit(s,d,proc,-1,['could not start ffmpeg: '+err.message]));
    proc.on('exit',(code:number|null)=>this.onExit(s,d,proc,code,tail));
  }
  onExit(s:Session,d:DestState,proc:ProcLike,code:number|null,tail:string[]){
    if(d.proc!==proc)return;                                    // stale process (already replaced or stopped on purpose)
    d.proc=null;
    if(!this.sessions.has(s.id))return;
    if(code===0){d.status='idle';d.nextStartAt=this.deps.now()+this.cfg.restartDelayMs;return;}   // input ended cleanly; do not respawn in a tight loop
    d.status='failed';d.error=redactSecrets(tail.join(' | ')).slice(0,300)||`ffmpeg exited with code ${code}`;
    d.restarts++;
    if(d.restarts>this.cfg.maxRestarts){d.permanentlyFailed=true;this.notify(s.id,'destination_failed',d.name,d.error);return;}
    d.nextStartAt=this.deps.now()+Math.min(30000,this.cfg.restartDelayMs*2**(d.restarts-1));
  }
  stopAll(s:Session){
    for(const d of s.dests){const p=d.proc;d.proc=null;d.status='idle';if(p){try{p.kill('SIGTERM');}catch{/* already gone */}}}
  }

  notify(sessionId:string,event:string,destination?:string,detail?:string){
    const p=this.send(sessionId,event,destination,detail).catch(e=>this.deps.log(`webhook ${event} failed: ${e instanceof Error?e.message:'unknown'}`)).finally(()=>this.pending.delete(p));
    this.pending.add(p);
  }
  async send(sessionId:string,event:string,destination?:string,detail?:string){
    const ts=this.deps.now();const eventKey=destination?`${event}:${destination}`:event;
    const body=JSON.stringify({sessionId,event,destination:destination||null,detail:detail?redactSecrets(detail):null});
    let lastErr:unknown;
    for(let attempt=1;attempt<=3;attempt++){
      try{
        const res=await this.deps.fetch(this.cfg.webhookUrl,{method:'POST',headers:{'content-type':'application/json','x-relay-timestamp':String(ts),'x-relay-signature':relaySignature(this.cfg.webhookSecret,ts,sessionId,eventKey)},body,signal:AbortSignal.timeout(8000)});
        if(res.ok)return;lastErr=Error('HTTP '+res.status);
        if(res.status>=400&&res.status<500&&res.status!==429)return;   // our API rejected it; retrying will not help
      }catch(e){lastErr=e;}
      await new Promise(r=>setTimeout(r,Math.min(2000,300*attempt)));
    }
    throw lastErr;
  }
  async flush(){await Promise.all([...this.pending]);}
}
