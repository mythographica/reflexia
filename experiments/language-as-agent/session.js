'use strict';
const {createAgent}=require('./');
const {task}=require('./live');
const assert=require('node:assert/strict');

async function session() {
  const root=createAgent({live:true}).self;
  const next=root.nextNeed();
  const done=root.act(task);
  const need=await next;
  return root.act(async function(){
    console.log('Pending',need.name,'in PID',process.pid);
    const sorted=a=>[...a].sort((x,y)=>x-y);
    await assert.rejects(this.offer(need.name,'middle','series','number',
      a=>sorted(a)[Math.floor(a.length/2)]),/No matching/);
    assert.equal(this.here,root);
    assert.equal(this.reflect().needs.length,1);
    console.log('Rejected upper middle. Still waiting.');
    const plan=await this.offer(need.name,'median','series','number',a=>{
      const b=sorted(a), n=b.length;
      return (b[Math.floor((n-1)/2)]+b[Math.floor(n/2)])/2;
    });
    console.log('Accepted',plan);
    assert.equal(await done,5.5);
    assert.equal(this.reflect().needs.length,0);
    assert.equal(this.here.median([17,11,24]),17);
    const latency=await this.tools.latency('ms=30\nms=4\nms=9',{
      examples:[['ms=1\nms=12\nms=4',4]],checks:[['ms=20\nms=10',15]]
    });
    console.log('Latency',latency,this.reflect().events.at(-1).plan);
    assert.equal(latency,9);
    return this.reflect();
  });
}
if (require.main===module) session().catch(e=>{console.error(e);process.exitCode=1;});
module.exports={session};
