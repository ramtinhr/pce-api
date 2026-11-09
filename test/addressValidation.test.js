import test from 'node:test';
import assert from 'node:assert/strict';
import { validateHdAddress } from '../src/shared/infrastructure/hd-wallet/addressValidation.js';

test('public address validation rejects invalid encodings and wrong networks',async()=>{
 const btc='bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu';
 const eth='0x9858EfFD232B4033E47d90003D41EC34EcaEda94';
 assert.equal(await validateHdAddress('BTC',btc),true);
 assert.equal(await validateHdAddress('ERC20',eth),true);
 assert.equal(await validateHdAddress('BEP20',eth),true);
 assert.equal(await validateHdAddress('BTC',eth),false);
 assert.equal(await validateHdAddress('BTC',btc.slice(0,-1)+'x'),false);
 assert.equal(await validateHdAddress('BTC',null),false);
 await assert.rejects(validateHdAddress('IRT',btc));
});
