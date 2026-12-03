import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { buildOverlay } from '../overlay/inject.mjs';
import { runWorker } from '../bin/serve.mjs';
import { extractFacts } from '../lib/analysis.mjs';

test('large inline sources stop with file count and configuration guidance', () => {
  const module = { id: 'src', label: 'src', path: 'src', files: 2, loc: 2, fanIn: 0, fanOut: 0, instability: null, entry: [] };
  const graph = { modules: [module], edges: [], repository: { language: 'ts' }, excluded: { roles: [] }, unresolved: {} };
  const ir = { components: [{ id: 'app', label: 'App', sources: [{ path: 'src/one.ts' }] }], connections: [] };
  const html = '<body><div class="toolbar"></div><svg><g data-node-id="app"></g></svg></body>';
  const code = '<'.repeat(6 * 1024 * 1024);
  const source = (name, sourceText) => ({ path: 'src/' + name, role: 'source', loc: 1, sourceText });
  const make = files => buildOverlay({ ir, graph, html, sourceRoot: '.', facts: {
    repository: { language: 'ts', sourceKind: 'working-tree' }, files, imports: [], functions: [],
  } });
  const small = make([source('one.ts', 'const sample = "<ok>";'), source('two.ts', 'const next = true;')]);
  const payload = JSON.parse(small.html.match(/id="bauify-analysis">([^]*?)<\/script>/)[1]);
  assert.equal(payload.snippets['src/one.ts'].lines[0], 'const sample = "<ok>";');
  assert.throws(() => make([source('one.ts', code), source('two.ts', code)]), error => {
    const [diagnostic] = error.diagnostics || [];
    assert.equal(diagnostic?.code, 'analysis/inline-source-limit');
    assert.equal(diagnostic.evidence.files, 2);
    assert.ok(diagnostic.evidence.estimatedCodeUnits > diagnostic.evidence.limitCodeUnits);
    assert.match(diagnostic.supportedFixes.join(' '), /include.*--config/);
    return true;
  });
});

test('worker preserves the signal and the fatal cause before later stderr lines', { skip: process.platform === 'win32' }, async () => {
  const child = () => spawn(process.execPath, ['-e', `
    process.stdin.resume();
    process.stdin.on('end', () => {
      process.stderr.write('FATAL ERROR: Reached heap limit during fixture\\nframe A\\nframe B\\nframe C\\nframe D', () => process.kill(process.pid, 'SIGTERM'));
    });
  `], { stdio: ['pipe', 'pipe', 'pipe'] });
  await assert.rejects(runWorker({}, child), error => {
    const [diagnostic] = error.diagnostics || [];
    assert.equal(diagnostic?.code, 'analysis/worker-heap-limit');
    assert.equal(diagnostic.evidence.signal, 'SIGTERM');
    assert.match(diagnostic.message, /Reached heap limit/);
    assert.match(diagnostic.supportedFixes.join(' '), /include.*--config/);
    return true;
  });
});

test('an unrelated nested config can be explicitly excluded in the installed contract', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'archify-missing-tsconfig-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'template'));
  fs.writeFileSync(path.join(dir, 'index.ts'), 'export const ok = true;');
  fs.writeFileSync(path.join(dir, 'template/index.ts'), 'export const example = true;');
  fs.writeFileSync(path.join(dir, 'template/tsconfig.json'), JSON.stringify({ extends: 'missing-template-sdk/strict' }));
  assert.throws(() => extractFacts(dir, { language: 'ts' }), error => error.diagnostics?.[0]?.code === 'extract/tsconfig-invalid');
  const config = path.join(dir, 'analysis.json');
  fs.writeFileSync(config, JSON.stringify({ exclude: ['template/**'] }));
  const { facts } = extractFacts(dir, { language: 'ts', config });
  assert.deepEqual(facts.files.map(file => file.path), ['index.ts']);
});
