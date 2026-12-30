'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {execFileSync}=require('node:child_process');

test('Kimi can acquire and use a named constructor independently of A and B',()=>{
  const learn={name:'Learn',word:'Lag',examples:[['subtract',[3,9,4,12],[1,3]]],check:['subtract',[8,2,5,9,7],[-3,7,2]]};
  const frame=(type,text)=>'!kimi '+JSON.stringify({type,text});
  const act=a=>frame('resume',JSON.stringify(a));
  const input=[frame('start','first'),act({...learn,check:['subtract',[3,4,5],[42]]}),
    frame('inspect'),act(learn),act({name:'Say',text:'Ready'}),'Status',
    frame('start','again'),act({name:'Lag',op:'maximum',xs:[8,3,7,6]}),
    act({name:'constructor'}),act({name:'Say',text:'done'}),frame('inspect')].join('\n')+'\n';
  const lines=execFileSync(process.execPath,[require.resolve('./room')],{input,encoding:'utf8',timeout:30000})
    .trim().split('\n').map(s=>JSON.parse(s));
  assert.deepEqual(lines[2].words,{});
  assert.equal(lines[4].reply,'Ready');
  assert.deepEqual(lines[5].A.operators,[]);
  assert.deepEqual(lines[5].B.operators,[]);
  assert.equal(lines[6].messages[1].content,'first');
  assert.deepEqual(JSON.parse(lines[7].messages.at(-1).content.split('observation: ')[1]).result,[8,6]);
  assert.match(lines[8].messages.at(-1).content,/Unavailable/);
  assert.equal(lines[10].history,2);
  assert.deepEqual(lines[10].words.Lag,{offset:2,reverse:false});
});
