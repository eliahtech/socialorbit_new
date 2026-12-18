import {createServer,type IncomingMessage,type ServerResponse,type Server} from 'node:http';
import {createHash,timingSafeEqual} from 'node:crypto';
import {RelayError,type RelayManager} from './relay.ts';

const digest=(s:string)=>createHash('sha256').update(s).digest();
export function bearerOk(header:unknown,token:string):boolean{
  if(!token||typeof header!=='string'||!header.startsWith('Bearer '))return false;
  return timingSafeEqual(digest(header.slice(7)),digest(token));
}
function readJson(req:IncomingMessage,limit=32768):Promise<unknown>{
  return new Promise((resolve,reject)=>{
    let size=0;const chunks:Buffer[]=[];
    req.on('data',(c:Buffer)=>{if(size>limit)return;size+=c.length;if(size>limit){chunks.length=0;reject(new RelayError(413,'Request too large'));return;}chunks.push(c);});   // keep draining so the 413 reply can be delivered; the socket is closed right after
    req.on('end',()=>{try{resolve(chunks.length?JSON.parse(Buffer.concat(chunks).toString('utf8')):{});}catch{reject(new RelayError(400,'Invalid JSON'));}});
    req.on('error',()=>reject(new RelayError(400,'Request aborted')));
  });
}
function send(res:ServerResponse,status:number,body:unknown){
  const headers:Record<string,string>={'content-type':'application/json','cache-control':'no-store'};
  if(status===413){headers.connection='close';res.on('finish',()=>res.socket?.destroy());}
  res.writeHead(status,headers);res.end(JSON.stringify(body));
}
function fail(res:ServerResponse,e:unknown){
  if(e instanceof RelayError)return send(res,e.status,{error:e.message});
  console.error('relay error',e instanceof Error?e.message:e);send(res,500,{error:'Internal error'});
}

/** Public control API (called by the SocialOrbit API over HTTPS with a bearer token). */
export function createControlServer(manager:RelayManager,apiToken:string):Server{
  return createServer(async(req,res)=>{
    try{
      const url=new URL(req.url||'/','http://x');
      if(req.method==='GET'&&url.pathname==='/healthz')return send(res,200,{ok:true,sessions:manager.sessions.size});
      if(!bearerOk(req.headers.authorization,apiToken))return send(res,401,{error:'Unauthorized'});
      if(req.method==='POST'&&url.pathname==='/v1/sessions'){return send(res,201,manager.register(await readJson(req)));}
      const m=/^\/v1\/sessions\/([0-9a-fA-F-]{36})$/.exec(url.pathname);
      if(m&&req.method==='GET'){const s=manager.status(m[1]);return s?send(res,200,s):send(res,404,{error:'Not found'});}
      if(m&&req.method==='DELETE'){manager.remove(m[1]);return send(res,200,{ok:true});}
      send(res,404,{error:'Not found'});
    }catch(e){fail(res,e);}
  });
}
/** MediaMTX authentication hook. Bind this to 127.0.0.1 only. */
export function createAuthServer(manager:RelayManager):Server{
  return createServer(async(req,res)=>{
    try{
      if(req.method!=='POST'||!req.url?.startsWith('/mtx-auth')){res.writeHead(404);return res.end();}
      const ok=manager.authorize(await readJson(req));
      res.writeHead(ok?200:401);res.end();
    }catch{res.writeHead(400);res.end();}
  });
}
