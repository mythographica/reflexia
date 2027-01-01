'use strict';
const {Worker}=require('node:worker_threads');
const {createInterface}=require('node:readline');
const {inspect}=require('node:util');
const auto=process.argv.includes('--demo');
const workers={}, ready=new Set();
let selected='A',closing=false,rl,timer;
const help=`
  .start        A requests help from B with a suspended task
  .status       inspect both workers         .a / .b    switch REPL
  .adopt        A checks B's proposal and resumes the original call
  .quit         close both workers           .help      show this guide

  .reply text                     answer the selected worker
  await ask('Which goal matters?')
  look()                          current capabilities and requests
  me.reflect()                    full local history
  say('try a different operand')  send a message to the other worker
  me.here.across(Math.max)([8,3,7,6])      after adoption
  await me.defineOperator('twice', f => x => f(f(x)))
  me.here.twice(x=>x+1)(3)
`;
function show(label,data) {
  if(rl?.terminal) process.stdout.write('\r\x1b[2K');
  console.log('['+label+']',typeof data==='string'?data.trimEnd():inspect(data,{depth:6,colors:false}));
  if(rl?.terminal) rl.prompt(true);
}
function close(code=0) {
  if(closing)return;
  closing=true;
  process.exitCode=code;
  clearTimeout(timer);
  rl?.close();
  for(const w of Object.values(workers)) w.terminate();
}
function line(id,data) {workers[id].postMessage({kind:'line',data});}
function status() {for(const w of Object.values(workers)) w.postMessage({kind:'status'});}
function start() {
  console.log('Language as Agent  /  03     Two local Node.js REPLs');
  if(auto) return line('A','await begin()');
  console.log(help);
  rl=createInterface({input:process.stdin,output:process.stdout});
  function prompt() {rl.setPrompt(selected+' > ');rl.prompt();}
  rl.on('line',s=>{
    switch(s.trim()) {
      case '.a':case '.b':selected=s.trim()[1].toUpperCase();break;
      case '.start':line('A','await begin()');break;
      case '.adopt':line('A','await adopt()');break;
      case '.status':status();break;
      case '.help':console.log(help);break;
      case '.quit':case '.exit':return close();
      default:
        if(s.startsWith('.reply ')) workers[selected].postMessage({kind:'answer',data:s.slice(7)});
        else line(selected,s);
    }
    prompt();
  });
  rl.on('close',()=>close());
  rl.on('SIGINT',()=>close());
  prompt();
}
if(auto) timer=setTimeout(()=>{show('timeout','Demo failed');close(1);},20000);
for(const id of ['A','B']) {
  const other=id==='A'?'B':'A';
  const w=workers[id]=new Worker(require.resolve('./worker'));
  w.on('error',e=>{show(id,e.stack);close(1);});
  w.on('exit',code=>{if(!closing)close(code);});
  w.on('message',({kind,data})=>{
    if(closing)return;
    if(kind==='question')show(id+' asks',data+'  (.reply text in '+id+')');
    if(kind==='ready'){
      show(id,'online · thread '+data);
      ready.add(id);
      if(ready.size===2) start();
    }
    if(kind==='print'||kind==='status')show(id,data);
    if(kind==='peer'){
      show(id+' → '+other,data);
      workers[other].postMessage({kind,data});
      if(data.kind==='offer' && other==='A'){
        if(!auto)show('operator','Review with .status then .adopt or leave pending.');
        else line('A',"await (async()=>{const result=await adopt(); const reuse=me.here.across(Math.max)([8,3,7,6]); require('node:assert/strict').deepEqual([result,reuse],[[-1,8,9],[8,6]]); say('verified '+JSON.stringify({result,reuse}))})().catch(e=>say('failed '+e.message))");
      }
      if(auto&&data.kind==='note')close(data.text.startsWith('verified ')?0:1);
    }
  });
}
