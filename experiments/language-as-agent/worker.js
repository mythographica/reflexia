'use strict';
const {parentPort:port,threadId}=require('node:worker_threads');
const {PassThrough,Writable}=require('node:stream');
const repl=require('node:repl');
const {pilot}=require('./pilot');
const input=new PassThrough();
const post=(kind,data)=>port.postMessage({kind,data});
const api=pilot(message=>post('peer',message));
const output=new Writable({write(chunk,enc,done){if(chunk.toString().trim()) post('print',chunk.toString());done();}});
const shell=repl.start({input,output,terminal:false,useGlobal:true,prompt:'',useColors:false,ignoreUndefined:true});
let respond;
function ask(question) {
  if(respond) throw Error('Already waiting for a reply');
  return new Promise(resolve=>{
    respond=resolve;
    post('question',String(question));
  });
}
Object.assign(shell.context,api,{threadId,ask,dispatch:require('./dispatch.node')});
shell.on('exit',()=>process.exit(0));
port.on('message',async msg=>{
  try {
    if(msg.kind==='answer') {
      if(!respond) throw Error('No question pending');
      const reply=respond;
      respond=undefined;
      reply(msg.data);
    }
    if(msg.kind==='line') input.write(msg.data+'\n');
    if(msg.kind==='peer') await api.receive(msg.data);
    if(msg.kind==='status') post('status',{threadId,...api.look()});
  } catch(e) {post('print',e.message+'\n');}
});
post('ready',threadId);
