'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {dispatch,demo}=require('./native');
test('newly derived closure works in a subsequent turn',async()=>{
  assert.deepEqual(await demo(),[-1,8,9]);
});
test('preserves receiver, promise and exception identity',async()=>{
  const prompt={token:Symbol()}, p=Promise.resolve(prompt);
  const call=f=>dispatch(prompt,new Float32Array([1]),[f]);
  assert.equal(call(function(){return this;}),prompt);
  assert.equal(call(()=>p),p);
  const bad=new Error('original');
  assert.throws(()=>call(()=>{throw bad;}),e=>e===bad);
});
test('invalid choices never invoke an action',()=>{
  let n=0;
  const fn=()=>n++;
  for(const scores of [[0,0],[1],[NaN,1],[-Infinity,-Infinity],[0,Infinity]])
    assert.throws(()=>dispatch({},Float32Array.from(scores),[fn,fn]),TypeError);
  assert.equal(n,0);
});
