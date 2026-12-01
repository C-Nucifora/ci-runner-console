import { test, expect } from '@playwright/test';
import { buildInventory } from '../src/reconcile';
import type {
  GitHubRunner,
  RunnerRegistry,
  RunnerRegistryRouter,
} from '../src/github/registry';
import type { RunnerVmControl } from '../src/vm/ctl';

const UQR_URL = 'https://github.com/UQRacing';
const BANANAZON_URL = 'https://github.com/UQRacing/Studio3Build-2026s2-team-56-bananazon';

function registry(
  url: string,
  description: string,
  listRunners: () => Promise<GitHubRunner[]>,
): RunnerRegistry {
  return {
    listRunners,
    describe: () => description,
    registrationUrl: () => url,
  } as RunnerRegistry;
}

test('GitHub failures are isolated to runners on the denied target', async () => {
  const calls: string[] = [];
  const uqr = registry(UQR_URL, 'organization UQRacing', async () => {
    calls.push('uqr');
    throw new Error('403 Forbidden');
  });
  const bananazon = registry(BANANAZON_URL, 'repository UQRacing/Studio3Build-2026s2-team-56-bananazon', async () => {
    calls.push('bananazon');
    return [{
      id: 42,
      name: 'bananazon-01',
      os: 'linux',
      status: 'online',
      busy: true,
      labels: ['self-hosted', 'bananazon'],
    }];
  });
  const registries: RunnerRegistryRouter = {
    primary: uqr,
    forRegistrationUrl: (url) => url.replace(/\/$/, '') === BANANAZON_URL ? bananazon : uqr,
  };
  const control = {
    list: async () => [
      { name: 'bananazon-01', unit: 'bananazon.service', registered: true, registrationUrl: BANANAZON_URL, serviceInstalled: true, active: 'active', enabled: 'enabled' },
      { name: 'uqracing-running', unit: 'uqr-running.service', registered: true, registrationUrl: UQR_URL, serviceInstalled: true, active: 'active', enabled: 'enabled' },
      { name: 'uqracing-stopped', unit: 'uqr-stopped.service', registered: true, registrationUrl: UQR_URL, serviceInstalled: true, active: 'inactive', enabled: 'disabled' },
    ],
    headroom: async () => ({ instances: 3, cap: 40, remaining: 37 }),
  } as unknown as RunnerVmControl;

  const inventory = await buildInventory(registries, control, { cap: 40, protectedNames: [] });

  expect(calls.sort()).toEqual(['bananazon', 'uqr']);
  expect(inventory.warnings).toEqual([]);
  expect(inventory.runners.find(r => r.name === 'bananazon-01')).toMatchObject({
    state: 'busy',
    github: { id: 42, busy: true },
    registrationUrl: BANANAZON_URL,
  });
  expect(inventory.runners.find(r => r.name === 'uqracing-running')).toMatchObject({
    state: 'github-unknown',
    github: null,
    registrationUrl: UQR_URL,
    actions: { start: false, stop: true },
  });
  expect(inventory.runners.find(r => r.name === 'uqracing-running')?.detail).toContain('organization UQRacing');
  expect(inventory.runners.find(r => r.name === 'uqracing-running')?.detail).toContain('403 Forbidden');
  expect(inventory.runners.find(r => r.name === 'uqracing-stopped')).toMatchObject({
    state: 'stopped',
    actions: { start: true, stop: false },
  });
});

test('a target failure with no local rows remains a page warning', async () => {
  const primary = registry(UQR_URL, 'organization UQRacing', async () => {
    throw new Error('403 Forbidden');
  });
  const registries: RunnerRegistryRouter = {
    primary,
    forRegistrationUrl: () => primary,
  };
  const control = {
    list: async () => [],
    headroom: async () => ({ instances: 0, cap: 40, remaining: 40 }),
  } as unknown as RunnerVmControl;

  const inventory = await buildInventory(registries, control, { cap: 40, protectedNames: [] });
  expect(inventory.warnings.join(' ')).toContain('organization UQRacing');
  expect(inventory.warnings.join(' ')).toContain('403 Forbidden');
});
