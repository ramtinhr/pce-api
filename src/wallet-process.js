// Dedicated entry point: deliberately does not import API configuration/dotenv.
import { open, lstat } from 'node:fs/promises';
import { constants } from 'node:fs';
import { dirname } from 'node:path';
import { decryptWalletSecret } from './shared/infrastructure/hd-wallet/hdWalletSecrets.js';
import { startWalletProcess } from './shared/infrastructure/hd-wallet/hdWalletProcess.js';

async function readPrivateFile(path, limit) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > limit || (stat.mode & 0o077) || stat.uid !== process.getuid()) throw new Error('Unsafe secret file');
    return await file.readFile();
  } finally { await file.close(); }
}
let key, envelopeBytes;
try {
  const socketPath = process.env.HD_SOCKET_PATH;
  const directory = await lstat(dirname(socketPath));
  if (!directory.isDirectory() || directory.isSymbolicLink() || directory.uid !== process.getuid() || (directory.mode & 0o077)) throw new Error('Unsafe socket directory');
  key = await readPrivateFile(process.env.HD_KEY_FILE,32);
  envelopeBytes = await readPrivateFile(process.env.HD_SECRET_FILE,16384);
  const secret = JSON.parse(decryptWalletSecret(JSON.parse(envelopeBytes.toString('utf8')),key,{walletId:process.env.HD_WALLET_ID,keyId:process.env.HD_KEY_ID}));
  if (typeof secret.mnemonic !== 'string' || typeof secret.passphrase !== 'string') throw new Error('Invalid wallet secret');
  const server = await startWalletProcess({socketPath,walletId:process.env.HD_WALLET_ID,mnemonic:secret.mnemonic,passphrase:secret.passphrase,identityAddress:process.env.HD_IDENTITY_ADDRESS});
  const stop = () => { server.close(() => process.exit(0)); server.closeAllConnections(); setTimeout(() => process.exit(1),5000).unref(); };
  process.once('SIGTERM',stop);
  process.once('SIGINT',stop);
  // Never log input, decrypted secrets or native objects, including on failure.
  process.stdout.write('Wallet derivation process ready\n');
} catch {
  process.stderr.write('Wallet process startup failed\n');
  process.exitCode = 1;
} finally { key?.fill(0); envelopeBytes?.fill(0); }
