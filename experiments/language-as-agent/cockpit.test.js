'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {execFileSync}=require('node:child_process');
const {pilot}=require('./pilot');
const {infer,derive}=require('./operators');
test('ambiguous and impossible pairings remain unresolved',()=>{
  assert.throws(()=>infer([['add',[3,4,5],[7,9]]]),/Ambiguous/);
  assert.throws(()=>infer([['subtract',[3,4],[12]]]),/No consistent/);
  assert.deepEqual(derive(infer([['subtract',[8,2,4],[6,-2]]]))((x,y)=>x/y)([8,2,4]),[4,0.5]);
});
test('wrong peer proposal is rejected without consuming the need',async()=>{
  const a=pilot(()=>{});
  await a.begin();
  for(const offset of [1,2]) a.receive({kind:'offer',name:'across',rule:{offset,reverse:false}});
  await assert.rejects(a.adopt(0),/private checks/);
  assert.deepEqual(a.look().operators,[]);
  assert.deepEqual(a.look().needs,['stride']);
  assert.deepEqual(await a.adopt(1),[-1,8,9]);
  assert.deepEqual(a.look().needs,[]);
  assert.deepEqual(a.me.here.across(Math.min)([8,3,7,6]),[7,3]);
});
test('operators are inherited and local',async()=>{
  const a=pilot(()=>{}), b=pilot(()=>{});
  await a.me.defineOperator('twice',f=>x=>f(f(x)));
  await a.me.defineOperator('compose',(f,g)=>x=>f(g(x)));
  assert.equal(a.me.here.compose(a.me.here.twice(Math.sqrt),Math.abs)(-81),3);
  assert.equal(b.me.here.twice,undefined);
  assert.throws(()=>a.me.here.twice(42),TypeError);
  await assert.rejects(a.me.defineOperator('twice',()=>{}),/occupied/);
});
test('two actual worker REPLs complete the handoff',()=>{
  const output=execFileSync(process.execPath,[require.resolve('./cockpit'),'--demo'],{timeout:25000,encoding:'utf8'});
  assert.match(output,/verified .*result.*-1,8,9.*reuse.*8,6/);
});
