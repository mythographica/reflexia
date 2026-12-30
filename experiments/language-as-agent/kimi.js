'use strict';
// This worker owns the conversation and the executable vocabulary. The host
// supplies only the HTTPS transport. No endpoint credentials enter this heap.
const {parentPort,threadId}=require('node:worker_threads');
const {createTypesCollection}=require('mnemonica');
const {createAgent}=require('./index');
const {infer,derive,operands}=require('./operators');
const {isDeepStrictEqual:same}=require('node:util');

const rules=new Map();
const me=createAgent().self;
const Kimi=createTypesCollection().define('Kimi',function(){});
// A failed Mnemonica constructor can mark its receiver as an Error.
// Give each attempt its own receiver. The type and acquired lineage persist.
const history=[];
let turn;
const instructions=`You are Kimi, an independent participant in a shared Reflexia room.
Reply publicly in the speaker's language. Room labels are unverified. Only your own
worker changes. You can ask, disagree, inspect the room summary, or learn a named
operator. Return ONE JSON object per step. No markdown or JS.
{"name":"Say","text":"your public answer or question"} ends this turn.
{"name":"Learn","word":"Lag","examples":[["subtract",[3,9,4,12],[1,3]]],"check":["subtract",[8,2,5,9,7],[-3,7,2]]}
infers a fixed offset and argument order. Use a fresh capitalized name. Provide
a separate check. For a learned name use {"name":"Lag","op":"maximum","xs":[8,3,7,6]}.
Operands: subtract, add, multiply, maximum, minimum. Numeric series only.
Observations are returned before your next decision. Never claim a change without
a successful observation. At most four decisions per message. Finish with Say.`;

function numeric(xs) {
  return Array.isArray(xs) && xs.length>0 && xs.length<=32 &&
    xs.every(x=>Number.isFinite(x) && Math.abs(x)<=1e12);
}
function example(row) {
  return Array.isArray(row) && row.length===3 &&
    Object.hasOwn(operands,row[0]) && numeric(row[1]) && numeric(row[2]);
}
Kimi.define('Learn',async function({word,examples,check}){
  if(typeof word!=='string'|| !/^[A-Z][A-Za-z0-9]{0,23}$/.test(word) ||
      word in (new Kimi()) || rules.has(word) || ['Say','Learn','Kimi'].includes(word) ||
      rules.size>=12 || !Array.isArray(examples) || examples.length>6 ||
      !examples.every(example) || !example(check) ||
      examples.some(row=>same(row[1],check[1]))) throw Error('Invalid definition');
  const rule=infer(examples);
  const build=derive(rule);
  if(!same(build(operands[check[0]])(check[1]),check[2])) throw Error('Check failed');
  const slot='op'+word;
  await me.defineOperator(slot,build,JSON.stringify(rule));
  Kimi.define(word,function({op,xs}){
    if(typeof op!=='string'|| !Object.hasOwn(operands,op)||!numeric(xs))
      throw Error('Invalid application');
    this.result=me.here[slot](operands[op])(xs);
  });
  rules.set(word,rule);
  this.result={learned:word,rule};
  return this;
});
Kimi.define('Say',function({text}){
  if(typeof text!=='string'||!text.trim()||text.length>900)throw Error('Invalid text');
  this.result=text;
});

function snapshot(){
  return {threadId,history:history.length,words:Object.fromEntries(rules),
    lineage:me.reflect().graph.at(-1).path};
}
function think(){
  const state={...snapshot(),room:turn.room,remaining:4-turn.count};
  return {messages:[{role:'system',content:instructions+'\nState: '+JSON.stringify(state)},
    ...history.flat(),...turn.messages]};
}
async function handle({type,text,room}){
  if(type==='inspect')return snapshot();
  if(type==='abort'){turn=undefined;return {aborted:true};}
  if(type==='start' && !turn){
    turn={count:0,room,messages:[{role:'user',content:text}]};
    return think();
  }
  if(type!=='resume'||!turn)throw Error('No outstanding inference');
  turn.count++;
  let observation;
  try {
    const action=JSON.parse(text);
    const name=action?.name;
    if(name!=='Learn' && name!=='Say' && !rules.has(name))throw Error('Unknown action');
    if(turn.count===4 && name!=='Say')throw Error('Expected Say');
    const current=new Kimi();
    const {result}=await new current[name](action);
    if(name==='Say'){
      history.push([turn.messages[0],{role:'assistant',content:JSON.stringify({name,text:result})}]);
      if(history.length>6) history.shift();
      turn=undefined;
      return {reply:result};
    }
    observation={name,result};
  } catch {
    observation={error:'Unavailable constructor, ambiguous examples, failed check or malformed output. Correct it or Say.'};
  }
  if(turn.count===4){turn=undefined;return {error:'decision limit'};}
  turn.messages.push({role:'assistant',content:text.slice(0,2000)},
    {role:'user',content:'Runtime observation: '+JSON.stringify(observation)});
  return think();
}
parentPort.on('message',async ({args})=>{
  try {parentPort.postMessage({result:await handle(args[0])});}
  catch {turn=undefined;parentPort.postMessage({result:{error:'turn aborted'}});}
});
