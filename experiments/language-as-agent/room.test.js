'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {execFileSync}=require('node:child_process');
test('room runs without a REPL, preserves phase and admits only the adopted action',()=>{
  const input=['Adopt','process.exit(1)','Across maximum [1,2,3]','Status',
    'Begin','Status','Adopt','Across maximum [8,3,7,6]','Across add [2]',
    'Across add [1,2,3,4]','Status'].join('\n')+'\n';
  const lines=execFileSync(process.execPath,[require.resolve('./room')],
    {input,encoding:'utf8',timeout:30000}).trim().split('\n');
  assert.equal(lines.length,11);
  assert.equal(JSON.parse(lines[3]).phase,'ready');
  assert.deepEqual(JSON.parse(lines[5]).A.needs,['stride']);
  assert.match(lines[6],/\[-1,8,9\]/);
  assert.equal(lines[7],'[8,6]');
  assert.equal(lines[8],'Invalid series');
  assert.equal(lines[9],'[4,6]');
  assert.equal(JSON.parse(lines[10]).phase,'adopted');
});
