import {ApiError,assert} from '../http.ts';
import {database} from '../db.ts';
import {env} from '../config.ts';
import {decryptToken,encryptToken,requireEncryptionKey} from '../../../../packages/core/src/security.ts';
import {generateIngestKey,joinRtmp,validateRtmpUrl,liveScopeCheck} from '../../../../packages/core/src/live.ts';
import {youtubeMetadata} from '../../../../packages/core/src/youtube.ts';
import {refreshGoogleToken} from './publisher.ts';
import {removeRelaySession,registerRelaySession,ingestServer} from './relay.ts';

export type Db=ReturnType<typeof database>;

export function serverKey(){
  try{return requireEncryptionKey(env.ENCRYPTION_KEY_HEX);}
  catch{throw new ApiError(503,'The server encryption key is missing or invalid. Set ENCRYPTION_KEY_HEX to exactly 64 hexadecimal characters in the Vercel environment variables, then redeploy.','ENCRYPTION_KEY_INVALID');}
}
export async function accessTokenFor(account:{id:string;provider:string},db:Db=database()){
  const cred=await db.from('oauth_credentials').select('access_token_ciphertext,refresh_token_ciphertext,expires_at').eq('account_id',account.id).maybeSingle();
  assert(!cred.error&&cred.data,409,'This account has no stored credentials. Reconnect it.','TOKEN_UNAVAILABLE');
  const key=serverKey();let token=decryptToken(cred.data.access_token_ciphertext,key);
  if(account.provider==='youtube'&&cred.data.refresh_token_ciphertext&&(!cred.data.expires_at||Date.parse(cred.data.expires_at)<Date.now()+120000))
    token=await refreshGoogleToken(account.id,decryptToken(cred.data.refresh_token_ciphertext,key));
  return token;
}

/* ---------------- YouTube Live Streaming API ---------------- */
export function youtubeLiveError(reason:string):string{
  switch(reason){
    case 'liveStreamingNotEnabled':return 'Live streaming is not enabled on this YouTube channel. Turn it on in YouTube Studio (Go live); YouTube can take up to 24 hours to enable it.';
    case 'quotaExceeded':return 'The daily YouTube API quota is used up. Try again tomorrow.';
    case 'insufficientPermissions':case 'forbidden':case 'authError':case 'unauthorized':return 'YouTube refused the request. Reconnect YouTube and approve the live streaming permission.';
    case 'youtubeSignupRequired':return 'This Google account has no YouTube channel.';
    default:return `YouTube refused the request (${reason}).`;
  }
}
async function ytPost(token:string,path:string,body:unknown){
  const r=await fetch(`https://www.googleapis.com/youtube/v3/${path}`,{method:'POST',headers:{Authorization:`Bearer ${token}`,'Content-Type':'application/json'},body:body===null?undefined:JSON.stringify(body),signal:AbortSignal.timeout(20000)});
  const data=await r.json().catch(()=>null) as any;
  if(!r.ok)throw new ApiError(502,youtubeLiveError(String(data?.error?.errors?.[0]?.reason||data?.error?.status||r.status)),'PROVIDER_REJECTED');
  return data;
}
/** Creates a stream + a broadcast, binds them, and returns the RTMP ingest address. Auto-start/stop means the broadcast goes live when data arrives. */
export async function createYoutubeLive(token:string,p:{title:string;description:string;privacy:'public'|'unlisted'|'private'}){
  const meta=youtubeMetadata({title:p.title,body:p.description});
  const stream=await ytPost(token,'liveStreams?part=snippet,cdn,contentDetails',{snippet:{title:meta.snippet.title},cdn:{frameRate:'variable',ingestionType:'rtmp',resolution:'variable'},contentDetails:{isReusable:false}});
  const info=stream?.cdn?.ingestionInfo;
  assert(stream?.id&&info?.ingestionAddress&&info?.streamName,502,'YouTube did not return stream details');
  const broadcast=await ytPost(token,'liveBroadcasts?part=snippet,status,contentDetails',{
    snippet:{title:meta.snippet.title,description:meta.snippet.description,scheduledStartTime:new Date().toISOString()},
    status:{privacyStatus:p.privacy,selfDeclaredMadeForKids:false},
    contentDetails:{enableAutoStart:true,enableAutoStop:true,enableDvr:true,recordFromStart:true}});
  assert(broadcast?.id,502,'YouTube did not create the broadcast');
  try{await ytPost(token,`liveBroadcasts/bind?id=${encodeURIComponent(broadcast.id)}&part=id,contentDetails&streamId=${encodeURIComponent(stream.id)}`,null);}
  catch(e){await endYoutubeLive(token,broadcast.id);throw e;}
  const url=validateRtmpUrl(joinRtmp(String(info.ingestionAddress),String(info.streamName)));
  assert(url,502,'YouTube returned an unusable ingest address');
  return {externalId:String(broadcast.id),url,watchUrl:`https://www.youtube.com/watch?v=${broadcast.id}`};
}
export async function endYoutubeLive(token:string,broadcastId:string){
  try{await ytPost(token,`liveBroadcasts/transition?broadcastStatus=complete&id=${encodeURIComponent(broadcastId)}&part=status`,null);}
  catch(e){console.error('YouTube end failed (it may already be over)',e instanceof Error?e.message:'unknown');}
}

/* ---------------- Facebook Live Video API ---------------- */
export async function createFacebookLive(token:string,pageId:string,p:{title:string;description:string}){
  const body=new URLSearchParams({access_token:token,status:'LIVE_NOW',title:p.title.slice(0,255),description:p.description.slice(0,2000)});
  const r=await fetch(`https://graph.facebook.com/v27.0/${encodeURIComponent(pageId)}/live_videos`,{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:body.toString(),signal:AbortSignal.timeout(20000)});
  const data=await r.json().catch(()=>null) as any;
  if(!r.ok)throw new ApiError(502,`Facebook refused to create the live video (${data?.error?.code||r.status}). Check that the publish_video permission is approved for your app and granted for this Page.`,'PROVIDER_REJECTED');
  const url=validateRtmpUrl(data?.secure_stream_url||data?.stream_url);
  assert(data?.id&&url,502,'Facebook did not return a usable stream address');
  const permalink=typeof data.permalink_url==='string'&&data.permalink_url.startsWith('/')?`https://www.facebook.com${data.permalink_url}`:`https://www.facebook.com/${data.id}`;
  return {externalId:String(data.id),url,watchUrl:permalink};
}
export async function endFacebookLive(token:string,liveVideoId:string){
  try{
    await fetch(`https://graph.facebook.com/v27.0/${encodeURIComponent(liveVideoId)}`,{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:new URLSearchParams({access_token:token,end_live_video:'true'}).toString(),signal:AbortSignal.timeout(15000)});
  }catch(e){console.error('Facebook end failed (it may already be over)',e instanceof Error?e.message:'unknown');}
}

/* ---------------- session lifecycle ---------------- */
export type CreateLiveInput={title:string;description:string;privacy:'public'|'unlisted'|'private';youtubeAccountId?:string;facebookAccountId?:string;tiktok?:{serverUrl:string;streamKey:string}};
type Prepared={provider:'youtube'|'facebook'|'tiktok';accountId:string|null;status:'ready'|'failed';url?:string;externalId?:string;watchUrl?:string;error?:string};

async function endBroadcast(d:{provider:string;accountId:string|null;externalId?:string|null},db:Db){
  if(!d.externalId||!d.accountId)return;
  try{
    const token=await accessTokenFor({id:d.accountId,provider:d.provider},db);
    if(d.provider==='youtube')await endYoutubeLive(token,d.externalId);else if(d.provider==='facebook')await endFacebookLive(token,d.externalId);
  }catch(e){console.error('Could not end broadcast',d.provider,e instanceof Error?e.message:'unknown');}
}

/** Prepares each platform's broadcast, stores encrypted stream addresses, and registers the session with the relay. */
export async function createLiveSession(a:{workspaceId:string;userId:string;input:CreateLiveInput;db?:Db}){
  const db=a.db||database(),p=a.input,wid=a.workspaceId;
  assert(p.youtubeAccountId||p.facebookAccountId||p.tiktok,400,'Choose at least one platform to stream to');
  const key=serverKey();

  // Everything that needs no network call is validated first, before anything is created.
  let tiktokUrl:string|null=null;
  if(p.tiktok){tiktokUrl=validateRtmpUrl(joinRtmp(p.tiktok.serverUrl,p.tiktok.streamKey));assert(tiktokUrl,400,'The TikTok server URL or stream key looks invalid. Paste both exactly as shown in TikTok LIVE Studio.');}
  const loadAccount=async(accountId:string,provider:'youtube'|'facebook')=>{
    const label=provider==='youtube'?'YouTube':'Facebook';
    const r=await db.from('social_accounts').select('id,provider,provider_account_id,display_name,status,granted_scopes').eq('id',accountId).eq('workspace_id',wid).eq('provider',provider).maybeSingle();
    assert(!r.error&&r.data,404,`${label} account not found in this workspace`);
    assert(r.data.status==='connected',409,`${label} account is not connected`);
    const scope=liveScopeCheck(provider,r.data.granted_scopes);assert(scope.ok,403,scope.reason||'Missing permission','MISSING_PERMISSION');
    return r.data as {id:string;provider:string;provider_account_id:string};
  };
  const yt=p.youtubeAccountId?await loadAccount(p.youtubeAccountId,'youtube'):null;
  const fb=p.facebookAccountId?await loadAccount(p.facebookAccountId,'facebook'):null;

  const ingestKey=generateIngestKey();
  const created=await db.from('live_sessions').insert({workspace_id:wid,created_by:a.userId,title:p.title,description:p.description,privacy:p.privacy,status:'ready',ingest_key_ciphertext:encryptToken(ingestKey,key)}).select('id').single();
  if(created.error?.code==='23505')throw new ApiError(409,'A live session is already active in this workspace. End it before starting another.','LIVE_ALREADY_ACTIVE');
  assert(!created.error&&created.data,503,'Could not create the live session');
  const sessionId=created.data.id as string;

  const prepared:Prepared[]=[];
  if(yt){
    try{const t=await accessTokenFor(yt,db);prepared.push({provider:'youtube',accountId:yt.id,status:'ready',...await createYoutubeLive(t,{title:p.title,description:p.description,privacy:p.privacy})});}
    catch(e){prepared.push({provider:'youtube',accountId:yt.id,status:'failed',error:e instanceof ApiError?e.message:'Could not prepare the YouTube broadcast'});}
  }
  if(fb){
    try{const t=await accessTokenFor(fb,db);prepared.push({provider:'facebook',accountId:fb.id,status:'ready',...await createFacebookLive(t,fb.provider_account_id,{title:p.title,description:p.description})});}
    catch(e){prepared.push({provider:'facebook',accountId:fb.id,status:'failed',error:e instanceof ApiError?e.message:'Could not prepare the Facebook live video'});}
  }
  if(tiktokUrl)prepared.push({provider:'tiktok',accountId:null,status:'ready',url:tiktokUrl});

  await db.from('live_destinations').insert(prepared.map(d=>({session_id:sessionId,workspace_id:wid,provider:d.provider,account_id:d.accountId,status:d.status,rtmp_url_ciphertext:d.url?encryptToken(d.url,key):null,external_id:d.externalId||null,watch_url:d.watchUrl||null,error:d.error||null})));

  const ready=prepared.filter(d=>d.status==='ready'&&d.url);
  const abort=async(message:string,status:number,code:string):Promise<never>=>{
    for(const d of ready)await endBroadcast(d,db);
    await db.from('live_sessions').update({status:'failed',error:message.slice(0,300),ended_at:new Date().toISOString()}).eq('id',sessionId);
    throw new ApiError(status,message,code);
  };
  if(!ready.length)return abort(prepared.map(d=>`${d.provider}: ${d.error}`).join(' | ')||'No destination could be prepared',502,'NO_DESTINATION_READY');
  try{await registerRelaySession({id:sessionId,key:ingestKey,destinations:ready.map(d=>({name:d.provider,url:d.url!}))});}
  catch(e){return abort(e instanceof ApiError?e.message:'The live relay could not be reached',502,e instanceof ApiError?e.code:'RELAY_UNREACHABLE');}

  return {id:sessionId,destinations:prepared.map(d=>({provider:d.provider,status:d.status,watchUrl:d.watchUrl||null,error:d.error||null}))};
}

/** Session details. The ingest key is shown only to people who can start a stream, and only while the session is active. */
export async function getLiveSession(a:{id:string;workspaceId:string;role:string;db?:Db}){
  const db=a.db||database();
  const s=await db.from('live_sessions').select('id,title,description,status,privacy,created_at,started_at,ended_at,error,ingest_key_ciphertext').eq('id',a.id).eq('workspace_id',a.workspaceId).maybeSingle();
  assert(!s.error&&s.data,404,'Live session not found');
  const d=await db.from('live_destinations').select('provider,status,watch_url,error').eq('session_id',a.id).order('provider');
  const {ingest_key_ciphertext,...session}=s.data as any;
  const canSeeKey=['owner','admin','editor'].includes(a.role)&&['ready','live'].includes(session.status);
  return {...session,destinations:d.data||[],ingest:canSeeKey?{server:ingestServer(),key:decryptToken(ingest_key_ciphertext,serverKey())}:null};
}

export async function endLiveSession(a:{id:string;workspaceId:string;db?:Db}){
  const db=a.db||database();
  const s=await db.from('live_sessions').select('id,status').eq('id',a.id).eq('workspace_id',a.workspaceId).maybeSingle();
  assert(!s.error&&s.data,404,'Live session not found');
  if(['ended','failed'].includes(s.data.status))return {ok:true,status:s.data.status as string};
  await db.from('live_sessions').update({status:'ending'}).eq('id',a.id);
  await removeRelaySession(a.id);
  await finishSession(a.id,db);
  return {ok:true,status:'ended'};
}

/** Ends the platform broadcasts (best effort) and marks the session ended. Safe to call more than once. */
export async function finishSession(sessionId:string,db:Db=database()){
  const dests=await db.from('live_destinations').select('id,provider,account_id,external_id,status').eq('session_id',sessionId);
  for(const d of dests.data||[]){
    if(d.status==='failed'||d.status==='ended')continue;
    await endBroadcast({provider:d.provider,accountId:d.account_id,externalId:d.external_id},db);
  }
  await db.from('live_destinations').update({status:'ended'}).eq('session_id',sessionId).in('status',['ready','live','pending']);
  await db.from('live_sessions').update({status:'ended',ended_at:new Date().toISOString()}).eq('id',sessionId).in('status',['ready','live','ending']);
}
export async function applyRelayEvent(e:{sessionId:string;event:string;destination?:string|null;detail?:string|null},db:Db=database()){
  const s=await db.from('live_sessions').select('id,status').eq('id',e.sessionId).maybeSingle();
  if(s.error||!s.data)return;                                   // unknown session: acknowledge so the relay stops retrying
  if(e.event==='live'&&['ready','live'].includes(s.data.status)){
    await db.from('live_sessions').update({status:'live',started_at:new Date().toISOString()}).eq('id',e.sessionId).eq('status','ready');
  }else if(e.event==='destination_live'&&e.destination){
    await db.from('live_destinations').update({status:'live',error:null}).eq('session_id',e.sessionId).eq('provider',e.destination).eq('status','ready');
  }else if(e.event==='destination_failed'&&e.destination){
    await db.from('live_destinations').update({status:'failed',error:String(e.detail||'The destination rejected the stream').slice(0,300)}).eq('session_id',e.sessionId).eq('provider',e.destination);
  }else if(e.event==='ended'||e.event==='expired'){
    await finishSession(e.sessionId,db);
  }
}
/** Maintenance: nothing should stay "active" for more than a day, even if the relay lost track of it. */
export async function expireStaleLiveSessions(db:Db=database()){
  const cutoff=new Date(Date.now()-24*3600*1000).toISOString();
  const r=await db.from('live_sessions').select('id').in('status',['ready','live','ending']).lte('created_at',cutoff).limit(20);
  for(const s of r.data||[]){await removeRelaySession(s.id);await finishSession(s.id,db);}
}
