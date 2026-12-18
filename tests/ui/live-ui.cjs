// Browser test for the Go Live page: real Chromium, real app.js, mocked API. Needs Playwright (npm i -g playwright).
const {chromium}=require(process.env.PLAYWRIGHT_PATH||'playwright');
const http=require('http'),fs=require('fs'),path=require('path');
const ROOT=path.resolve(__dirname,'../../apps/web/public');
const mime={'.html':'text/html','.js':'application/javascript','.css':'text/css','.png':'image/png','.ico':'image/x-icon','.json':'application/json'};
const server=http.createServer((req,res)=>{let p=decodeURIComponent(req.url.split('?')[0]);if(p==='/')p='/index.html';const f=path.join(ROOT,p);if(!f.startsWith(ROOT)||!fs.existsSync(f)||fs.statSync(f).isDirectory()){res.writeHead(404);return res.end('nf')}res.writeHead(200,{'content-type':mime[path.extname(f)]||'application/octet-stream'});fs.createReadStream(f).pipe(res)});
const WID='11111111-1111-4111-8111-111111111111',SID='22222222-2222-4222-8222-222222222222';
const YT_OK=['https://www.googleapis.com/auth/youtube.force-ssl'];
const accounts=[
 {id:'y1',provider:'youtube',display_name:'Good Channel',status:'connected',granted_scopes:YT_OK},
 {id:'y2',provider:'youtube',display_name:'Read Only Channel',status:'connected',granted_scopes:['https://www.googleapis.com/auth/youtube.readonly']},
 {id:'f1',provider:'facebook',display_name:'Page With Live',status:'connected',granted_scopes:['publish_video']},
 {id:'f2',provider:'facebook',display_name:'Page Without Live',status:'connected',granted_scopes:['pages_manage_posts']}];
const state={live:true,role:'owner',sessions:[],detail:null,calls:[],polls:0,createFail:false};
const reply=(route,status,json)=>route.fulfill({status,contentType:'application/json',body:JSON.stringify(json)});
(async()=>{
 await new Promise(r=>server.listen(0,r));const base='http://localhost:'+server.address().port;
 const browser=await chromium.launch();const ctx=await browser.newContext({serviceWorkers:'block'});const page=await ctx.newPage();
 const errors=[],dialogs=[];page.on('pageerror',e=>errors.push('PAGEERROR '+e.message));
 page.on('dialog',async d=>{dialogs.push(d.type()+':'+d.message());await d.accept()});
 await page.route('**/vendor/supabase.js',r=>r.fulfill({contentType:'application/javascript',body:`export function createClient(){return {auth:{getSession:async()=>({data:{session:{access_token:'t',user:{email:'me@example.com'}}}}),onAuthStateChange(){},signOut:async()=>{}},storage:{from:()=>({})}}}`}));
 await page.route('**/api/**',async route=>{
  const u=new URL(route.request().url()),p=u.pathname.replace(/^\/api/,''),m=route.request().method(),body=route.request().postData();state.calls.push(m+' '+p+(body?' '+body:''));
  if(p==='/config')return reply(route,200,{configured:true,supabaseUrl:'https://x.supabase.co',supabaseAnonKey:'k',mediaBucket:'b',payments:{},live:{enabled:state.live}});
  if(p==='/me')return reply(route,200,{profile:{display_name:'Me'}});
  if(p==='/workspaces'&&m==='GET')return reply(route,200,[{workspace:{id:WID,name:'WS'},role:state.role}]);
  if(p===`/w/${WID}/social`)return reply(route,200,accounts);
  if(p===`/w/${WID}/live`&&m==='GET')return reply(route,200,state.sessions);
  if(p===`/w/${WID}/live`&&m==='POST'){
   if(state.createFail)return reply(route,502,{error:'The live relay is unreachable. Check that it is running and RELAY_URL is correct.'});
   state.sessions=[{id:SID,title:JSON.parse(body).title,status:'ready',privacy:'public',created_at:new Date().toISOString()}];
   state.detail={id:SID,title:JSON.parse(body).title,description:'',status:'ready',error:null,destinations:[{provider:'youtube',status:'ready',watch_url:'https://www.youtube.com/watch?v=abc',error:null},{provider:'tiktok',status:'ready',watch_url:null,error:null},{provider:'facebook',status:'failed',watch_url:'javascript:alert(1)',error:'Facebook refused (200)'}],ingest:state.role==='viewer'?null:{server:'rtmp://live.example.com/live',key:'ab'.repeat(16)}};
   return reply(route,201,{id:SID,destinations:[{provider:'youtube',status:'ready',watchUrl:'https://www.youtube.com/watch?v=abc',error:null},{provider:'facebook',status:'failed',watchUrl:null,error:'Facebook refused (200)'},{provider:'tiktok',status:'ready',watchUrl:null,error:null}]});}
  if(p===`/w/${WID}/live/${SID}`&&m==='GET'){state.polls++;if(state.polls>=2&&state.detail.status==='ready'&&state.goLive){state.detail.status='live';state.detail.destinations[0].status='live'}return reply(route,200,state.detail)}
  if(p===`/w/${WID}/live/${SID}/end`&&m==='POST'){state.sessions=[{...state.sessions[0],status:'ended'}];state.detail=null;return reply(route,200,{ok:true,status:'ended'})}
  return reply(route,200,[]);
 });
 const results=[];const check=(name,ok,detail='')=>{results.push(ok);console.log((ok?'PASS ':'FAIL ')+name+(detail?'  -> '+detail:''))};
 const open=async()=>{await page.goto('about:blank');await page.goto(base+'/app.html#live');await page.waitForSelector('#app-content h2',{timeout:8000})};

 await open();
 await page.goto('about:blank');await page.goto(base+'/app.html#overview');await page.waitForSelector('#app-content h2',{timeout:8000});
 await page.click('a[data-page=live]');await page.waitForSelector('#live-form',{timeout:5000});
 check('sidebar link opens the Go Live page',/Go Live/.test(await page.$eval('#app-content h2',e=>e.textContent)));
 await open();
 check('form is shown when live is configured',await page.$('#live-form')!==null);
 const ytOpts=await page.$$eval('#live-youtube option',o=>o.map(x=>({t:x.textContent,d:x.disabled})));
 const fbOpts=await page.$$eval('#live-facebook option',o=>o.map(x=>({t:x.textContent,d:x.disabled})));
 check('YouTube channel with live permission is selectable',ytOpts.some(o=>/Good Channel/.test(o.t)&&!o.d));
 check('YouTube channel without it is disabled with an explanation',ytOpts.some(o=>/Read Only/.test(o.t)&&o.d&&/reconnect/i.test(o.t)),JSON.stringify(ytOpts.map(o=>o.t)));
 check('Facebook Page without publish_video is disabled',fbOpts.some(o=>/Without Live/.test(o.t)&&o.d)&&fbOpts.some(o=>/With Live/.test(o.t)&&!o.d));
 check('TikTok fields are hidden until requested',await page.$eval('#live-tiktok-fields',e=>e.hidden));
 check('TikTok stream key is a password field',await page.$eval('#live-tt-key',e=>e.type==='password'));

 await page.fill('#live-title','Friday <img src=x onerror=alert(1)> show');
 const before=state.calls.length;await page.click('#live-submit');await page.waitForTimeout(300);
 check('submitting with no platform is refused client-side',!state.calls.slice(before).some(c=>c.startsWith('POST')),/at least one platform/i.test(await page.evaluate(()=>document.body.innerText))?'message shown':'no message');

 await page.check('#live-tiktok-on');check('TikTok fields appear when ticked',!(await page.$eval('#live-tiktok-fields',e=>e.hidden)));
 await page.fill('#live-tt-url','rtmp://push.tiktokcdn.com/game');await page.fill('#live-tt-key','stream-abc-12345');
 await page.selectOption('#live-youtube','y1');await page.selectOption('#live-facebook','f1');
 state.goLive=true;state.polls=0;
 await page.click('#live-submit');await page.waitForSelector('#live-server',{timeout:5000});
 const post=state.calls.find(c=>c.startsWith('POST /w/')&&c.endsWith('{')===false&&c.includes('/live '));const sent=JSON.parse(post.slice(post.indexOf('{')));
 check('request carries the chosen accounts and TikTok details',sent.youtubeAccountId==='y1'&&sent.facebookAccountId==='f1'&&sent.tiktok.serverUrl==='rtmp://push.tiktokcdn.com/game'&&sent.tiktok.streamKey==='stream-abc-12345',JSON.stringify(sent).replace(/stream-abc-12345/,'***'));
 check('a failed destination is reported to the user',/Facebook: Facebook refused/.test(await page.evaluate(()=>document.body.innerText)));
 check('ingest server is shown',await page.$eval('#live-server',e=>e.value)==='rtmp://live.example.com/live');
 check('stream key is hidden by default',await page.$eval('#live-key',e=>e.type==='password'));
 await page.click('[data-reveal=live-key]');check('Show reveals the key',await page.$eval('#live-key',e=>e.type==='text'&&e.value.length===32));
 await page.click('[data-reveal=live-key]');check('Hide hides it again',await page.$eval('#live-key',e=>e.type==='password'));
 check('encoder instructions are shown',/Custom/.test(await page.$eval('#live-active',e=>e.innerText))&&/Start Streaming/.test(await page.$eval('#live-active',e=>e.innerText)));
 const links=await page.$$eval('#live-active a',a=>a.map(x=>({h:x.href,rel:x.rel,t:x.target})));
 check('only https watch links are rendered, with safe rel',links.length===1&&links[0].h.startsWith('https://www.youtube.com/')&&/noopener/.test(links[0].rel)&&links[0].t==='_blank',JSON.stringify(links));
 check('the title is escaped (no script ran, no element injected)',dialogs.length===0&&(await page.$('#live-active img'))===null&&/Friday <img/.test(await page.$eval('#live-active h3',e=>e.textContent)));
 check('initial status is Ready',/Ready/.test(await page.$eval('#live-active',e=>e.innerText)));
 await page.waitForFunction(()=>/You are live/.test(document.getElementById('live-active')?.innerText||''),null,{timeout:12000}).then(()=>check('status updates to live by itself',true)).catch(()=>check('status updates to live by itself',false));
 check('the destination shows as live',/live/i.test(await page.$$eval('#live-active .list-card',c=>c[0].innerText)));

 await page.click('#live-end');await page.waitForSelector('#live-form',{timeout:5000});
 check('ending asks for confirmation',dialogs.some(d=>/confirm:End this live/.test(d)));
 check('ending calls the API and returns to the form',state.calls.some(c=>c==='POST /w/'+WID+'/live/'+SID+'/end'));
 check('the recent list shows the ended live',/ended/i.test(await page.evaluate(()=>document.body.innerText)));

 state.createFail=true;await page.fill('#live-title','Second');await page.check('#live-tiktok-on');await page.fill('#live-tt-url','rtmp://push.tiktokcdn.com/game');await page.fill('#live-tt-key','stream-abc-12345');
 await page.click('#live-submit');await page.waitForTimeout(500);
 check('a server error is shown and the form stays usable',/relay is unreachable/.test(await page.evaluate(()=>document.body.innerText))&&!(await page.$eval('#live-submit',e=>e.disabled)));

 state.createFail=false;state.sessions=[];state.live=false;await open();
 check('not-configured state: explanation shown and no form',/not set up/.test(await page.evaluate(()=>document.body.innerText))&&(await page.$('#live-form'))===null);

 state.live=true;state.role='viewer';state.polls=0;state.goLive=false;state.sessions=[{id:SID,title:'Active',status:'ready',privacy:'public',created_at:new Date().toISOString()}];
 state.detail={id:SID,title:'Active',description:'',status:'ready',error:null,destinations:[{provider:'youtube',status:'ready',watch_url:null,error:null}],ingest:null};
 await open();await page.waitForSelector('#live-active h3');
 check('viewers never see the stream key',(await page.$('#live-key'))===null&&(await page.$('#live-server'))===null);
 check('no uncaught page errors',errors.length===0,errors.join(' | ').slice(0,300));
 await browser.close();server.close();
 const bad=results.filter(x=>!x).length;console.log(`\n${results.length-bad}/${results.length} passed`);process.exit(bad?1:0);
})().catch(e=>{console.error('HARNESS ERROR',e);process.exit(2)});
