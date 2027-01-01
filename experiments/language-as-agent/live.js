'use strict';
const {createAgent}=require('./');
const {log}=require('./demo');
const root=createAgent({live:true}).self;

async function task() {
  const growth=await this.tools.typicalStep(log(100,105,205,209,215),{
    examples:[[log(0,2,52,55),3]],
    checks:[[log(10,9,13,16,96),3.5],[log(2,7,5,4),-1]]
  });
  console.log('Resumed in PID',process.pid,'typical step',growth);
  return growth;
}
if (require.main===module) {
  console.log('PID',process.pid,'— use me.reflect(), me.offer(...), me.here and done');
  const done=root.act(task);
  done.catch(e=>console.log(e.message));
  setImmediate(()=>{
    const shell=require('node:repl').start({prompt:'agent> '});
    Object.assign(shell.context,{me:root,done,log});
  });
}
module.exports={task};
