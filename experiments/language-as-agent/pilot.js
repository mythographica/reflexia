'use strict';
const {createAgent}=require('./');
const {infer,derive,operands}=require('./operators');
const {isDeepStrictEqual:same}=require('node:util');

function pilot(send) {
  const me=createAgent({live:true}).self;
  const inbox=[], published=new Map();
  let active;
  function receive(message) {
    if(message.kind==='ask') {
      const {name,examples}=message;
      try {
        const rule=infer(examples);
        return publish(name,rule);
      } catch(error) {send({kind:'note',text:error.message});}
    } else if(message.kind==='offer') {
      derive(message.rule);
      inbox.push(message);
    }
  }
  async function publish(name,rule) {
    if(!published.has(name)) {
      await me.defineOperator(name,derive(rule),JSON.stringify(rule));
      published.set(name,rule);
    }
    if(!same(published.get(name),rule)) throw Error('Conflicting rule');
    send({kind:'offer',name,rule});
  }
  async function begin() {
    if(active || me.here.stride) throw Error('Demo already started');
    const next=me.nextNeed();
    const contract={
      examples:[[[3,9,4,12],[1,3]]],
      checks:[[[8,2,5,9,7],[-3,7,2]],[[1,4,0],[-1]]]
    };
    active=me.act(async function(){
      return this.tools.stride([10,14,9,22,18],contract);
    });
    active.catch(()=>{});
    const need=await Promise.race([next,active.then(()=>{throw Error('Already solvable');})]);
    if(need.name!=='stride') throw Error('Unexpected concurrent need');
    send({kind:'ask',name:'across',examples:need.contract.examples.map(([x,y])=>['subtract',x,y])});
    return 'stride is pending';
  }
  async function adopt(i=0) {
    const message=inbox[i];
    if(!message || !active) throw Error('Start the task and wait for an offer');
    const {name,rule}=message;
    const build=derive(rule);
    // Test the transmitted rule against local cases the peer never saw.
    const need=me.reflect().needs.find(n=>n.name==='stride');
    if(!need) throw Error('No outstanding stride task');
    const fn=build(operands.subtract);
    if(!need.contract.checks.every(([x,y])=>same(fn(x),y))) throw Error('Failed private checks');
    await me.defineOperator(name,build,JSON.stringify(rule));
    await me.offer('stride','pairedDifference','series','series',me.here[name](operands.subtract));
    return active;
  }
  return {me,begin,adopt,receive,operands,infer,derive,
    look:()=>({operators:me.reflect().operators,needs:me.reflect().needs.map(n=>n.name),
      lineage:me.reflect().graph.at(-1).path,offers:structuredClone(inbox)}),
    say:text=>send({kind:'note',text:String(text)}),
    propose:(name,examples)=>publish(name,infer(examples))};
}
module.exports={pilot};
