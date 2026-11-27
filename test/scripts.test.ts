import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

// The VM and deploy scripts act on real hosts, so most of them never run here or in
// CI. These checks only parse them, so a syntax error cannot wait for a deploy.
const path = (file: string) => fileURLToPath(new URL(`../${file}`, import.meta.url));
const read = (file: string) => readFileSync(path(file), 'utf8');
const shellScripts = ['vm/ci-runner-ctl', 'vm/ci-runner-ctl-ssh', 'vm/install-vm.sh', 'deploy/deploy.sh'];

test('every shell script parses, including the part deploy.sh runs on the host', () => {
  const deploy = read('deploy/deploy.sh');
  const start = deploy.indexOf("<<'REMOTE'\n");
  const end = deploy.lastIndexOf('\nREMOTE');
  assert.ok(start >= 0 && end > start, 'deploy.sh runs a script on the host');
  const scripts: [string, string][] = [
    ...shellScripts.map((file): [string, string] => [file, read(file)]),
    ['deploy/deploy.sh (host part)', deploy.slice(start + "<<'REMOTE'\n".length, end)],
  ];
  for (const [name, source] of scripts) {
    const run = spawnSync('bash', ['-n'], { input: source, encoding: 'utf8' });
    assert.equal(run.status, 0, `${name}: ${run.stderr}`);
  }
});

test('every Python script, and every Python program inside the shell scripts, parses', () => {
  const programs: { name: string; source: string }[] = ['deploy/authentik-setup.py', 'deploy/e2e-check.py', 'deploy/screenshot.py']
    .map((file) => ({ name: file, source: read(file) }));
  for (const file of shellScripts) {
    const source = read(file);
    // Single-quoted shell strings cannot contain a single quote, so these are exact.
    for (const [i, match] of [...source.matchAll(/<<'PY'\n([\s\S]*?)\nPY\n/g), ...source.matchAll(/python3 -c '([^']*)'/g)].entries()) {
      programs.push({ name: `${file} (embedded program ${i + 1})`, source: match[1]! });
    }
  }
  const embedded = programs.filter((program) => program.name.includes('embedded')).length;
  assert.ok(embedded >= 9, `found ${embedded} embedded programs`);
  const run = spawnSync('python3', ['-I', '-c', `
import ast, json, sys
for program in json.load(sys.stdin):
    try:
        ast.parse(program["source"], program["name"])
    except SyntaxError as err:
        print(f"{program['name']}: {err}")
`], { input: JSON.stringify(programs), encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout, '', 'every program parses');
});
