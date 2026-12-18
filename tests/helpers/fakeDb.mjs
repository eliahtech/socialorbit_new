// A tiny in-memory stand-in for the Supabase query builder. It REJECTS unknown tables and columns, so a typo in a column
// name fails a test instead of failing in production.
export function fakeDb(schema,seed={},hooks={}){
  const tables={};for(const t of Object.keys(schema))tables[t]=(seed[t]||[]).map(r=>({...r}));
  let n=0;const newId=()=>`00000000-0000-4000-8000-${String(++n).padStart(12,'0')}`;
  const log=[];
  function from(table){
    if(!schema[table])throw Error('unknown table '+table);
    const cols=schema[table];const checkCols=(list,what)=>{for(const c of list)if(!cols.includes(c))throw Error(`unknown column ${table}.${c} (${what})`)};
    const st={op:'select',filters:[],payload:null,sel:null,order:null,limit:null,single:false,maybe:false};
    const match=row=>st.filters.every(([k,col,v])=>k==='eq'?row[col]===v:k==='neq'?row[col]!==v:k==='in'?v.includes(row[col]):k==='lte'?String(row[col])<=String(v):true);
    const run=()=>{
      log.push({table,op:st.op,payload:st.payload,filters:st.filters.map(f=>f.slice())});
      for(const [,c] of st.filters)checkCols([c],'filter');
      let rows;
      if(st.op==='insert'){
        const list=Array.isArray(st.payload)?st.payload:[st.payload];rows=[];
        for(const r of list){
          checkCols(Object.keys(r),'insert');
          const row={id:newId(),created_at:new Date().toISOString(),...r};
          if(hooks.beforeInsert){const err=hooks.beforeInsert(table,row,tables);if(err)return {data:null,error:err}}
          tables[table].push(row);rows.push(row);
        }
      }else if(st.op==='update'){
        checkCols(Object.keys(st.payload),'update');rows=tables[table].filter(match);rows.forEach(r=>Object.assign(r,st.payload));
      }else if(st.op==='delete'){
        rows=tables[table].filter(match);tables[table]=tables[table].filter(r=>!rows.includes(r));
      }else{
        rows=tables[table].filter(match);
        if(st.order)rows=[...rows].sort((a,b)=>(a[st.order.col]>b[st.order.col]?1:-1)*(st.order.asc?1:-1));
        if(st.limit!=null)rows=rows.slice(0,st.limit);
      }
      if(st.sel&&st.sel!=='*')checkCols(st.sel.split(',').map(x=>x.trim()),'select');
      const project=r=>st.sel&&st.sel!=='*'?Object.fromEntries(st.sel.split(',').map(x=>x.trim()).map(c=>[c,r[c]])):{...r};
      const out=rows.map(project);
      if(st.single||st.maybe){
        if(out.length===0)return st.single?{data:null,error:{message:'no rows',code:'PGRST116'}}:{data:null,error:null};
        return {data:out[0],error:null};
      }
      return {data:st.op==='select'||st.sel?out:null,error:null};
    };
    const api={
      select(sel='*'){st.sel=sel;return api},insert(p){st.op='insert';st.payload=p;return api},update(p){st.op='update';st.payload=p;return api},delete(){st.op='delete';return api},
      eq(c,v){st.filters.push(['eq',c,v]);return api},neq(c,v){st.filters.push(['neq',c,v]);return api},in(c,v){st.filters.push(['in',c,v]);return api},lte(c,v){st.filters.push(['lte',c,v]);return api},
      order(col,o={}){st.order={col,asc:o.ascending!==false};return api},limit(n){st.limit=n;return api},
      single(){st.single=true;return api},maybeSingle(){st.maybe=true;return api},
      then(res,rej){try{return Promise.resolve(run()).then(res,rej)}catch(e){return Promise.reject(e).then(res,rej)}}
    };
    return api;
  }
  return {from,tables,log};
}
