// Pure helpers for multi-platform live streaming (no I/O; unit tested). Keep this file "erasable" TypeScript:
// the relay service runs it directly with Node's type stripping (no enums, no parameter properties).
import {createHmac,randomBytes,timingSafeEqual} from 'node:crypto';

export type LiveProvider='youtube'|'facebook'|'tiktok';
export const LIVE_PROVIDERS:LiveProvider[]=['youtube','facebook','tiktok'];
export const INGEST_KEY_RE=/^[a-f0-9]{32}$/;

/** The secret path segment the broadcaster's encoder publishes to: rtmp://relay/live/<key>. */
export function generateIngestKey():string{return randomBytes(16).toString('hex');}

function privateIpv4(host:string):boolean{
  const [a,b]=host.split('.').map(Number);
  return a===0||a===10||a===127||a>=224||(a===100&&b>=64&&b<=127)||(a===169&&b===254)||(a===172&&b>=16&&b<=31)||(a===192&&b===168)||(a===192&&b===0)||(a===198&&(b===18||b===19));
}
/**
 * Accepts only absolute rtmp:// or rtmps:// URLs that are safe to hand to ffmpeg:
 *  - a strict character allow-list (no spaces, quotes, brackets, pipes or backslashes, which would break the tee muxer syntax),
 *  - a public host: a real domain (alphabetic TLD) or a plain public dotted-quad IPv4. Hex/octal/decimal IP tricks and
 *    names such as localhost or *.internal are refused so a stream key field cannot be used to reach private services.
 * Returns the trimmed URL or null.
 */
export function validateRtmpUrl(input:unknown):string|null{
  if(typeof input!=='string')return null;
  const s=input.trim();
  if(s.length<12||s.length>2048)return null;
  const m=/^rtmps?:\/\/([A-Za-z0-9.-]+)(?::(\d{1,5}))?(?:\/[A-Za-z0-9._~%\/+=&?:-]*)?$/.exec(s);
  if(!m)return null;
  const host=m[1].toLowerCase(),port=m[2]?Number(m[2]):null;
  if(port!==null&&(port<1||port>65535))return null;
  if(host.startsWith('.')||host.endsWith('.')||host.includes('..')||host.length>253)return null;
  if(/^\d+\.\d+\.\d+\.\d+$/.test(host)){
    const parts=host.split('.');
    if(parts.some(p=>p.length>3||(p.length>1&&p.startsWith('0'))||Number(p)>255))return null;
    return privateIpv4(host)?null:s;
  }
  if(!host.includes('.'))return null;
  if(/(^|\.)(localhost|local|internal|lan|home|corp|intranet)$/.test(host))return null;
  const tld=host.slice(host.lastIndexOf('.')+1);
  if(!/^(xn--[a-z0-9-]{2,}|[a-z]{2,})$/.test(tld))return null;
  return s;
}
export function joinRtmp(base:string,key:string):string{return `${base.trim().replace(/\/+$/,'')}/${key.trim()}`;}

/**
 * Remux (no re-encoding) the relay's copy of the stream to ONE destination. The relay runs one ffmpeg process per
 * destination so that a rejected key or an outage on one platform can never interrupt the others.
 */
export function buildFfmpegArgs(input:string,url:string,opts:{realtime?:boolean}={}):string[]{
  if(!url)throw Error('A destination is required');
  return ['-hide_banner','-loglevel','warning','-nostdin',...(opts.realtime?['-re']:[]),'-fflags','+genpts','-i',input,
    '-map','0:v?','-map','0:a?','-c','copy','-f','flv',url];
}
/** Stream URLs contain secrets; never log them. */
export function redactSecrets(text:string):string{return text.replace(/rtmps?:\/\/\S+/gi,'[stream-url]');}

/* ----- relay -> API webhook authentication (signs fields, so no raw-body handling is needed) ----- */
export function relaySignature(secret:string,timestamp:number|string,sessionId:string,event:string):string{
  return createHmac('sha256',secret).update(`${timestamp}.${sessionId}.${event}`).digest('hex');
}
export function verifyRelaySignature(secret:string,timestamp:unknown,sessionId:string,event:string,signature:unknown,now:number=Date.now(),maxAgeMs:number=300000):boolean{
  const t=Number(timestamp);
  if(!secret||!Number.isFinite(t)||Math.abs(now-t)>maxAgeMs||typeof signature!=='string')return false;
  const want=Buffer.from(relaySignature(secret,t,sessionId,event)),got=Buffer.from(signature);
  return want.length===got.length&&timingSafeEqual(want,got);
}

/* ----- which OAuth permissions each platform needs for going live ----- */
function scopeList(granted:unknown):string[]{return Array.isArray(granted)?granted.map(String):typeof granted==='string'?granted.split(/[ ,]+/).filter(Boolean):[];}
export function liveScopeCheck(provider:'youtube'|'facebook',granted:unknown):{ok:boolean;reason?:string}{
  const list=scopeList(granted);
  if(provider==='youtube'){
    const ok=list.some(s=>/\/auth\/youtube(\.force-ssl)?$/.test(s));
    return ok?{ok:true}:{ok:false,reason:'Reconnect YouTube and approve the live streaming permission (youtube.force-ssl).'};
  }
  return list.includes('publish_video')?{ok:true}:{ok:false,reason:'Reconnect Facebook and approve the publish_video permission.'};
}
