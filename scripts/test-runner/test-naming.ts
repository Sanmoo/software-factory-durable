// Test file names, under the Lint quality gate: a test file is named after the behavior or module it proves, so a new scenario
// goes into that file instead of a file per ticket. A test file name is refused when a word carries a ticket number (letters
// glued to digits: ghchecks34, forget31, crasha34; a version word such as v10 is a module name), when its first word is
// review, or when it ends in -qualification. The files that already had such names are listed in
// scripts/test-runner/test-naming-tolerated.json, a list that only shrinks: an entry whose file no longer exists fails asking
// for its removal. Pure: the runner passes the tracked and untracked files and the tolerance list.

const testFile = /\.test\.[cm]?[jt]s$/;
const advice = 'name the file after the behavior or module it proves';

export function parseTestNamingTolerance(value: unknown): string[] {
  const { schemaVersion, files } = value as { schemaVersion?: unknown; files?: unknown };
  if (schemaVersion !== 1 || !Array.isArray(files) || !files.every(file => typeof file === 'string'))
    throw new Error('TEST_NAMING_POLICY_INVALID: needs schemaVersion 1 and a files list of paths');
  const duplicate = files.find((file, index) => files.indexOf(file) !== index);
  if (duplicate) throw new Error(`TEST_NAMING_POLICY_INVALID: duplicate entry for ${duplicate}`);
  return files as string[];
}

/** Why a test file's name is refused, as findings (empty when the name is a behavior or module). */
function refusals(file: string): { rule: string; location: string }[] {
  const words = file
    .slice(file.lastIndexOf('/') + 1)
    .replace(testFile, '')
    .split('-');
  return [
    ...words
      .filter(word => /^[a-z]+\d+[a-z]*$/i.test(word) && !/^v\d+$/.test(word))
      .map(word => ({ rule: 'test-naming:ticket', reason: `${word} carries a ticket number` })),
    ...(words[0] === 'review' ? [{ rule: 'test-naming:review', reason: 'the review prefix names a review' }] : []),
    ...(words.at(-1) === 'qualification' ? [{ rule: 'test-naming:qualification', reason: 'the -qualification suffix names a proof' }] : []),
  ].map(({ rule, reason }) => ({ rule, location: `${file}: ${reason}; ${advice}` }));
}

export function judgeTestNames(files: readonly string[], tolerated: readonly string[]): { rule: string; location: string }[] {
  const present = new Set(files);
  return [
    ...files.filter(file => testFile.test(file) && !tolerated.includes(file)).flatMap(refusals),
    ...tolerated
      .filter(file => !present.has(file))
      .map(file => ({ rule: 'test-naming:missing-file', location: `${file}: no such test file; remove its entry` })),
  ];
}
