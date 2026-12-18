import tsParser from '@typescript-eslint/parser';
import tseslint from 'typescript-eslint';

const loadingRestrictions = [
  { selector: "ImportExpression[source.type!='Literal']", message: 'Authorial dynamic imports must use a string literal visible to dependency-cruiser.' },
  {
    selector: 'Identifier[name=/^(require|createRequire|getBuiltinModule|eval|Function)$/]',
    message: 'Use statically analyzable ESM imports; opaque loaders cannot bypass architecture.',
  },
  { selector: "ImportSpecifier[imported.name='createRequire']", message: 'Use statically analyzable ESM imports, not an alias for a runtime loader.' },
];

const privateSdkAlias = {
  selector: ':matches(ImportDeclaration,ExportNamedDeclaration,ExportAllDeclaration,ImportExpression)[source.value=/^#factory-pi(-|$)/]',
  message: 'The Pi package alias is confined to Workers, like the package itself.',
};
// The Painel's escape guarantee: only the `html` template of src/dashboard/html.ts builds `Html`, never a cast or a constructor.
const htmlByTemplateOnly = [
  "TSAsExpression[typeAnnotation.typeName.name='Html']",
  "TSTypeAssertion[typeAnnotation.typeName.name='Html']",
  "NewExpression[callee.name='Html']",
].map(selector => ({ selector, message: 'Html is built only by the html template of src/dashboard/html.ts, which escapes every interpolation.' }));
// Control never names a sandbox adapter or its service (comments are not code): what it needs of the sandbox reaches it through its port.
const sandboxNames = '/gondolin|lambda|microvm|qemu/i';
const noAdapterNames = [`Identifier[name=${sandboxNames}]`, `Literal[value=${sandboxNames}]`, `TemplateElement[value.raw=${sandboxNames}]`].map(selector => ({
  selector,
  message: 'Control reaches the sandbox through its port, never by the name of an adapter or a detail of its service.',
}));

export default [
  // pi-sdk is the link to the installed Pi package (ADR 0017): third-party code, like node_modules.
  { ignores: ['node_modules/**', 'dist/**', '.git/**', '.worktrees/**', '.claude/**', '.scratch/**', 'pi-sdk/**'] },
  // A suppression that no longer suppresses anything fails: its entry in scripts/test-runner/lint-tolerated.json is void.
  { linterOptions: { reportUnusedDisableDirectives: 'error' } },
  // The ecosystem's rule set (adopted in S2 of docs/engineering-harness-adoption/plan.md); the architecture rules below stay as they were.
  ...tseslint.configs.recommended.map(config => ({ ...config, files: ['**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}'] })),
  {
    files: ['**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}'],
    rules: {
      // The project's convention: a leading underscore marks a binding kept on purpose (a field dropped from a rest destructure,
      // a callback parameter the signature requires).
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrorsIgnorePattern: '^_', destructuredArrayIgnorePattern: '^_', ignoreRestSiblings: true },
      ],
      // Under Node's type stripping `import { type X }` still loads the module, while dependency-cruiser marks it type-only and the
      // import graph of validation by change does not follow it: an import of types only is written `import type { X }`.
      '@typescript-eslint/no-import-type-side-effects': 'error',
    },
  },
  {
    files: ['**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}'],
    languageOptions: { parser: tsParser, ecmaVersion: 'latest', sourceType: 'module' },
    rules: { 'no-restricted-syntax': ['error', ...loadingRestrictions, ...htmlByTemplateOnly] },
  },
  {
    files: ['src/**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}'],
    ignores: ['src/workers/**'],
    rules: { 'no-restricted-syntax': ['error', ...loadingRestrictions, privateSdkAlias, ...htmlByTemplateOnly] },
  },
  {
    files: ['src/control/**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}'],
    rules: { 'no-restricted-syntax': ['error', ...loadingRestrictions, privateSdkAlias, ...noAdapterNames, ...htmlByTemplateOnly] },
  },
  {
    files: ['src/control/rules/**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}'],
    rules: {
      'no-restricted-syntax': [
        'error',
        ...loadingRestrictions,
        privateSdkAlias,
        ...noAdapterNames,
        ...htmlByTemplateOnly,
        {
          selector: 'Identifier[name=/^(Date|performance|process|global|globalThis|setTimeout|setInterval|setImmediate)$/]',
          message: 'Pure Control rules use injected data/time, not ambient clocks or I/O.',
        },
        { selector: "MemberExpression[object.name='Math'][property.name='random']", message: 'Pure Control rules use injected data, not ambient randomness.' },
      ],
    },
  },
  // The product never swallows a failure in silence: an empty catch block or an empty function (`.catch(() => {})` included) says,
  // in a comment inside it, why the failure does not matter; one that hides a failure records it where the Operator sees it instead.
  {
    files: ['src/**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}'],
    rules: { 'no-empty': 'error', '@typescript-eslint/no-empty-function': 'error' },
  },
  // The Work record and the documents module own the storage documents; everything else goes through what they offer. The
  // storage migration rewrites every document of a format at once and is the one named exception.
  {
    files: ['src/**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}'],
    ignores: ['src/control/durable/work-record.ts', 'src/control/durable/documents.ts', 'src/control/durable/migration.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['**/work-record.js'],
              importNames: ['works', 'ticketIndex'],
              message: 'A storage document is read and changed only through the Work record.',
            },
            {
              group: ['**/documents.js'],
              importNames: ['installation', 'requests'],
              message: 'A storage document is read and changed only through the documents module.',
            },
          ],
        },
      ],
    },
  },
  // The template itself is the one place that constructs Html.
  { files: ['src/dashboard/html.ts'], rules: { 'no-restricted-syntax': ['error', ...loadingRestrictions, privateSdkAlias] } },
];
