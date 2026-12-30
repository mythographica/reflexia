'use strict';

const net = require('node:net');
const repl = require('node:repl');
const {createAgent} = require('./index');
const {createTypesCollection} = require('mnemonica');

// Both listeners bind only to the isolated container's loopback interface.
// Never couple its input to the room's stdin, model or Markdown parser.
function seat(path, controls) {
  const Went = createTypesCollection().define('Went', function () {
    this.me = createAgent({live:true}).self;
    this.notes = new Map();
    Object.assign(this, controls);
  });
  const went = new Went();
  Object.defineProperty(globalThis,'went',{value:went, configurable:true});
  let active;
  const server = net.createServer(socket=>{
    socket.on('error',()=>socket.destroy());
    if(active) return socket.end('went is already attached.\r\n');
    active=socket;
    socket.on('close',()=>{active=undefined;});
    socket.write('Reflexia / went   ·   await went.status()   ·   me.reflect()   ·   .exit to detach\r\n');
    const shell=repl.start({input:socket,output:socket,prompt:'went > ',
      terminal:true, useGlobal:false, useColors:true, ignoreUndefined:true});
    Object.defineProperties(shell.context,{went:{value:went},me:{value:went.me}});
    shell.on('exit',()=>socket.end());
  });
  server.listen(path);
  return ()=>{active?.destroy();server.close();delete globalThis.went;};
}
module.exports={seat};
