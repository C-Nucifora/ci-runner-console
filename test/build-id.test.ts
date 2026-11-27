import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));

/** The script file name pattern vite.config.ts gives a build with this BUILD_ID. */
function scriptNames(buildId: string | undefined) {
  const env = { ...process.env };
  if (buildId === undefined) delete env.BUILD_ID;
  else env.BUILD_ID = buildId;
  const run = spawnSync(
    process.execPath,
    ['--import', 'tsx', '-e', "import('./vite.config.ts').then((m) => console.log(m.default.build.rollupOptions.output.entryFileNames))"],
    { cwd: root, env, encoding: 'utf8' },
  );
  assert.equal(run.status, 0, run.stderr);
  return run.stdout.trim();
}

test('every build gives its assets a build id, even when BUILD_ID is set but empty', () => {
  assert.equal(scriptNames('abc123'), 'assets/[name]-abc123-[hash].js');
  // A container build without --build-arg BUILD_ID sets it to the empty string.
  for (const buildId of [undefined, '']) {
    assert.match(scriptNames(buildId), /^assets\/\[name\]-[a-z0-9]+-\[hash\]\.js$/, `BUILD_ID=${JSON.stringify(buildId)}`);
  }
});
