import http from 'node:http';
import net from 'node:net';
import { dirname } from 'node:path';
import { chmod, lstat } from 'node:fs/promises';
import { walletIdentity, hdNetwork, HD_SCHEME } from './hdNetworks.js';
import { deriveHdAddress } from './hdWallet.js';

export async function startWalletProcess({ socketPath, walletId, mnemonic, passphrase = '', identityAddress }) {
  walletIdentity(walletId);
  if (typeof socketPath !== 'string' || !socketPath.startsWith('/') || socketPath.length > 100) throw new Error('Invalid wallet socket path');
  const directory = await lstat(dirname(socketPath));
  if (!directory.isDirectory() || directory.isSymbolicLink() || directory.uid !== process.getuid() || (directory.mode & 0o077)) throw new Error('Unsafe socket directory');
  const identity = await deriveHdAddress({ mnemonic,passphrase,network:'BTC',index:0 });
  if (!identityAddress || identity.address !== identityAddress) throw new Error('Wallet recovery identity mismatch');
  // The parent directory MUST be private; never unlink an existing socket.
  let busy = false;
  const server = http.createServer(async (req,res) => {
    res.setHeader('Content-Type','application/json');
    res.setHeader('Cache-Control','no-store');
    const fail = status => { res.writeHead(status); res.end('{"error":"wallet_request_failed"}'); };
    if (req.method !== 'POST' || req.url !== '/derive') { fail(404); req.resume(); return; }
    if (busy) { fail(503); req.resume(); return; }
    busy = true;
    try {
      let body = '';
      for await (const chunk of req) {
        body += chunk.toString('utf8');
        if (Buffer.byteLength(body) > 1024) { fail(413); req.destroy(); return; }
      }
      const input = JSON.parse(body);
      if (input.walletId !== walletId || Object.keys(input).sort().join(',') !== 'index,network,walletId') throw new Error();
      hdNetwork(input.network,input.index);
      const address = await deriveHdAddress({mnemonic,passphrase,network:input.network,index:input.index});
      res.end(JSON.stringify({...address,walletId,scheme:HD_SCHEME,identityAddress}));
    } catch { if (!res.headersSent) fail(400); }
    finally { busy = false; }
  });
  server.requestTimeout = 5000;
  server.headersTimeout = 5000;
  server.timeout = 5000;
  server.maxConnections = 8;
  await new Promise((resolve,reject) => { server.once('error',reject); server.listen(socketPath,resolve); });
  try { await chmod(socketPath,0o600); } catch (e) { server.close(); throw e; }
  return server;
}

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
