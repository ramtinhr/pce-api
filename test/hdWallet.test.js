import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { deriveHdAddress } from '../src/shared/infrastructure/hd-wallet/hdWallet.js';
import { encryptWalletSecret, decryptWalletSecret } from '../src/shared/infrastructure/hd-wallet/hdWalletSecrets.js';
const mnemonic = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
test('known BIP84 and Ethereum addresses', async () => {
  assert.equal((await deriveHdAddress({ mnemonic, network: 'BTC' })).address, 'bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu');
  assert.equal((await deriveHdAddress({ mnemonic, network: 'ERC20' })).address, '0x9858EfFD232B4033E47d90003D41EC34EcaEda94');
});
for (const network of ['BTC','DOGE','ERC20','BEP20','TRC20','SOL','XRP','ADA']) {
  test(`${network}: deterministic and separate child addresses`, async () => {
    const first = await deriveHdAddress({ mnemonic, network });
    assert.deepEqual(await deriveHdAddress({ mnemonic, network }), first);
    assert.notEqual((await deriveHdAddress({ mnemonic, network, index: 1 })).address, first.address);
    assert.deepEqual(Object.keys(first).sort(), ['address','index','network','path']);
  });
}
test('reject unsupported networks, invalid indices and invalid mnemonics', async () => {
  for (const input of [{ network: 'IRT' }, { network: 'BTC', index: -1 }, { network: 'SOL', index: 0x80000000 }, { network: 'ADA', mnemonic: 'invalid' }]) {
    await assert.rejects(deriveHdAddress({ mnemonic, ...input }));
  }
});
test('authenticated encryption rejects wrong keys and envelope modifications', () => {
  const key = randomBytes(32);
  const expected = {walletId:'wallet-1',keyId:'key-1'};
  const envelope = encryptWalletSecret(mnemonic, key, expected);
  assert.equal(decryptWalletSecret(envelope, key, expected), mnemonic);
  assert.notEqual(encryptWalletSecret(mnemonic, key, expected).data, envelope.data);
  assert.throws(() => decryptWalletSecret(envelope, randomBytes(32), expected));
  assert.throws(() => decryptWalletSecret({ ...envelope, keyId: 'key-2' }, key, expected));
  assert.throws(() => decryptWalletSecret({ ...envelope, data: Buffer.from('changed').toString('base64') }, key, expected));
});

test('wallet envelope substitution and legacy versions fail closed', () => {
 const key = randomBytes(32), expected={walletId:'one',keyId:'key'};
 const envelope=encryptWalletSecret(mnemonic,key,expected);
 assert.throws(()=>decryptWalletSecret(envelope,key,{...expected,walletId:'two'}));
 assert.throws(()=>decryptWalletSecret({...envelope,version:1},key,expected));
 assert.throws(()=>decryptWalletSecret({...envelope,iv:envelope.iv+'!'},key,expected));
});
