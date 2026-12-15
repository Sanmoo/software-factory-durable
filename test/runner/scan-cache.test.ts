import assert from 'node:assert/strict';
import { test } from 'node:test';
import { scanCache } from '../../scripts/test-runner/scan-cache.ts';

/** One run of a scan that finds the word `seat`, over `sources`: its findings, the files it really scanned and what it stores. */
function run(stored: string | undefined, decides: readonly string[], sources: Record<string, string>) {
  const scanned: string[] = [];
  const cache = scanCache<string>(stored, decides);
  const findings = Object.entries(sources).flatMap(([file, text]) =>
    cache.result(file, text, () => {
      scanned.push(file);
      return text.includes('seat') ? [`${file}: seat`] : [];
    }),
  );
  return { findings, scanned, stored: cache.stored() };
}

test('an unchanged file is not scanned again, and the findings stored for it are reported again', () => {
  const sources = { 'src/a.ts': 'const seat = 1;', 'src/b.ts': 'const slot = 1;' };
  const first = run(undefined, ['terms'], sources);
  assert.deepEqual([first.findings, first.scanned], [['src/a.ts: seat'], ['src/a.ts', 'src/b.ts']]);
  const second = run(first.stored, ['terms'], sources);
  assert.deepEqual([second.findings, second.scanned], [['src/a.ts: seat'], []]);
  assert.equal(second.stored, first.stored);
});

test('a file stored as clean is scanned again once its content changes, and only that file', () => {
  const clean = run(undefined, ['terms'], { 'src/a.ts': 'const slot = 1;', 'src/b.ts': 'const slot = 2;' });
  assert.deepEqual(clean.findings, []);
  const violated = run(clean.stored, ['terms'], { 'src/a.ts': 'const slot = 1;\nconst seat = 1;', 'src/b.ts': 'const slot = 2;' });
  assert.deepEqual([violated.findings, violated.scanned], [['src/a.ts: seat'], ['src/a.ts']]);
});

test('the same content under another path is scanned: a result belongs to its file', () => {
  const first = run(undefined, ['terms'], { 'src/a.ts': 'const seat = 1;' });
  const moved = run(first.stored, ['terms'], { 'src/b.ts': 'const seat = 1;' });
  assert.deepEqual([moved.findings, moved.scanned], [['src/b.ts: seat'], ['src/b.ts']]);
  assert.equal(moved.stored.includes('src/a.ts'), false, 'a file that left the tree leaves the cache');
});

test('when what decides the result besides the content changes, every file is scanned again', () => {
  const sources = { 'src/a.ts': 'const slot = 1;', 'src/b.ts': 'const slot = 2;' };
  const first = run(undefined, ['parser 1', 'terms'], sources);
  assert.deepEqual(run(first.stored, ['parser 1', 'terms', 'seat'], sources).scanned, ['src/a.ts', 'src/b.ts']);
  assert.deepEqual(run(first.stored, ['parser 2', 'terms'], sources).scanned, ['src/a.ts', 'src/b.ts']);
});

test('a stored text that is not a whole cache of this scan hides nothing: every file is scanned', () => {
  const sources = { 'src/a.ts': 'const seat = 1;' };
  const good = run(undefined, ['terms'], sources).stored;
  const entry = (change: (entry: Record<string, unknown>) => void) => {
    const cache = JSON.parse(good) as { files: Record<string, Record<string, unknown>> };
    change(cache.files['src/a.ts']!);
    return JSON.stringify(cache);
  };
  const broken = [
    '',
    'not json',
    good.slice(0, -5),
    'null',
    '[]',
    JSON.stringify({ ...(JSON.parse(good) as object), files: null }),
    JSON.stringify({ ...(JSON.parse(good) as object), files: { 'src/a.ts': null } }),
    entry(item => delete item.result),
    entry(item => (item.result = 'none')),
    entry(item => delete item.hash),
  ];
  for (const stored of broken)
    assert.deepEqual([run(stored, ['terms'], sources).findings, run(stored, ['terms'], sources).scanned], [['src/a.ts: seat'], ['src/a.ts']], stored);
});
