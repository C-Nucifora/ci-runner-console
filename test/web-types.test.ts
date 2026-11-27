import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const root = fileURLToPath(new URL('..', import.meta.url));

/**
 * web/src/types.ts copies the shapes of the server's replies by hand, and the web app
 * is type-checked on its own, so nothing else notices when the two drift apart. Each
 * line below must compile: what the server sends has to fit what the web app reads.
 */
const check = `
import type { AuditEntry as ServerAuditEntry } from '../src/audit.js';
import type { HealthCheck as ServerHealthCheck } from '../src/health.js';
import type { Inventory as ServerInventory, RunnerState as ServerRunnerState } from '../src/reconcile.js';
import type { AuditEntry, HealthCheck, Inventory, RunnerState } from '../web/src/types.js';

export const inventory = (sent: ServerInventory): Inventory => sent;
export const audit = (sent: ServerAuditEntry): AuditEntry => sent;
export const health = (sent: ServerHealthCheck): HealthCheck => sent;
// The web app names every state, so it must not know of one the server cannot send either.
export const state = (shown: RunnerState): ServerRunnerState => shown;
`;

test('the web app\'s copies of the server\'s reply types still describe what the server sends', () => {
  const file = join(root, 'test', 'web-types.check.ts');
  const configured = ts.parseJsonConfigFileContent(ts.readConfigFile(join(root, 'tsconfig.json'), ts.sys.readFile).config, ts.sys, root);
  const options = { ...configured.options, noEmit: true, rootDir: root };
  const host = ts.createCompilerHost(options);
  const readFile = host.readFile.bind(host);
  const fileExists = host.fileExists.bind(host);
  const getSourceFile = host.getSourceFile.bind(host);
  host.readFile = (name) => (name === file ? check : readFile(name));
  host.fileExists = (name) => name === file || fileExists(name);
  host.getSourceFile = (name, language, ...rest) =>
    name === file ? ts.createSourceFile(name, check, language) : getSourceFile(name, language, ...rest);
  const program = ts.createProgram([file], options, host);
  const problems = ts.getPreEmitDiagnostics(program).map((diagnostic) => {
    const where = diagnostic.file ? `${diagnostic.file.fileName.replace(root, '')}:${diagnostic.file.getLineAndCharacterOfPosition(diagnostic.start ?? 0).line + 1}` : '';
    return `${where} ${ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n')}`;
  });
  assert.deepEqual(problems, []);
});
