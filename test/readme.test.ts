import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
const helper = readFileSync(new URL('../vm/ci-runner-ctl', import.meta.url), 'utf8');

test('the README names the systemd unit the VM helper creates', () => {
  const pattern = /\nunit_for\(\) \{[\s\S]*?printf '([^']+)'/.exec(helper)?.[1];
  assert.ok(pattern, 'unit_for prints the unit name');
  assert.ok(readme.includes(`\`${pattern.replace('%s', '<name>')}\``), `README mentions ${pattern}`);
  assert.ok(!readme.includes('actions.runner.<scope>.<name>.service'), 'README does not give the legacy unit name as the managed one');
});

test('the docs say how to make the console trust an internal CA', () => {
  // CA_BUNDLE only reaches the Python scripts; the Node.js server needs its own setting.
  const env = readFileSync(new URL('../.env.example', import.meta.url), 'utf8');
  assert.match(env, /^#NODE_EXTRA_CA_CERTS=/m);
  assert.match(readme, /NODE_EXTRA_CA_CERTS/);
});

test('the container keeps its audit log on a volume, and the README says to mount one', () => {
  const dockerfile = readFileSync(new URL('../Dockerfile', import.meta.url), 'utf8');
  assert.match(dockerfile, /^VOLUME \/var\/lib\/ci-runner-console$/m);
  assert.match(readme, /-v [\w./-]+:\/var\/lib\/ci-runner-console\b/);
});
