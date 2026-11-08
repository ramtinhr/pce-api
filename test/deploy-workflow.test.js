import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, writeFileSync, chmodSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { parse } from 'yaml';

// Exercise the actual remote deployment commands without contacting a host.
const workflow = parse(readFileSync(new URL('../.github/workflows/deploy.yml', import.meta.url), 'utf8'));
const step = workflow.jobs.deploy.steps.find(step => step.name === 'Start the api');
const remote = step.run.split("<<'REMOTE'\n")[1].split(/\n\s*REMOTE\s*$/)[0];

for (const scenario of ['replaced', 'unchanged', 'missing', 'stopped', 'wrong-image']) {
  test(`deployment container verification: ${scenario}`, () => {
    const dir = mkdtempSync(join(tmpdir(), 'api-deploy-'));
    try {
      const docker = join(dir, 'docker');
      writeFileSync(docker, `#!/bin/bash
set -eu
if [ "$1" = compose ]; then
  shift
  [ "$1" = --env-file ] && [ "$2" = .env ] && [ "$3" = -f ] && [ "$4" = docker-compose.yml ]
  shift 4
  case "$*" in
    'ps -a -q api') echo old-container ;;
    'config --images api') echo example/api:test ;;
    'run --rm --no-deps api node src/migrate.js') ;;
    'up -d --no-deps --force-recreate api') ;;
    'up -d --remove-orphans') ;;
    'ps -q api')
      case "$SCENARIO" in
        unchanged) echo old-container ;;
        missing) ;;
        *) echo new-container ;;
      esac ;;
    'restart nginx'|'ps') ;;
    *) exit 90 ;;
  esac
elif [ "$1" = image ]; then
  case "$4" in
    '{{.Id}}') echo expected-image ;;
    *) echo source-revision ;;
  esac
elif [ "$1" = inspect ]; then
  case "$3" in
    '{{.State.Running}}')
      if [ "$SCENARIO" = stopped ]; then echo false; else echo true; fi ;;
    '{{.Image}}')
      if [ "$SCENARIO" = wrong-image ]; then echo wrong-image; else echo expected-image; fi ;;
    *) exit 91 ;;
  esac
else
  exit 92
fi
`);
      chmodSync(docker, 0o755);
      const script = remote
        .replaceAll('${{ vars.API_DEPLOY_PATH }}', dir)
        .replaceAll('${{ steps.img.outputs.ref }}', 'example/api:test')
        .replaceAll('${{ github.sha }}', 'workflow-sha');
      const result = spawnSync('bash', ['-eu'], {
        input: script,
        env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, SCENARIO: scenario },
        encoding: 'utf8',
      });
      assert.equal(result.status, scenario === 'replaced' ? 0 : 1, result.stdout + result.stderr);
      if (scenario === 'replaced') {
        assert.match(readFileSync(join(dir, 'deployed-version.txt'), 'utf8'), /container_id=new-container/);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}
