import http from 'node:http';
import { lstat } from 'node:fs/promises';

/** Private custody protocol. prepare MUST persist signed bytes without broadcasting. */
export class PayoutClient {
  constructor(socketPath) { this.socketPath = socketPath; }
  async request(path, input) {
    const socket = await lstat(this.socketPath);
    if (!socket.isSocket() || socket.isSymbolicLink() || socket.uid !== process.getuid() || (socket.mode & 0o077)) {
      throw new Error('Unsafe payout socket');
    }
    return new Promise((resolve, reject) => {
      const req = http.request({ socketPath: this.socketPath, path, method: 'POST',
        headers: { 'content-type': 'application/json' } }, res => {
        const chunks = [];
        let size = 0;
        res.on('data', chunk => {
          size += chunk.length;
          if (size > 16384) {
            reject(new Error('Payout response too large'));
            res.destroy();
            req.destroy();
          }
          else chunks.push(chunk);
        });
        res.on('error', () => reject(new Error('Payout service response failed')));
        res.on('aborted', () => reject(new Error('Payout service response interrupted')));
        res.on('end', () => {
          try {
            if (res.statusCode !== 200) throw new Error();
            resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
          } catch { reject(new Error('Payout service unavailable or invalid response')); }
        });
      });
      const deadline = setTimeout(() => {
        reject(new Error('Payout service timeout'));
        req.destroy();
      }, 15000);
      req.on('close', () => clearTimeout(deadline));
      req.on('error', () => reject(new Error('Payout service unavailable')));
      req.end(JSON.stringify(input));
    });
  }
  prepare(intent) { return this.request('/v1/payouts/prepare', intent); }
  broadcast(intent, txId) {
    return this.request('/v1/payouts/broadcast', { version: 1, intentId: intent.id, network: intent.network, txId });
  }
}
