import { test, expect, type Page } from '@playwright/test';
import type { Inventory, RunnerView } from '../web/src/types';

function runner(name: string, state: RunnerView['state'], protectedRunner = false): RunnerView {
  return {
    name, state, protectedRunner,
    registrationUrl: name.startsWith('bananazon') ? 'https://github.com/UQRacing/Studio3Build-2026s2-team-56-bananazon' : 'https://github.com/UQRacing',
    detail: state === 'stopped' ? 'Service is stopped. GitHub shows it offline and will not send it work.' : state === 'busy' ? 'Currently executing a job.' : 'Connected to GitHub and waiting for work.',
    github: { id: 1, name, os: 'linux', status: state === 'stopped' ? 'offline' : 'online', busy: state === 'busy', labels: ['self-hosted', 'Linux', 'X64', name.startsWith('bananazon') ? 'bananazon' : 'uqracing', 'ubuntu-24.04'] },
    local: { dir: `/opt/runners/${name}`, name, unit: `actions.runner.${name}.service`, registered: true, registrationUrl: name.startsWith('bananazon') ? 'https://github.com/UQRacing/Studio3Build-2026s2-team-56-bananazon' : 'https://github.com/UQRacing', serviceInstalled: true, active: state === 'stopped' ? 'inactive' : 'active', enabled: state === 'stopped' ? 'disabled' : 'enabled', subState: 'running', activeSince: null, legacy: false },
    actions: { start: !protectedRunner && state === 'stopped', stop: !protectedRunner && state !== 'stopped', restart: !protectedRunner, delete: !protectedRunner },
  };
}
function inventory(): Inventory {
  return {
    runners: [runner('bananazon-01', 'online'), runner('bananazon-02', 'stopped'), runner('bananazon-03', 'stopped'), runner('uqracing-01', 'busy'), runner('protected-01', 'online', true)],
    headroom: { cpus: 4, load: { one: 0.3, five: 0.2, fifteen: 0.1 }, memory: { totalBytes: 12 * 1024 ** 3, availableBytes: 10 * 1024 ** 3 }, disk: { totalBytes: 96 * 1024 ** 3, freeBytes: 38 * 1024 ** 3 }, instances: 40, cap: 40, remaining: 0 },
    cap: { limit: 40, used: 40, remaining: 0, canCreate: false }, target: 'UQRacing / Studio3Build-2026s2-team-56-bananazon', registrationUrl: 'https://github.com/UQRacing', warnings: [], fetchedAt: '2026-09-29T01:12:00Z',
  };
}
async function setup(page: Page, data = inventory(), failName = '', delay = 0) {
  const calls: string[] = [];
  await page.route('**/api/**', async route => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/me') return route.fulfill({ json: { user: { name: 'Christian', username: 'christian' }, defaultLabels: [] } });
    if (path === '/api/inventory') return route.fulfill({ json: data });
    if (path.endsWith('/logs')) return route.fulfill({ json: { lines: ['Listening for Jobs'] } });
    calls.push(`${route.request().method()} ${path}`);
    if (delay) await new Promise(resolve => setTimeout(resolve, delay));
    if (path.includes(failName) && failName) return route.fulfill({ status: 502, json: { error: 'Runner VM unreachable' } });
    return route.fulfill({ json: { ok: true } });
  });
  await page.goto('/');
  await expect(page.getByRole('table')).toBeVisible();
  return calls;
}

test('selection is scoped to filtered rows, tri-state and excludes protected runners', async ({ page }) => {
  await setup(page);
  await expect(page.getByRole('checkbox', { name: 'Select protected-01', exact: true })).toBeDisabled();
  await page.getByRole('checkbox', { name: 'Select bananazon-01', exact: true }).check();
  expect(await page.getByRole('checkbox', { name: 'Select all visible runners' }).evaluate((e: HTMLInputElement) => e.indeterminate)).toBe(true);
  await page.getByRole('button', { name: 'Stopped 2', exact: true }).click();
  await expect(page.getByLabel('Batch actions')).toHaveCount(0);
  await page.getByRole('checkbox', { name: 'Select all visible runners' }).check();
  await expect(page.getByLabel('Batch actions')).toContainText('2 selected');
  await page.getByRole('searchbox').fill('03');
  await expect(page.getByLabel('Batch actions')).toHaveCount(0);
  await expect(page.locator('tbody tr')).toHaveCount(1);
});

test('mixed selection previews skips, records partial failure and retains failed selection', async ({ page }) => {
  const calls = await setup(page, inventory(), 'bananazon-03');
  await page.getByRole('checkbox', { name: 'Select all visible runners' }).check();
  await page.getByLabel('Batch actions').getByRole('button', { name: 'Start 2', exact: true }).click();
  await expect(page.getByRole('dialog')).toContainText('Skipping 2 unavailable');
  await page.getByRole('button', { name: 'Start 2 runners', exact: true }).click();
  await expect(page.getByRole('status')).toContainText('1 succeeded, 1 failed, 0 skipped');
  expect(calls).toEqual(['POST /api/runners/bananazon-02/start', 'POST /api/runners/bananazon-03/start']);
  await expect(page.getByLabel('Batch actions')).toContainText('1 selected');
  await expect(page.getByRole('checkbox', { name: 'Select bananazon-03', exact: true })).toBeChecked();
  await expect(page.getByText('Runner VM unreachable')).toBeVisible();
});

test('delete requires typed confirmation and cancel sends nothing', async ({ page }) => {
  const calls = await setup(page);
  await page.getByRole('checkbox', { name: 'Select bananazon-02', exact: true }).check();
  await page.getByLabel('Batch actions').getByRole('button', { name: 'Delete 1', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Delete 1 runner', exact: true })).toBeDisabled();
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  expect(calls).toEqual([]);
  await page.getByLabel('Batch actions').getByRole('button', { name: 'Delete 1', exact: true }).click();
  await page.getByLabel('Type delete 1 to confirm').fill('delete 1');
  await page.getByRole('button', { name: 'Delete 1 runner', exact: true }).click();
  await expect(page.getByRole('status')).toContainText('1 succeeded');
  expect(calls).toEqual(['DELETE /api/runners/bananazon-02']);
});

test('cancel remaining stops the queue and blocks conflicting actions while running', async ({ page }) => {
  const calls = await setup(page, inventory(), '', 800);
  await page.getByRole('button', { name: 'Stopped 2', exact: true }).click();
  await page.getByRole('checkbox', { name: 'Select all visible runners' }).check();
  await page.getByLabel('Batch actions').getByRole('button', { name: 'Start 2', exact: true }).click();
  await page.getByRole('button', { name: 'Start 2 runners', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Settings', exact: true })).toBeDisabled();
  await expect(page.getByRole('searchbox')).toBeDisabled();
  await page.getByRole('button', { name: 'Cancel remaining' }).click();
  await expect(page.getByRole('status')).toContainText('1 succeeded, 0 failed, 1 skipped');
  expect(calls).toHaveLength(1);
});

test('restart warns about jobs and logs remain available', async ({ page }) => {
  await setup(page);
  await page.getByRole('button', { name: 'Logs for uqracing-01', exact: true }).click();
  await expect(page.getByRole('dialog')).toContainText('Listening for Jobs');
  await page.getByRole('button', { name: 'Close', exact: true }).click();
  await page.getByRole('checkbox', { name: 'Select uqracing-01', exact: true }).check();
  await page.getByLabel('Batch actions').getByRole('button', { name: 'Restart 1', exact: true }).click();
  await expect(page.getByRole('dialog')).toContainText('1 selected runner is running a job');
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);
});

test('empty search and loading failure have useful feedback', async ({ page }) => {
  await setup(page);
  await page.getByRole('searchbox').fill('does-not-exist');
  await expect(page.getByText('No runners match these filters')).toBeVisible();
  await page.getByRole('button', { name: 'Clear filters', exact: true }).click();
  await page.route('**/api/inventory', route => route.fulfill({ status: 502, json: { error: 'Connection lost' } }));
  await page.getByRole('button', { name: 'Refresh', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('Connection lost');
  await expect(page.locator('tbody tr')).toHaveCount(5);
});

test('desktop, dark and mobile review with a 40-runner fleet', async ({ page }) => {
  const data = inventory();
  data.runners = Array.from({ length: 40 }, (_, i) => runner(`${i < 15 ? 'bananazon' : 'uqracing'}-${String(i < 15 ? i + 1 : i - 14).padStart(2, '0')}`, i < 3 || i === 15 || i === 16 || i > 37 ? 'online' : 'stopped'));
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await setup(page, data);
  await page.screenshot({ path: '/tmp/crc-review/runners-light.png' });
  await page.getByRole('button', { name: 'Stopped 33', exact: true }).click();
  await page.getByRole('checkbox', { name: 'Select all visible runners' }).check();
  await page.screenshot({ path: '/tmp/crc-review/runners-selected.png' });
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.screenshot({ path: '/tmp/crc-review/runners-dark.png' });
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.getByLabel('Batch actions').getByRole('button', { name: 'Start 33', exact: true })).toBeInViewport();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.screenshot({ path: '/tmp/crc-review/runners-mobile.png' });
  expect(errors).toEqual([]);
});

test('unavailable GitHub state appears in attention without claiming missing registration', async ({ page }) => {
  const data = inventory();
  const running = runner('running-01', 'github-unknown');
  running.github = null;
  data.runners = [running];
  data.warnings = ['GitHub could not be queried.'];
  await setup(page, data);
  await page.getByRole('button', { name: 'Needs attention 1', exact: true }).click();
  await expect(page.locator('tbody tr')).toHaveCount(1);
  await expect(page.getByText('Labels unavailable', { exact: true })).toBeVisible();
  await expect(page.getByText('No GitHub registration', { exact: true })).toHaveCount(0);
});
