import assert from 'node:assert/strict';
import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { resolve, dirname, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
const root = fileURLToPath(new URL('../src/', import.meta.url));
function files(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory()
      ? files(resolve(directory, entry.name))
      : entry.name.endsWith('.js')
        ? [resolve(directory, entry.name)]
        : [],
  );
}
test('audience modules remain independent and shared code cannot depend on either audience', () => {
  for (const file of files(root)) {
    const area = relative(root, file).split('/')[0];
    for (const match of readFileSync(file, 'utf8').matchAll(
      /from\s+['"]([^'"]+)['"]/g,
    )) {
      if (!match[1].startsWith('.')) continue;
      const destination = resolve(dirname(file), match[1]);
      assert.ok(
        existsSync(destination),
        `${relative(root, file)} imports missing ${match[1]}`,
      );
      const target = relative(root, destination).split('/')[0];
      if (area === 'shared')
        assert.ok(
          !['backoffice', 'customers'].includes(target),
          `shared module imports ${target}: ${file}`,
        );
      if (area === 'backoffice')
        assert.notEqual(
          target,
          'customers',
          `backoffice imports customer implementation: ${file}`,
        );
      if (area === 'customers')
        assert.notEqual(
          target,
          'backoffice',
          `customer imports backoffice implementation: ${file}`,
        );
    }
  }
});
test('customer services and HTTP handlers delegate persistence to repositories or shared services', () => {
  for (const directory of ['customers/http', 'customers/services'])
    for (const file of files(resolve(root, directory)))
      assert.doesNotMatch(
        readFileSync(file, 'utf8'),
        /\.query\s*\(/,
        `persistence leaked into ${relative(root, file)}`,
      );
});

test('API source contains no seed handling or embedded wallet server', () => {
  for (const file of files(root)) {
    assert.doesNotMatch(
      readFileSync(file, 'utf8'),
      /\b(?:deriveHdAddress|encryptWalletSecret|decryptWalletSecret|recoverLocalWallet|startWalletProcess)\b|\bHDWallet\s*\./,
      `wallet key management belongs in marketbot-wallet: ${relative(root, file)}`,
    );
  }
});
