// Public BIP84 vectors exported from the wallet project; no seed is needed by API tests.
import { readFileSync } from 'node:fs';
const records=JSON.parse(readFileSync(new URL('./fixtures/hd-addresses.json',import.meta.url),'utf8'));
export function fixtureHdAddress({network,index=0}) {
  const record=records.find(record=>record.network===network&&record.index===index);
  if(!record)throw new Error('No public address fixture for this index');
  return {...record};
}
