'use strict';
// The room has its own entry point. Never feed messages to cockpit.js or a REPL.
const {Worker, parentPort, workerData, isMainThread}=require('node:worker_threads');
const {createInterface}=require('node:readline');

function worker() {
  const {pilot}=require('./pilot');
  const {createTypesCollection}=require('mnemonica');
  const proposals=[];
  const api=pilot(message=>proposals.push(message));
  const Root=createTypesCollection().define('Room',function(){});
  let current=new Root();
  if(workerData==='A') {
    const Begin=Root.define('Begin',async function(){
      await api.begin();
      return this;
    });
    const Adopt=Begin.define('Adopt',async function(){
      this.result=await api.adopt();
      return this;
    });
    // Across is unavailable until adoption, even if a message names it.
    Adopt.define('Across',function(op,xs){
      this.result=api.me.here.across(api.operands[op])(xs);
    });
  }
  parentPort.on('message',async ({name,args})=>{
    try {
      let result;
      if(name==='Status') result=api.look();
      else if(name==='Receive') await api.receive(args[0]);
      else {
        const next=await new current[name](...args);
        result=next.result;
        if(name!=='Across') current=next;
      }
      parentPort.postMessage({result,packets:proposals.splice(0)});
    } catch {
      parentPort.postMessage({error:true});
    }
  });
}

function endpoint(id) {
  const thread=new Worker(id==="Kimi"?require.resolve("./kimi"):id==="k185"?require.resolve("./k185"):__filename,{workerData:id});
  thread.on('error',()=>process.exit(1));
  // One outstanding request per worker. The room loop serializes commands.
  return {
    call(name,...args) {
      return new Promise((resolve,reject)=>{
        thread.once('message',r=>r.error?reject(Error('worker failed')):resolve(r));
        thread.postMessage({name,args});
      });
    },
    close:()=>thread.terminate()
  };
}
async function room() {
  const a=endpoint('A'), b=endpoint('B');
  let phase='ready', kimi, k185;
  const craft=require('./craft').createCraftSpace({enqueue: serial});
  const boot=require('./bootstrap').createBootstrap({factoryDir:process.env.BOOT_FACTORY_DIR || '/app/factories'});
  async function handle(text) {
    if(text.startsWith('!boot ')){
      try { return JSON.stringify(await boot.handle(JSON.parse(text.slice(6)))); }
      catch { return JSON.stringify({ok:false,error:'Invalid bootstrap request'}); }
    }
    if(text.startsWith('!k185 ')){
      try {
        k185??=endpoint('k185');
        const req=JSON.parse(text.slice(5));
        let bridgedTapAt='';
        // Bridge main-thread inner clock taps into idle worker ticks; cursor advances only on worker ack.
        if(req&&req.type==='tick'&&!req.chat&&!req.innerPrompt){
          const clk=globalThis.__k185InnerClock;
          if(clk&&Array.isArray(clk.taps)&&clk.taps.length){
            const deliveredAt=globalThis.__k185InnerClockDeliveredAt||'';
            const tap=clk.taps.find(t=>t&&t.at&&String(t.at)>deliveredAt);
            if(tap){
              const q=tap.q||tap.text||'';
              if(q){ req.innerPrompt=String(q); bridgedTapAt=String(tap.at); }
            }
          }
        }
        const r=await k185.call('K185',req);
        if(bridgedTapAt&&r.result&&r.result.acceptedInner){
          globalThis.__k185InnerClockDeliveredAt=bridgedTapAt;
        }
        return JSON.stringify(r.result);
      } catch { return JSON.stringify({ok:false,error:'k185 request failed'}); }
    }
    if(text.startsWith('!http ')){
      try {
        const q=JSON.parse(text.slice(6));
        if(!q || q.method!=='GET' || typeof q.path!=='string') return JSON.stringify({status:405,body:{error:'GET only'}});
        return JSON.stringify(craft.handleHttp(q.path));
      } catch { return JSON.stringify({status:400,body:{error:'Bad request'}}); }
    }
    if(text.startsWith('!craft ')){
      try { return JSON.stringify(craft.handle(JSON.parse(text.slice(7)))); }
      catch { return JSON.stringify({ok:false,error:'Invalid JSON craft request'}); }
    }
    // Private protocol on stdin. The host never forwards raw log lines here.
    if(text.startsWith('!kimi ')){
      try {
        const input=JSON.parse(text.slice(6));
        if(input.type==='start') input.room=JSON.parse(await handle('Status'));
        kimi??=endpoint('Kimi');
        return JSON.stringify((await kimi.call('Kimi',input)).result);
      } catch {return JSON.stringify({error:'Invalid worker request'});}
    }
    if(text==='Status'){
      const [x,y]=await Promise.all([a.call('Status'),b.call('Status')]);
      return JSON.stringify({phase,A:x.result,B:y.result});
    }
    if(text==='Begin' && phase==='ready'){
      const request=await a.call('Begin');
      const offer=await b.call('Receive',request.packets[0]);
      await a.call('Receive',offer.packets[0]);
      phase='waiting';
      return 'A is waiting. B proposed '+JSON.stringify(offer.packets[0].rule)+
        '. Run @reflexia Adopt to check and use it.';
    }
    if(text==='Adopt' && phase==='waiting'){
      const answer=await a.call('Adopt');
      phase='adopted';
      return 'Checked and resumed '+JSON.stringify(answer.result)+
        '. Try @reflexia Across maximum [8,3,7,6]';
    }
    const match=/^Across (add|subtract|multiply|maximum|minimum) (\[[-0-9., eE+]+\])$/.exec(text);
    if(match && phase==='adopted'){
      let xs;
      try { xs=JSON.parse(match[2]); } catch {return 'Invalid series';}
      if(!Array.isArray(xs)||xs.length<3||xs.length>32||
        !xs.every(x=>Number.isFinite(x)&&Math.abs(x)<=1e12))return 'Invalid series';
      return JSON.stringify((await a.call('Across',match[1],xs)).result);
    }
    return 'Phase '+phase+'. Use Status, Begin, Adopt, then Across maximum [8,3,7,6].';
  }
  // Share one serialized queue between the host and local operator.
  let tail=Promise.resolve();
  function serial(fn){
    const job=tail.then(fn);
    tail=job.catch(()=>{});
    return job;
  }
  let detach;
  if(process.argv.includes('--went')){
    // Reserve stdout for the transport, including while using DevTools.
    globalThis.console=new (require('node:console').Console)(process.stderr);
    detach=require('./seat').seat({host:'127.0.0.1',port:9230},{
      status:()=>serial(async()=>JSON.parse(await handle('Status'))),
      kimi:()=>serial(async()=>kimi?(await kimi.call('Kimi',{type:'inspect'})).result:null),
      begin:()=>serial(()=>handle('Begin')),
      adopt:()=>serial(()=>handle('Adopt')),
      across:(op,xs)=>serial(async()=>{
        if(!['add','subtract','multiply','minimum','maximum'].includes(op) ||
            !Array.isArray(xs)||xs.length>32||!xs.every(Number.isFinite))
          throw TypeError('Expected an operand and numeric series');
        const result=await handle('Across '+op+' '+JSON.stringify(xs));
        if(!result.startsWith('[')) throw Error(result);
        return JSON.parse(result);
      })
    });
  }
  try {
    for await(const line of createInterface({input:process.stdin,crlfDelay:Infinity})) {
      if(line.length>(line.startsWith('!kimi ')?65536:line.startsWith('!k185 ')?2097152:line.startsWith('!craft ')?16384:line.startsWith('!boot ')?16384:line.startsWith('!http ')?2048:512)) {process.stdout.write('Command too long\n');continue;}
      process.stdout.write((await serial(()=>handle(line)))+'\n');
    }
  } finally {detach?.();await Promise.all([a.close(),b.close(),kimi?.close(),k185?.close()]);}
}
if(!isMainThread)worker();
else room().catch(()=>{console.error('Room stopped. Restart from ready.');process.exitCode=1;});
