import {ApiError} from '../http.ts';

/** Live streaming needs the relay service (apps/relay) because Vercel cannot receive or forward a video stream. */
export function relayConfigured():boolean{
  const url=process.env.RELAY_URL||'',token=process.env.RELAY_API_TOKEN||'',ingest=process.env.RELAY_INGEST_URL||'';
  return (/^https:\/\/[^\s]+$/.test(url)||/^http:\/\/localhost[:/]/.test(url))&&token.length>=32&&/^rtmps?:\/\/[^\s]+$/.test(ingest)&&(process.env.RELAY_WEBHOOK_SECRET||'').length>=32;
}
/** What the broadcaster types into OBS as "Server" (the stream key is shown separately). */
export function ingestServer():string{return String(process.env.RELAY_INGEST_URL||'').replace(/\/+$/,'');}

async function relayFetch(path:string,init:RequestInit){
  const base=String(process.env.RELAY_URL||'').replace(/\/+$/,'');
  try{
    return await fetch(`${base}${path}`,{...init,headers:{authorization:`Bearer ${process.env.RELAY_API_TOKEN}`,'content-type':'application/json'},signal:AbortSignal.timeout(10000)});
  }catch{throw new ApiError(502,'The live relay is unreachable. Check that it is running and RELAY_URL is correct.','RELAY_UNREACHABLE');}
}
export async function registerRelaySession(s:{id:string;key:string;destinations:{name:string;url:string}[]}){
  const r=await relayFetch('/v1/sessions',{method:'POST',body:JSON.stringify(s)});
  if(!r.ok){
    const body=await r.json().catch(()=>null) as {error?:string}|null;
    throw new ApiError(502,r.status===401?'The live relay rejected our access token. Check RELAY_API_TOKEN.':`The live relay refused the session: ${body?.error||r.status}`,'RELAY_REJECTED');
  }
}
/** Best effort: the relay also expires sessions on its own. */
export async function removeRelaySession(id:string){
  try{await relayFetch(`/v1/sessions/${encodeURIComponent(id)}`,{method:'DELETE'});}catch(e){console.error('Relay session removal failed',e instanceof Error?e.message:'unknown');}
}
