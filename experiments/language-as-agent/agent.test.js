'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {createAgent} = require('./');
const {growth,peak,log} = require('./demo');

test('an activity acquires a word, retains a prefix and reuses it', async()=>{
  const a = createAgent(), root = a.self;
  await root.act(async function(){
    assert.equal(this,root);
    assert.equal(await this.tools.growth(log(120,130,80),growth),-40);
    const first = a.self;
    assert.equal(root.growth,undefined);
    assert.deepEqual(first.skill1(log(7,11,8)),[4,-3]);
    assert.equal(await this.tools.peakStep(log(4,8,7),peak),4);
    assert.equal(a.self.growth,first.growth);
    assert.equal(a.self.growth(log(3,10)),7);
    assert.deepEqual(a.definition('peakStep').plan,['skill1','max']);
    assert.equal(a.describe().graph.at(-1).path,'Agent.Form1.Form2.Form3');
    assert.ok(a.describe().events.some(e=>e.event==='rejected' && e.plan.includes('last')));
  });
});
test('failed search leaves the head unchanged and allows retry', async()=>{
  const a=createAgent(), before=a.self;
  await assert.rejects(a.tools.measure([2],{examples:[[[2],2]],checks:[[[2],3]]}),/No matching/);
  assert.equal(a.self,before);
  assert.equal('measure' in a.tools,false);
  assert.equal(await a.tools.measure(log(1,8),growth),7);
});
test('concurrent calls share one acquisition', async()=>{
  const a=createAgent();
  assert.deepEqual(await Promise.all([a.tools.x(log(1,5),growth),a.tools.x(log(5,2))]),[4,-3]);
  assert.equal(a.describe().events.filter(e=>e.name==='x' && e.event==='acquired').length,1);
});
test('reflection and typos do not create skills', async()=>{
  const a=createAgent();
  assert.equal(await a.tools,a.tools);
  assert.equal(JSON.stringify(a.tools),'{}');
  await assert.rejects(a.tools.typo(''),/needs examples/);
  assert.equal(a.describe().events.length,0);
});
test('runtime guards, protected definition, independent agents', async()=>{
  const a=createAgent(), b=createAgent();
  await assert.rejects(a.tools.x(5,growth),TypeError);
  assert.equal('x' in a.tools,false);
  await a.tools.x(log(0,4),growth);
  assert.throws(()=>{a.definition('x').plan=[];},TypeError);
  await assert.rejects(a.tools.x('rss=oops'),TypeError);
  assert.equal(b.self.x,undefined);
  assert.equal(await b.tools.x([2,-6],{examples:[[[3,-1],-1]],checks:[[[1,4],1]]}),-6);
});
test('new field and arbitrary name, no log-specific tool supplied',async()=>{
  const a=createAgent();
  assert.equal(await a.tools.zeta('cache=6144',{examples:[['cache=1024',1]],checks:[['cache=4096',4]]}),6);
  assert.deepEqual(a.definition('skill1').plan,['column(cache)','first']);
  assert.deepEqual(a.definition('zeta').plan,['skill1','divide1024']);
});

test('live proposal, correction, resumption and transfer',async()=>{
  const state=await require('./session').session();
  assert.deepEqual(state.events.at(-1).plan,['column(ms)','median']);
  assert.ok(state.events.some(e=>e.event==='declined'));
  assert.equal(state.graph.length,4);
});
test('pending tasks permit independent learning, cancellation and retry',async()=>{
  const me=createAgent({live:true}).self;
  const impossible={examples:[[[1],2]],checks:[[[1],1]]};
  const calls=Promise.allSettled([me.tools.foo([2],impossible),me.tools.foo([3])]);
  assert.equal(await me.tools.bar(log(4,8),growth),4);
  assert.equal(me.reflect().needs.length,1);
  assert.equal(me.cancel('foo'),true);
  assert.deepEqual((await calls).map(r=>r.status),['rejected','rejected']);
  assert.equal(await me.tools.foo(log(8,3),growth),-5);
});
