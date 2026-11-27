import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { GitHubRunner, RunnerRegistry } from '../src/github/registry.js';
import { buildInventory } from '../src/reconcile.js';
import type { Headroom, LocalInstance, RunnerVmControl } from '../src/vm/ctl.js';
import { VmError } from '../src/vm/ssh.js';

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

/** The inventory for any number of instances and registrations; a side given as an Error fails. */
function inventoryOf(opts: {
  locals?: LocalInstance[] | Error;
  remotes?: GitHubRunner[];
  capacity?: Headroom | Error;
  cap?: number;
  protectedNames?: string[];
}) {
  const registry = {
    listRunners: async () => opts.remotes ?? [],
    describe: () => 'repository example/test',
    registrationUrl: () => 'https://github.com/example/test',
  };
  const control = {
    list: async () => {
      if (opts.locals instanceof Error) throw opts.locals;
      return opts.locals ?? [];
    },
    headroom: async () => {
      if (opts.capacity instanceof Error) throw opts.capacity;
      return opts.capacity ?? { ...headroom, cap: 5 };
    },
  };
  return buildInventory(registry as RunnerRegistry, control as unknown as RunnerVmControl, {
    cap: opts.cap ?? 5,
    protectedNames: opts.protectedNames ?? [],
  });
}

const none = { start: false, stop: false, restart: false, delete: false, logs: false };

test('each way the VM and GitHub can disagree gets its own state, and only the actions that fit it', async () => {
  for (const [what, instance, github, state, actions, detail] of [
    ['running and connected', {}, {}, 'online', { start: false, stop: true, restart: true, delete: true, logs: true }, /waiting for work/],
    ['running, GitHub sees it offline', {}, { status: 'offline' }, 'disconnected', { start: false, stop: true, restart: true, delete: true, logs: true }, /does not see it connected/],
    ['stopped, GitHub not caught up', { active: 'inactive' }, {}, 'stopped', { start: true, stop: false, restart: true, delete: true, logs: true }, /has not registered the disconnect yet/],
    ['stopped, GitHub agrees', { active: 'inactive' }, { status: 'offline' }, 'stopped', { start: true, stop: false, restart: true, delete: true, logs: true }, /GitHub shows it offline/],
    ['no unit installed', { serviceInstalled: false, active: null }, {}, 'no-service', { start: false, stop: false, restart: false, delete: true, logs: false }, /no systemd service/],
    ['no unit at all', { unit: null, serviceInstalled: false, active: null }, {}, 'no-service', { start: false, stop: false, restart: false, delete: true, logs: false }, /no systemd service/],
    ['credentials gone from the VM', { registered: false }, {}, 'unregistered', { start: false, stop: true, restart: false, delete: true, logs: true }, /no longer has credentials/],
    ['service failed', { active: 'failed' }, {}, 'failed', { start: true, stop: false, restart: true, delete: true, logs: true }, /failed/],
  ] as const) {
    const view = await inventoryOf({ locals: [{ ...local, ...instance }], remotes: [{ ...remote, ...github }] });
    assert.equal(view.runners.length, 1, what);
    assert.equal(view.runners[0]?.state, state, what);
    assert.deepEqual(view.runners[0]?.actions, actions, what);
    assert.match(view.runners[0]?.detail ?? '', detail, what);
    assert.equal(view.runners[0]?.protectedRunner, false, what);
  }

  // A registration with nothing behind it on this VM is shown, but read-only.
  const [orphan] = (await inventoryOf({ remotes: [{ ...remote, id: 50, name: 'elsewhere' }] })).runners;
  assert.deepEqual({ state: orphan?.state, protectedRunner: orphan?.protectedRunner, actions: orphan?.actions }, { state: 'orphan-github', protectedRunner: true, actions: none });
});

test('runners that need attention come first, then the rest by name', async () => {
  const view = await inventoryOf({
    locals: [
      { ...local, name: 'b-online', dir: '/opt/runners/b-online', registrationId: 1 },
      { ...local, name: 'a-online', dir: '/opt/runners/a-online', registrationId: 2 },
      { ...local, name: 'c-orphan', dir: '/opt/runners/c-orphan', registrationId: 3 },
      { ...local, name: 'd-stopped', dir: '/opt/runners/d-stopped', registrationId: 4, active: 'inactive' },
    ],
    remotes: [
      { ...remote, id: 1, name: 'b-online' }, { ...remote, id: 2, name: 'a-online' },
      { ...remote, id: 4, name: 'd-stopped', status: 'offline' }, { ...remote, id: 50, name: 'z-elsewhere' },
    ],
  });
  assert.deepEqual(view.runners.map((r) => `${r.name}:${r.state}`), [
    'c-orphan:orphan-local', 'z-elsewhere:orphan-github', 'a-online:online', 'b-online:online', 'd-stopped:stopped',
  ]);
});

test('a protected name makes its runner read-only whatever its case', async () => {
  const view = await inventoryOf({ locals: [local], remotes: [remote], protectedNames: ['EXAMPLE'] });
  assert.equal(view.runners[0]?.state, 'online');
  assert.equal(view.runners[0]?.protectedRunner, true);
  assert.deepEqual(view.runners[0]?.actions, none);
});

test('capacity counts every instance on the VM against the lower of the two caps', async () => {
  const two = [local, { ...local, name: 'other', dir: '/opt/runners/other', registrationId: 11 }];
  const remotes = [remote, { ...remote, id: 11, name: 'other' }];
  const roomy = await inventoryOf({ locals: two, remotes, cap: 3, capacity: { ...headroom, cap: 5, instances: 2 } });
  assert.deepEqual(roomy.cap, { limit: 3, used: 2, remaining: 1, canCreate: true, verified: true });
  const full = await inventoryOf({ locals: two, remotes, cap: 3, capacity: { ...headroom, cap: 2, instances: 2 } });
  assert.deepEqual(full.cap, { limit: 2, used: 2, remaining: 0, canCreate: false, verified: true });
  assert.deepEqual(full.warnings, []);
  assert.equal(full.target, 'repository example/test');
  assert.equal(full.registrationUrl, 'https://github.com/example/test');
});

test('without the VM\'s headroom the runners are still shown, but nothing can be created', async () => {
  const view = await inventoryOf({ locals: [local], remotes: [remote], cap: 3, capacity: new VmError('runner VM operation timed out') });
  assert.equal(view.runners[0]?.state, 'online');
  assert.equal(view.runners[0]?.actions.stop, true);
  assert.deepEqual(view.cap, { limit: 3, used: 1, remaining: 2, canCreate: false, verified: false });
  assert.deepEqual({ cap: view.headroom.cap, instances: view.headroom.instances, remaining: view.headroom.remaining }, { cap: 3, instances: 1, remaining: 2 });
  assert.deepEqual(view.warnings, ['VM resource headroom is unavailable (runner VM operation timed out).']);
});

test('without the VM\'s list of instances no inventory is shown at all', async () => {
  for (const failure of [new VmError('runner VM connection failed: connect ECONNREFUSED', 'ssh: details'), new Error('socket hang up')]) {
    await assert.rejects(inventoryOf({ locals: failure, remotes: [remote] }), (err) => {
      assert.ok(err instanceof VmError);
      assert.equal(err.message, `Cannot reach the runner VM: ${failure.message}. Inventory would be misleading without it, so nothing is shown.`);
      assert.equal(err.stderr, failure instanceof VmError ? 'ssh: details' : undefined);
      return true;
    });
  }
});
