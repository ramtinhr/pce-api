// Recovery for dashboard sign-in, run on the server when nobody can log in:
//
//   docker exec -it marketbot-api node src/admin.js set-password <username>
//
// Creates the admin if it does not exist, otherwise sets its password and ends
// its sessions. The password is read from stdin, so it stays out of shell
// history and the process list.

import readline from 'node:readline';

import { config } from './config.js';
import { AuthStore, normalizeUsername, passwordProblem, usernameProblem } from './backoffice/services/auth.js';
import { createPool } from './shared/infrastructure/db.js';

async function readPassword(prompt) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: process.stdin.isTTY });
  if (process.stdin.isTTY) {
    // Echo nothing after the prompt.
    rl._writeToOutput = (s) => { if (s.startsWith(prompt)) process.stdout.write(prompt); };
  }
  const answer = await new Promise((resolve) => rl.question(prompt, resolve));
  rl.close();
  if (process.stdin.isTTY) process.stdout.write('\n');
  return answer;
}

const [command, rawUsername] = process.argv.slice(2);
if (command !== 'set-password' || !rawUsername) {
  console.error('usage: node src/admin.js set-password <username>');
  process.exit(2);
}
const username = normalizeUsername(rawUsername);
const bad = usernameProblem(username);
if (bad) {
  console.error(bad);
  process.exit(2);
}

const password = await readPassword('New password: ');
const weak = passwordProblem(password);
if (weak) {
  console.error(weak);
  process.exit(2);
}
if (process.stdin.isTTY && (await readPassword('Repeat it: ')) !== password) {
  console.error('the passwords do not match');
  process.exit(2);
}

const pg = createPool(config.db);
try {
  const auth = new AuthStore(pg);
  const existing = (await auth.listAdmins()).find((a) => a.username === username);
  if (existing) {
    await auth.setPassword(existing.id, password);
    console.log(`password set for ${username}; their sessions were ended`);
  } else {
    await auth.createAdmin(username, password, null);
    console.log(`admin ${username} created`);
  }
} finally {
  await pg.end();
}
