'use strict';

// Folder uploads: >10 files travel as STORE zip blocks of <= BLOCK_LIMIT.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const flow = require('../flow-inject');

function fakeFile(name, size) {
  return { name, webkitRelativePath: 'carpeta/' + name, size };
}

test('crc32 matches the standard check value', () => {
  // CRC-32 of "123456789" is 0xCBF43926.
  const data = new TextEncoder().encode('123456789');
  assert.equal(flow.crc32(data), 0xCBF43926);
});

test('planFolderBatches keeps every batch under the limit and loses no file', () => {
  const files = [];
  for (let i = 0; i < 100; i++) files.push(fakeFile('f' + i + '.txt', 1000000)); // 100 x 1 MB
  const batches = flow.planFolderBatches(files, flow.BLOCK_LIMIT);
  const total = batches.reduce((n, b) => n + b.length, 0);
  assert.equal(total, 100, 'ningún archivo se pierde ni se duplica');
  for (const b of batches) {
    const cost = b.reduce((n, it) => n + it.size + it.name.length * 2 + 100, 0);
    if (b.length > 1) assert.ok(cost <= flow.BLOCK_LIMIT, 'bloque dentro del límite');
  }
  // 100 MB in ~24 MB blocks: 5 blocks, not 100 loose files.
  assert.ok(batches.length <= 6, 'al menos 5 bloques, no 100 sueltos: ' + batches.length);
});

test('a file over the limit travels alone', () => {
  const files = [fakeFile('small.txt', 10), fakeFile('huge.bin', flow.BLOCK_LIMIT + 5), fakeFile('after.txt', 10)];
  const batches = flow.planFolderBatches(files, flow.BLOCK_LIMIT);
  const huge = batches.find((b) => b.some((it) => it.name.endsWith('huge.bin')));
  assert.equal(huge.length, 1, 'el archivo gigante va solo');
});

test('buildStoredZip output is a valid zip that unzips byte-for-byte', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-zip-'));
  const zipPath = path.join(dir, 'out.zip');
  const entries = [
    { name: 'carpeta/a.txt', data: new TextEncoder().encode('hola mundo\n') },
    { name: 'carpeta/sub/ñ.md', data: new TextEncoder().encode('# acentos ñ\n') },
    { name: 'carpeta/vacio.txt', data: new Uint8Array(0) },
  ];
  const blob = flow.buildStoredZip(entries);
  fs.writeFileSync(zipPath, Buffer.from(await blob.arrayBuffer()));
  // Verify with python's zipfile (CRC check via testzip), in isolated mode.
  const script = [
    'import zipfile,sys,json',
    'z=zipfile.ZipFile(sys.argv[1])',
    'bad=z.testzip()',
    'print(json.dumps({"bad":bad,"names":sorted(z.namelist()),"a":z.read("carpeta/a.txt").decode(),"n":z.read("carpeta/sub/ñ.md").decode()}))',
  ].join('\n');
  const out = JSON.parse(execFileSync('python3', ['-I', '-c', script, zipPath], { encoding: 'utf8' }));
  assert.equal(out.bad, null, 'CRC correcto');
  assert.deepEqual(out.names, ['carpeta/a.txt', 'carpeta/sub/ñ.md', 'carpeta/vacio.txt']);
  assert.equal(out.a, 'hola mundo\n');
  assert.equal(out.n, '# acentos ñ\n');
  fs.rmSync(dir, { recursive: true, force: true });
});
