'use strict';
const dispatch = require('./dispatch.node');
const {createAgent}=require('./index');

async function demo() {
  const me = createAgent().self;
  const prompt = {
    me, readings:[10,14,9,22,18], result:null,
    actions:[async function derive() {
      await this.me.defineOperator('across', f=>xs=>
        xs.slice(2).map((right,i)=>f(right,xs[i])));
      const delta=this.me.here.across((a,b)=>a-b);
      this.actions.push(function applyDelta() {
        this.result=delta(this.readings);
        return this;
      });
    }, function stop() { return this.result; }]
  };
  // Fixtures stand in for model output. Each turn sees a snapshot of live actions.
  const step = (...scores)=>dispatch(prompt,Float32Array.from(scores),[...prompt.actions]);
  await step(1,0);
  const receiver = step(-Infinity,0,1);
  if (receiver !== prompt) throw Error('Lost prompt identity');
  const result = step(-Infinity,1,0);
  console.log({sameObject:receiver===prompt, lineage:me.reflect().graph.at(-1),result});
  return result;
}
if(require.main===module) demo().catch(e=>{console.error(e);process.exitCode=1;});
module.exports={dispatch,demo};
