import http from 'node:http';
import net from 'node:net';

export function walletProcessClient(socketPath) {
  return input => new Promise((resolve,reject) => {
    const req = http.request({socketPath,path:'/derive',method:'POST',headers:{'Content-Type':'application/json'}}, res => {
      let body = '';
      res.on('data',chunk => { body += chunk; if (body.length > 4096) req.destroy(new Error('Invalid wallet response')); });
      res.on('error',() => reject(new Error('Wallet process unavailable')));
      res.on('end',() => {
        try { if (res.statusCode !== 200) throw new Error(); resolve(JSON.parse(body)); }
        catch { reject(new Error('Wallet derivation failed')); }
      });
    });
    req.setTimeout(4000,() => req.destroy());
    req.on('error',() => reject(new Error('Wallet process unavailable')));
    req.end(JSON.stringify(input));
  });
}

// Readiness only: opens/closes a local connection without deriving any address.
export function walletProcessReachable(socketPath) {
  return new Promise(resolve => {
    const socket=net.createConnection({path:socketPath});
    let settled=false;
    const finish=value=>{if(settled)return;settled=true;socket.destroy();resolve(value);};
    socket.setTimeout(500);
    socket.once('connect',()=>finish(true));
    socket.once('error',()=>finish(false));
    socket.once('timeout',()=>finish(false));
  });
}
