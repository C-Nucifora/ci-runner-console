import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

test('CI tests the Node.js version the image and the minimum supported host run', () => {
  const shipped = [...read('Dockerfile').matchAll(/^FROM node:(\d+)/gm)].map((match) => match[1] ?? '');
  const minimum = /"node":\s*">=(\d+)"/.exec(read('package.json'))?.[1];
  const ci = read('.github/workflows/ci.yml');
  const tested = [...(/node:\s*\[([^\]]*)\]/.exec(ci)?.[1] ?? /node-version:\s*'(\d+)'/.exec(ci)?.[1] ?? '').matchAll(/\d+/g)].map((m) => m[0]);
  assert.ok(shipped.length > 0 && minimum, 'the image and the minimum version are declared');
  for (const major of new Set([...shipped, minimum!])) assert.ok(tested.includes(major), `CI tests Node ${major} (tests: ${tested.join(', ')})`);
});
