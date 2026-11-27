import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { GitHubRunner, RunnerRegistry } from '../src/github/registry.js';
import { buildInventory } from '../src/reconcile.js';
import type { Headroom, LocalInstance, RunnerVmControl } from '../src/vm/ctl.js';

const local: LocalInstance = {
  dir: '/opt/runners/example',
  name: 'example',
  registered: true,
  registrationId: 10,
  managed: true,
  unit: 'ci-runner-example.service',
  serviceInstalled: true,
  active: 'active',
  enabled: 'enabled',
  subState: 'running',
  activeSince: null,
  legacy: false,
};
const remote: GitHubRunner = {
  id: 10, name: 'example', os: 'linux', status: 'online', busy: false, labels: [],
};
const headroom: Headroom = {
  managedProtocol: 1, cap: 1, instances: 1, remaining: 0, cpus: 4,
  load: { one: 0, five: 0, fifteen: 0 },
  memory: { totalBytes: 1, availableBytes: 1 },
  disk: { totalBytes: 1, freeBytes: 1 },
};

function inventory(
  runners: GitHubRunner[] | Error,
  capacity = headroom,
  instance = local,
) {
  const registry = {
    listRunners: async () => {
      if (runners instanceof Error) throw runners;
      return runners;
    },
    describe: () => 'test',
    registrationUrl: () => 'https://github.com/example/test',
  };
  const control = { list: async () => [instance], headroom: async () => capacity };
  return buildInventory(registry as RunnerRegistry, control as RunnerVmControl, { cap: 3, protectedNames: [] });
}

test('busy jobs block lifecycle actions, including deletion', async () => {
  const view = await inventory([{ ...remote, busy: true }]);
  assert.equal(view.runners[0]?.state, 'busy');
  assert.deepEqual(view.runners[0]?.actions, { start: false, stop: false, restart: false, delete: false, logs: true });
});

test('a same-name replacement and an external registration are read-only', async () => {
  const view = await inventory([{ ...remote, id: 999 }, { ...remote, id: 1000, name: 'another-vm' }]);
  assert.equal(view.runners.length, 3);
  assert.ok(view.runners.every((runner) => !runner.actions.delete));
  assert.ok(view.runners.some((runner) => runner.state === 'unknown'));
});

test('outage leaves an active runner unverified and blocks create', async () => {
  // The VM has room, so only the outage can be what blocks create.
  const view = await inventory(new Error('unavailable'), { ...headroom, cap: 3, remaining: 2 });
  assert.ok(view.cap.used < view.cap.limit, 'the VM has spare capacity');
  assert.equal(view.runners[0]?.state, 'unknown');
  assert.equal(view.runners[0]?.local?.active, 'active');
  assert.equal(view.runners[0]?.actions.stop, false);
  assert.equal(view.cap.verified, false);
  assert.equal(view.cap.canCreate, false);
});

test('reports the lower effective cap and rejects an older VM helper for create', async () => {
  const full = await inventory([remote]);
  assert.equal(full.cap.limit, 1);
  assert.equal(full.cap.canCreate, false);
  const old = await inventory([remote], { ...headroom, managedProtocol: undefined, cap: 3 });
  assert.equal(old.cap.verified, false);
  assert.equal(old.cap.canCreate, false);
});

test('old installations are visible without granting management', async () => {
  const view = await inventory([remote], headroom, { ...local, managed: undefined, registrationId: undefined });
  assert.ok(view.runners.every((runner) => runner.protectedRunner && !runner.actions.delete));
});

test('a registration whose id was never recorded is not offered for deletion', async () => {
  // The delete handler refuses these, because it cannot tell which GitHub
  // registration the instance holds.
  const [orphan] = (await inventory([], headroom, { ...local, registrationId: null })).runners;
  assert.equal(orphan?.state, 'orphan-local');
  assert.equal(orphan?.actions.delete, false);
  assert.doesNotMatch(orphan?.detail ?? '', /delete it here/);
  const [unregistered] = (await inventory([], headroom, { ...local, registered: false, registrationId: null })).runners;
  assert.equal(unregistered?.state, 'unregistered');
  assert.equal(unregistered?.actions.delete, true);
  const [recorded] = (await inventory([], headroom, local)).runners;
  assert.equal(recorded?.state, 'orphan-local');
  assert.equal(recorded?.actions.delete, true);
});

test('failed services have a distinct state', async () => {
  const view = await inventory([remote], headroom, { ...local, active: 'failed' });
  assert.equal(view.runners[0]?.state, 'failed');
});

test('logs are offered only where the runner\'s service is installed', async () => {
  assert.equal((await inventory([remote])).runners[0]?.actions.logs, true);
  // Reading logs is not a change, so a busy runner's logs stay available.
  assert.equal((await inventory([{ ...remote, busy: true }])).runners[0]?.actions.logs, true);
  // A create that failed before installing the unit leaves no journal to read.
  const failedCreate = { ...local, registered: false, registrationId: null, serviceInstalled: false, active: 'inactive', enabled: null };
  assert.equal((await inventory([], headroom, failedCreate)).runners[0]?.actions.logs, false);
  // The helper refuses logs for runners it does not manage.
  assert.equal((await inventory([remote], headroom, { ...local, managed: false, legacy: true })).runners[0]?.actions.logs, false);
});

test('a legacy runner registered under another name is not called an orphan', async () => {
  const legacy = {
    ...local, dir: '/opt/actions-runner', name: 'actions-runner', unit: 'actions.runner.o-r.ci-vm.service',
    managed: false, registrationId: null, legacy: true,
  };
  const view = await inventory([{ ...remote, id: 5, name: 'ci-vm' }], headroom, legacy);
  const row = view.runners.find((runner) => runner.name === 'actions-runner');
  assert.equal(row?.state, 'unknown');
  assert.doesNotMatch(row?.detail ?? '', /no record|delete it here/);
  assert.equal(row?.protectedRunner, true);
  // An unmanaged directory that was never registered is still reported as such.
  const unregistered = await inventory([], headroom, { ...legacy, registered: false });
  assert.equal(unregistered.runners[0]?.state, 'unregistered');
});
