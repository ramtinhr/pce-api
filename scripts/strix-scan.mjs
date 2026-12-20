import { execFileSync, spawnSync, spawn } from 'node:child_process';
import { mkdirSync, copyFileSync, lstatSync, mkdtempSync, createWriteStream } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const budget = process.env.STRIX_MAX_BUDGET ?? '10';
const turns = process.env.STRIX_MAX_TURNS ?? '100';
if (!Number.isFinite(Number(budget)) || Number(budget) <= 0 || !/^\d+$/.test(turns) || Number(turns) < 1) {
  console.error('STRIX_MAX_BUDGET must be positive and STRIX_MAX_TURNS must be a positive integer.');
  process.exit(1);
}
if (args.some(arg => arg !== '--prepare')) {
  console.error('Usage: npm run security:scan | npm run security:prepare');
  process.exit(1);
}
// Use the current working files, including new source files, without exposing
// the repository, application env files, wallet material or runtime config.
const files = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { cwd: root })
  .toString().split('\0').filter(Boolean);
const allowed = /^(src\/|test\/|migrations\/|proto\/|deploy\/|docs\/|scripts\/|security\/|\.github\/|package(?:-lock)?\.json$|Dockerfile$|docker-compose(?:\.prod)?\.yml$|README\.md$|buf\.gen\.yaml$|\.dockerignore$|\.gitignore$|\.env\.example$)/;
const excluded = /(?:^|\/)(?:node_modules|\.git|local-wallet|strix_runs|\.strix)(?:\/|$)|(?:^|\/)\.env(?!\.example$)|\.(?:pem|key|p12|pfx)$|recovery\.encrypted\.json$|(?:^|\/)runtime\.env$/;
mkdirSync(join(root, '.strix'), { recursive: true, mode: 0o700 });
const run = mkdtempSync(join(root, '.strix', 'assessment-'));
const source = join(run, 'source');
mkdirSync(source);
let count = 0;
for (const file of new Set(files)) {
  if (!allowed.test(file) || excluded.test(file)) continue;
  let stat;
  try { stat = lstatSync(join(root, file)); } catch (error) {
    if (error.code === 'ENOENT') continue; // A tracked file deleted locally.
    throw error;
  }
  if (!stat.isFile()) continue;
  const destination = join(source, file);
  mkdirSync(dirname(destination), { recursive: true });
  copyFileSync(join(root, file), destination);
  count++;
}
console.log(`Prepared ${count} files in ${source}`);
console.log('Review the snapshot for embedded secrets before scanning. Model requests may include source code.');
if (args.includes('--prepare')) process.exit(0);
for (const [command, commandArgs] of [['strix', ['--version']], ['docker', ['info', '--format', '{{.ServerVersion}}']]]) {
  const check = spawnSync(command, commandArgs, { stdio: 'ignore' });
  if (check.error || check.status !== 0) {
    console.error(`${command} is unavailable. See security/strix/README.md.`);
    process.exit(1);
  }
}
const logPath = join(run, 'scan.log');
const log = createWriteStream(logPath, { mode: 0o600 });
console.log(`Live log: ${logPath}`);
const result = spawn('strix', [
  '--non-interactive', '--target', source,
  '--scan-mode', 'deep', '--scope-mode', 'full',
  '--max-budget', budget, '--max-turns', turns,
  '--instruction-file', join(root, 'security/strix/scope.md'),
], { cwd: run, env: process.env, stdio: ['inherit', 'pipe', 'pipe'] });
result.stdout.on('data', data => { process.stdout.write(data); log.write(data); });
result.stderr.on('data', data => { process.stderr.write(data); log.write(data); });
result.on('error', error => { console.error(error.message); log.write(`${error.message}\n`); });
result.on('close', code => {
  console.log(`Assessment files and reports: ${run}`);
  log.end(() => { process.exitCode = code ?? 1; });
});
