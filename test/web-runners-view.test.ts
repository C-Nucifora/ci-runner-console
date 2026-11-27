import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { Inventory, RunnerView } from '../web/src/types.js';

const web = fileURLToPath(new URL('../web/', import.meta.url));

/**
 * The runners page as HTML. The web app has no DOM test runner, but react-dom/server
 * renders a view in plain Node, which is enough to see which controls it offers. It
 * runs in a child process that uses the web app's own TypeScript settings (its JSX).
 */
function render(props: { inventory: Inventory; busy: string | null; stale: boolean }) {
  const program = `
const { renderToStaticMarkup } = await import('react-dom/server');
const { createElement } = await import('react');
const { RunnersView } = await import('./src/RunnersView.tsx');
const ignore = () => undefined;
const props = { ...JSON.parse(process.argv[1]), me: null, onAction: ignore, onDelete: ignore, onCreate: async () => null };
process.stdout.write(renderToStaticMarkup(createElement(RunnersView, props)));
`;
  const run = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', program, JSON.stringify(props)], {
    cwd: web,
    encoding: 'utf8',
    env: { ...process.env, TSX_TSCONFIG_PATH: join(web, 'tsconfig.json') },
  });
  assert.equal(run.status, 0, run.stderr);
  const html = run.stdout;
  const cards = Object.fromEntries([...html.matchAll(/<article class="runner"[^>]*>([\s\S]*?)<\/article>/g)].map(([, card]) => [
    /<div class="name">([^<]+)/.exec(card!)?.[1] ?? '',
    {
      buttons: [...card!.matchAll(/<button class="btn(?: danger)?"( disabled="")?>([^<]+)<\/button>/g)].map(([, disabled, label]) => `${label}${disabled ? ' (disabled)' : ''}`),
      unmanaged: card!.includes('not managed here'),
    },
  ]));
  const add = /<button class="btn primary"( disabled="")?[^>]*>Add runner<\/button>/.exec(html);
  assert.ok(add, 'the page offers to add a runner');
  return { cards, addEnabled: !add[1] };
}

const none = { start: false, stop: false, restart: false, delete: false, logs: false };

function runner(name: string, state: RunnerView['state'], actions: Partial<RunnerView['actions']>, extra: Partial<RunnerView> = {}): RunnerView {
  return {
    name, state, detail: `${name} detail`, github: null,
    local: {
      dir: `/opt/runners/${name}`, name, unit: `ci-runner-${name}.service`, registered: true, serviceInstalled: true,
      active: 'active', enabled: 'enabled', subState: 'running', activeSince: null, legacy: false, managed: true, registrationId: 1,
    },
    protectedRunner: false, actions: { ...none, ...actions }, ...extra,
  };
}

function inventory(canCreate = true): Inventory {
  return {
    runners: [
      runner('online-1', 'online', { stop: true, restart: true, delete: true, logs: true }),
      runner('stopped-1', 'stopped', { start: true, restart: true, delete: true, logs: true }),
      runner('half-made', 'unregistered', { delete: true }),
      runner('prod', 'online', {}, { protectedRunner: true }),
    ],
    headroom: {
      managedProtocol: 1, cpus: 4, load: { one: 0, five: 0, fifteen: 0 }, memory: { totalBytes: 1, availableBytes: 1 },
      disk: { totalBytes: 1, freeBytes: 1 }, instances: 4, cap: 5, remaining: 1,
    },
    cap: { limit: 5, used: 4, remaining: 1, canCreate, verified: true },
    target: 'repository example/test', registrationUrl: 'https://github.com/example/test', warnings: [], fetchedAt: '2026-11-28T10:00:00.000Z',
  };
}

test('each runner offers exactly the actions the server allows, and a protected runner none', () => {
  const page = render({ inventory: inventory(), busy: null, stale: false });
  assert.deepEqual(page.cards, {
    'online-1': { buttons: ['Logs', 'Stop', 'Restart', 'Delete'], unmanaged: false },
    'stopped-1': { buttons: ['Logs', 'Start', 'Restart', 'Delete'], unmanaged: false },
    'half-made': { buttons: ['Delete'], unmanaged: false },
    prod: { buttons: [], unmanaged: true },
  });
  assert.equal(page.addEnabled, true);
  assert.equal(render({ inventory: inventory(false), busy: null, stale: false }).addEnabled, false, 'a full or unverified VM offers no create');
});

test('every control waits while an operation runs or the inventory is out of date', () => {
  for (const [why, busy, stale] of [['an operation running', 'online-1', false], ['an out-of-date inventory', null, true]] as const) {
    const page = render({ inventory: inventory(), busy, stale });
    for (const [name, card] of Object.entries(page.cards)) {
      assert.ok(card.buttons.every((button) => button.endsWith('(disabled)')), `${why}: ${name} offers ${card.buttons.join(', ')}`);
    }
    assert.equal(page.cards['online-1']?.buttons.length, 4, `${why}: the controls stay in place`);
    assert.equal(page.addEnabled, false, `${why}: no create`);
  }
});
