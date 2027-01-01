'use strict';
// Host side. No package install, no Docker port mapping, no host mount.
const net=require('node:net');
const {spawn}=require('node:child_process');

function attach(open,port=9229) {
  const peers=new Set();
  let stopped=false, terminal;
  function stop(code=0) {
    if(stopped)return;
    stopped=true;
    process.exitCode=code;
    server.close();
    for(const socket of peers)socket.destroy();
    terminal?.stdin.end();
    if(process.stdin.isTTY)process.stdin.setRawMode(false);
    process.stdin.pause();
  }
  const server=net.createServer(socket=>{
    peers.add(socket);
    const child=open('inspector');
    socket.on('error',()=>socket.destroy());
    socket.on('close',()=>{peers.delete(socket);child.stdin.end();});
    child.stdin.on('error',()=>socket.destroy());
    child.on('error',()=>socket.destroy());
    socket.pipe(child.stdin);
    child.stdout.pipe(socket);
  });
  server.maxConnections=6;
  server.on('error',e=>{console.error('Local inspector:',e.message);stop(1);});
  server.listen(port,'127.0.0.1',()=>{
    console.error('Inspector 127.0.0.1:'+server.address().port+' · Chrome chrome://inspect');
    terminal=open('seat');
    terminal.on('error',e=>{console.error(e.message);stop(1);});
    terminal.on('close',code=>stop(code??1));
    terminal.stdin.on('error',()=>stop(1));
    if(process.stdin.isTTY)process.stdin.setRawMode(true);
    process.stdin.pipe(terminal.stdin);
    terminal.stdout.pipe(process.stdout,{end:false});
  });
  for(const signal of ['SIGINT','SIGTERM','SIGHUP'])process.once(signal,()=>stop());
}
if(require.main===module){
  const env=Object.fromEntries(Object.entries(process.env)
    .filter(([key])=>!key.startsWith('KIMI_')&&!key.startsWith('CHAT3_')));
  attach(mode=>spawn('docker',['exec','-i','reflexia-room','node','/app/pipe.js',mode],
    {stdio:['pipe','pipe','inherit'],env}));
}
module.exports={attach};
