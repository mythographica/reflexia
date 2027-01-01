'use strict';
const {isDeepStrictEqual: same} = require('node:util');

function kind(x) {
  if (typeof x === 'string') return 'text';
  if (Number.isFinite(x)) return 'number';
  if (Array.isArray(x) && x.length && Array.from(x).every(Number.isFinite)) return 'series';
  throw new TypeError('Expected text, finite number or non-empty numeric series');
}
function operation(name, input, output, fn) {
  return Object.freeze({name, input, output, run(x) {
    if (kind(x) !== input) throw new TypeError(name + ' expects ' + input);
    const y = fn(x);
    if (kind(y) !== output) throw new TypeError(name + ' must return ' + output);
    return y;
  }});
}

// Derive selectors from the task itself. No list of known log fields.
function atoms(sample) {
  const ops = [];
  if (typeof sample === 'string') {
    const keys = new Set(Array.from(sample.matchAll(/\b([a-zA-Z_]\w*)=/g), m => m[1]));
    for (const key of keys) {
      ops.push(operation('column(' + key + ')','text','series', text =>
        text.trim().split(/\r?\n/).map(line => {
          const values = line.split(/\s+/).filter(t => t.startsWith(key + '='));
          if (values.length !== 1) throw new TypeError('Expected one ' + key + ' per row');
          const raw = values[0].slice(key.length+1);
          if (!raw) throw new TypeError('Empty ' + key);
          return Number(raw);
        })));
    }
  }
  for (const [name, fn] of Object.entries({
    first: a => a[0], last: a => a.at(-1),
    min: a => a.reduce((x,y)=>Math.min(x,y)),
    max: a => a.reduce((x,y)=>Math.max(x,y)),
    sum: a => a.reduce((x,y)=>x+y)
  })) ops.push(operation(name,'series','number',fn));
  ops.push(operation('differences','series','series',a=>a.slice(1).map((v,i)=>v-a[i])),
    operation('abs','number','number',Math.abs),
    operation('divide1024','number','number',x=>x/1024),
    operation('multiply1024','number','number',x=>x*1024));
  return ops;
}

function synthesize(name, {examples, checks}, learned, report) {
  if (!examples?.length || !checks?.length) throw Error('Supply examples and separate checks');
  const input = kind(examples[0][0]), output = kind(examples[0][1]);
  const cases = [...examples,...checks];
  for (const [x,y] of cases)
    if (kind(x)!==input || kind(y)!==output) throw new TypeError('Inconsistent contract');
  const vocabulary = [...learned,...atoms(examples[0][0])];
  const queue = [{path:[], values:cases.map(([x])=>x), type:input}];
  let attempts = 0;
  for (const {path,values,type} of queue) {
    for (const op of vocabulary) {
      if (op.input !== type) continue;
      if (++attempts > 4096) throw Error('Search budget exceeded');
      let next;
      try { next = values.map(op.run); }
      catch (e) { if (e instanceof TypeError) continue; throw e; }
      const steps = [...path,op];
      if (op.output === output && examples.every(([,y],i)=>same(next[i],y))) {
        const plan = Object.freeze(steps.map(s=>s.name));
        if (checks.every(([,y],i)=>same(next[i+examples.length],y))) {
          return {steps, plan, attempts, tool:operation(name,input,output,
            x=>steps.reduce((value,step)=>step.run(value),x))};
        }
        report({event:'rejected',name,plan});
      }
      if (steps.length < 4) queue.push({path:steps,values:next,type:op.output});
    }
  }
  throw Object.assign(Error('No matching composition for ' + name),{code:'NO_PLAN'});
}
module.exports = {synthesize, operation, atoms};
