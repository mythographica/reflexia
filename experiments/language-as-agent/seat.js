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
    // A previously recorded socket may already be dead; never hold the seat for a corpse.
    if(active && active.destroyed) active=undefined;
    if(active) {
      socket.end('went is already attached.\r\n');
      const timer=setTimeout(()=>{if(!socket.destroyed) socket.destroy();},500);
      timer.unref();
      return;
    }
    active=socket;
    const release=()=>{if(active===socket) active=undefined;};
    socket.on('close',release);
    socket.on('end',release);
    socket.write('Reflexia / went   ·   await went.status()   ·   me.reflect()   ·   .exit to detach\r\n');
    const shell=repl.start({input:socket,output:socket,prompt:'went > ',
      terminal:true, useGlobal:false, useColors:true, ignoreUndefined:true});
    // readline re-emits socket read errors on the REPLServer; without a listener it crashes the room.
    shell.on('error',()=>{release();socket.destroy();});
    socket.on('close',()=>{try{shell.close();}catch{}});
    socket.on('end',()=>{socket.end();});
    Object.defineProperties(shell.context,{went:{value:went},me:{value:went.me}});
    shell.on('exit',()=>{
      release();
      socket.end();
      // readline pauses its input on exit; force teardown if EOF does not complete promptly.
      const timer=setTimeout(()=>{if(!socket.destroyed) socket.destroy();},500);
      timer.unref();
    });
  });
  server.listen(path);
  return ()=>{releaseAll();server.close();delete globalThis.went;
    function releaseAll(){if(active)active.destroy();active=undefined;}};
}
module.exports={seat};
