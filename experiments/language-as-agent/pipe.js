'use strict';
// Container side of docker exec -i. Never allocate a tty on the CDP pipe.
const net=require('node:net');
const target=process.argv[2]==='inspector'
  ? {host:'127.0.0.1',port:9229} : {host:'127.0.0.1',port:9230};
const socket=net.connect(target);
socket.on('error',e=>{ console.error(e.message);process.exitCode=1; });
socket.on('close',()=>{process.stdin.unpipe();process.stdin.pause();process.stdin.unref?.();});
process.stdout.on('error',()=>socket.destroy());
socket.pipe(process.stdout);
process.stdin.pipe(socket);
