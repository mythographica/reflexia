'use strict';
const {isDeepStrictEqual:same}=require('node:util');
const {operation}=require('./synthesis');

// A small space of higher-order programs. No JS source crosses the channel.
function derive({offset,reverse}) {
  if (!Number.isInteger(offset) || offset<1 || offset>32 || typeof reverse!=='boolean')
    throw TypeError('Invalid pairing rule');
  return f=>{
    if (typeof f!=='function') throw TypeError('Expected a binary function');
    return operation('pair','series','series',xs=>
      xs.slice(offset).map((right,i)=>reverse ? f(xs[i],right) : f(right,xs[i]))).run;
  };
}
const operands = Object.freeze({
  subtract:(a,b)=>a-b, add:(a,b)=>a+b, multiply:(a,b)=>a*b,
  maximum:Math.max, minimum:Math.min
});
function infer(cases) {
  if (!Array.isArray(cases) || !cases.length) throw Error('Provide examples');
  const matches=[];
  for(let offset=1;offset<=32;offset++) for(const reverse of [false,true]) {
    const rule={offset,reverse};
    const fits=cases.every(([op,x,y])=>{
      if(!Object.hasOwn(operands,op)) throw TypeError('Unknown operand');
      if(x.length<=offset) return false;
      return same(derive(rule)(operands[op])(x),y);
    });
    if(fits) matches.push(rule);
  }
  if(matches.length!==1) throw Error(matches.length ?
    'Ambiguous direction. Give a noncommutative example.' : 'No consistent pairing');
  return Object.freeze(matches[0]);
}
module.exports={infer,derive,operands};
