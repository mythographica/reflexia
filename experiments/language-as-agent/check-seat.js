'use strict';
// Run in an isolated build namespace with loopback ports 9229, 9230, 19229 free.
// Exercise the same pipes as docker exec, using child processes in one namespace.
const {spawn}=require('node:child_process');
const assert=require('node:assert/strict');
const {setTimeout:delay}=require('node:timers/promises');
const {once}=require('node:events');
const children=new Set();

function start(...args) {
  const child=spawn(process.execPath,args,{stdio:['pipe','pipe','inherit']});
  children.add(child);
  child.once('exit',()=>children.delete(child));
  child.out='';
  child.stdout.on('data',s=>{child.out+=s;});
  return child;
}
function attach(){
  return start('-e',`require('./went').attach(mode=>require('node:child_process').spawn(
    process.execPath,['pipe.js',mode],{stdio:['pipe','pipe','inherit']}),19229)`);
}
async function wait(p,s){
  for(let i=0;i<200;i++){
    if(p.out.includes(s))return;
    if(p.exitCode!==null)break;
    await delay(50);
  }
  throw Error('Missing '+s+' in '+p.out);
}
async function detach(p){
  const done=once(p,'exit');
  p.stdin.write('.exit\n');
  assert.equal((await done)[0],0);
}
async function run(){
  const room=start('--inspect=127.0.0.1:9229','room.js','--went');
  room.stdin.write('Status\n');
  await wait(room,'"ready"');
  const p=attach();
  await wait(p,'went >');
  p.stdin.write("await me.defineOperator('twice', f=>x=>f(f(x)))\nawait went.begin()\n");
  await wait(p,'A is waiting');
  room.stdin.write('Status\n');
  await wait(room,'"waiting"');
  p.stdin.write("await went.adopt()\nawait went.across('maximum',[8,3,7,6])\n");
  await wait(p,'Checked and resumed');
  const [target]=await (await fetch('http://127.0.0.1:19229/json/list')).json();
  const url=new URL(target.webSocketDebuggerUrl);
  assert.equal(url.host,'127.0.0.1:19229');
  const ws=new WebSocket(url);
  try {
    await new Promise((ok,no)=>{
      ws.onopen=()=>ws.send(JSON.stringify({id:1,method:'Runtime.evaluate',
        params:{expression:'went.me.here.twice(x=>x+1)(3)'}}));
      ws.onmessage=m=>JSON.parse(m.data).result?.result?.value===5?ok():no(Error(m.data));
      ws.onerror=no;
    });
  } finally {ws.close();}
  await detach(p);
  const q=attach();
  await wait(q,'went >');
  q.stdin.write('me.reflect().operators\n');
  await wait(q,'twice');
  await detach(q);
  room.stdin.write('Status\n');
  await wait(room,'"adopted"');
  assert.equal(room.out.trim().split('\n').length,3);
  console.log('went REPL, CDP, reconnect and room isolation passed');
}
const timer=setTimeout(()=>{
  for(const child of children)child.kill();
  process.exit(1);
},45000);
run().catch(e=>{console.error(e);process.exitCode=1;}).finally(()=>{
  clearTimeout(timer);
  for(const child of children)child.kill();
});
