'use strict';
const {createTypesCollection} = require('mnemonica');
const {BaseClass,FieldConstructor} = require('typeomatica');
const {MnemonicaAnalyzer} = require('@mnemonica/tactica');
const {synthesize, operation, atoms} = require('./synthesis');

class Definition extends BaseClass {
  constructor({tool,plan,attempts}) {
    super();
    this.tool = new FieldConstructor(tool);
    this.plan = new FieldConstructor(plan);
    this.attempts = new FieldConstructor(attempts);
  }
}

// Tactica reads an in-memory declaration of the proposed lineage.
// Never execute the generated source.
function reflect(names) {
  let source = "import {define} from 'mnemonica'; const Agent=define('Agent',function(){});";
  let parent = 'Agent';
  for (const [i,name] of names.entries()) {
    const type = 'Form' + (i+1);
    source += '\nconst '+type+'='+parent+".define('"+type+"',async function(fn){this."+name+"=fn;return this});";
    parent = type;
  }
  const analyzer = new MnemonicaAnalyzer();
  const result = analyzer.analyzeSource(source);
  const graph = analyzer.getGraph().getAllTypes().map(t=>({
    path:t.fullPath, fields:[...t.properties.keys()]
  }));
  let path = 'Agent';
  for (const [i,name] of names.entries()) {
    path += '.Form' + (i+1);
    if (!graph.some(t=>t.path===path && t.fields.includes(name)))
      throw Error('Tactica did not resolve ' + name);
  }
  if (result.errors.length) throw Error('Invalid type projection');
  return graph;
}

function createAgent({live=false}={}) {
  const listeners = new Set();
  const waiting = new Map(), pending = new Map();
  const words=()=>Array.from(learned.values(),d=>d.tool).filter(t=>!t.operator);
  function defineOperator(name,build,description='local JS') {
    return enqueue(async()=>{
      if (typeof name!=='string' || !tools[name] || learned.has(name) || pending.has(name))
        throw Error('Reserved or occupied name');
      if(typeof build!=='function') throw TypeError('Expected an operator');
      const run=(...operands)=>{
        if(!operands.length || operands.some(f=>typeof f!=='function'))
          throw TypeError('Expected function operands');
        const result=build(...operands);
        if(typeof result!=='function') throw TypeError('Operator must derive a function');
        return result;
      };
      await acquire(name,{tool:Object.freeze({name,operator:true,run}),
        plan:Object.freeze([description]),attempts:0});
      return name;
    });
  }
  function inspect(sample) {
    return structuredClone({graph,events,
      operators:Array.from(learned.values(),d=>d.tool).filter(t=>t.operator).map(t=>t.name),
      vocabulary:[...atoms(sample),...words()]
        .map(({name,input,output})=>({name,input,output})),
      needs:Array.from(waiting.values(),w=>w.need)});
  }
  function enqueue(work) {
    const job=tail.then(work);
    tail=job.then(()=>{},()=>{});
    return job;
  }
  function pause(name,x,contract) {
    return new Promise((resolve,reject)=>{
      const need=structuredClone({name,contract});
      waiting.set(name,{need,x,resolve,reject});
      report({event:'waiting',name});
      for (const listener of listeners) listener(structuredClone(need));
      listeners.clear();
    });
  }
  function cancel(name) {
    const w=waiting.get(name);
    if (!w) return false;
    waiting.delete(name);
    report({event:'cancelled',name});
    w.reject(Error('Cancelled '+name));
    return true;
  }
  // Trusted JS only. No lock is held while a proposal is outstanding.
  function offer(name,word,input,output,fn) {
    return enqueue(async()=>{
      const w=waiting.get(name);
      if (!w) throw Error('No pending need '+name);
      if (!tools[word] || typeof word!=='string' || learned.has(word) ||
          pending.has(word) || atoms(w.need.contract.examples[0][0]).some(t=>t.name===word))
        throw Error('Reserved or occupied word');
      const primitive=operation(word,input,output,v=>fn(Array.isArray(v)?Object.freeze([...v]):v));
      let candidate;
      try {
        candidate=synthesize(name,w.need.contract,[primitive,...words()],report);
        if (!candidate.steps.includes(primitive)) throw Error('Unused proposal');
        candidate.tool.run(w.x);
      } catch(error) {
        report({event:'declined',name,word,reason:error.message});
        throw error;
      }
      waiting.delete(name);
      try {
        await acquire(word,{tool:primitive,plan:Object.freeze(['supplied JS']),attempts:0});
        await acquire(name,candidate);
        const answer=current[name](w.x);
        w.resolve(answer);
        return candidate.plan;
      } catch(error) {w.reject(error); throw error;}
    });
  }
  let Type = createTypesCollection().define('Agent',function(){
    Object.defineProperties(this,{
      defineOperator:{value:defineOperator},
      nextNeed:{value:()=>new Promise(resolve=>listeners.add(resolve))},
      here:{get:()=>current}, reflect:{value:inspect}, offer:{value:offer}, cancel:{value:cancel}
    });
    Object.defineProperty(this,'tools',{get:()=>tools});
    Object.defineProperty(this,'act',{value:async function(task) {
      return task.call(this);
    }});
  });
  let current = new Type();
  const learned = new Map(), events = [];
  let graph = reflect([]), tail = Promise.resolve();
  const report = e => events.push(Object.freeze(e));
  async function acquire(name,candidate) {
      const definition = new Definition(candidate);
      const nextGraph = reflect([...learned.keys(),name]);
      const form = 'Form' + (learned.size+1);
      const Next = Type.define(form,async function(fn) {
        Object.defineProperty(this,name,{value:fn,enumerable:true});
        return this;
      });
      const successor = await new current[form](definition.tool.run);
      if (!(successor instanceof Type) || successor[name] !== definition.tool.run)
        throw Error('Broken lineage');
      current = successor;
      Type = Next;
      graph = nextGraph;
      learned.set(name,definition);
      report({event:'acquired',name,form,plan:definition.plan,attempts:definition.attempts});
  }
  // Serialize changes to the head. Concurrent calls re-check the live vocabulary.
  function request(name,x,contract) {
    if (learned.has(name)) return Promise.resolve().then(()=>current[name](x));
    if (pending.has(name)) return pending.get(name).then(()=>current[name](x));
    const job = enqueue(async ()=>{
      if (learned.has(name)) return current[name](x);
      if (!contract) throw Error('Unknown operation ' + name + ' needs examples');
      const candidate = synthesize(name,contract,words(),report);
      candidate.tool.run(x); // validate real input before publishing anything
      // Give a reusable prefix its own word when a longer expression
      // crosses a type boundary. Keep learned operations as atomic words.
      const steps = candidate.steps;
      if (steps.length >= 3 && !learned.has(steps[0].name)) {
        const prefix = steps.slice(0,-1), last = steps.at(-1);
        let id = learned.size + 1;
        while (learned.has('skill'+id) || name === 'skill'+id) id++;
        const word = 'skill'+id;
        const tool = operation(word,steps[0].input,last.input,
          value=>prefix.reduce((v,step)=>step.run(v),value));
        await acquire(word,{tool,plan:Object.freeze(prefix.map(s=>s.name)),attempts:0});
        candidate.plan = Object.freeze([word,last.name]);
        candidate.tool = operation(name,tool.input,last.output,v=>last.run(tool.run(v)));
      }
      await acquire(name,candidate);
      return current[name](x);
    }).catch(error=>{
      if (!live || error.code!=='NO_PLAN') throw error;
      return pause(name,x,contract);
    }).finally(()=>pending.delete(name));
    pending.set(name,job);
    return job;
  }
  const tools = new Proxy(Object.create(null),{
    get(_,name) {
      if (typeof name !== 'string' || (/^skill[0-9]+$/.test(name) && !learned.has(name)) || !/^[a-z][a-zA-Z0-9]*$/.test(name) ||
          ['then','catch','finally','inspect','toJSON'].includes(name) ||
          name in Object.prototype || (!learned.has(name) && name in current)) return;
      return (x,contract)=>request(name,x,contract);
    },
    has:(_,name)=>learned.has(name)
  });
  return Object.freeze({tools, get self(){return current;},
    describe:()=>structuredClone({graph,events}), definition:name=>learned.get(name)});
}
module.exports = {createAgent};
