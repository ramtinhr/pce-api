import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parse } from 'yaml';

const readWorkflow = name => parse(readFileSync(new URL(`../.github/workflows/${name}.yml`, import.meta.url), 'utf8'));

// Deployment behavior is exercised against the actual scripts by
// deploy/test_release.py and deploy/test_ship_images.py. Check the workflow
// wiring here so those tests and the release entry point stay connected to CI.
test('deployment workflow passes release inputs to the shipping script', () => {
  const workflow = readWorkflow('deploy');
  const steps = workflow.jobs.deploy.steps;
  const release = steps.find(step => step.run?.trim() === 'bash deploy/ship.sh');
  assert.ok(release, 'deployment must invoke the tested release entry point');
  assert.deepEqual(release.env, {
    DEPLOY_PATH: '${{ vars.API_DEPLOY_PATH }}',
    RUNTIME_ENV: '${{ secrets.API_ENV }}',
    DELIVERY: '${{ inputs.delivery }}',
    IMAGE_TAG: '${{ inputs.image_tag }}',
  });
  assert.deepEqual(workflow.on.workflow_dispatch.inputs.delivery.options, ['source', 'image']);
  assert.equal(workflow.concurrency['cancel-in-progress'], false);
  const sshIndex = steps.findIndex(step => step.name === 'Set up SSH');
  assert.ok(sshIndex >= 0 && sshIndex < steps.indexOf(release), 'SSH must be configured before shipping');
  const cleanup = steps.find(step => step.name === 'Clean credentials');
  assert.ok(cleanup, 'deployment must clean up its SSH credentials');
  assert.equal(cleanup.if, 'always()');
});

test('CI runs deployment script checks before publishing an image', () => {
  const workflow = readWorkflow('ci');
  const validation = workflow.jobs.test.steps.find(step => step.name === 'Validate deployment scripts');
  assert.ok(validation, 'CI must validate deployment scripts');
  assert.match(validation.run, /bash -n/);
  assert.match(validation.run, /python3 -m unittest discover -s deploy -p 'test_\*\.py'/);
  assert.equal(workflow.jobs.image.needs, 'test');
});
