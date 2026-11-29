const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { join } = require('node:path');

test('resolve scoped workspace exports to pinned source and retain statement lines', () => {
  const file = 'apps/front/src/main.ts';
  const code = [
    "import type { Job } from '@example/jobs'",
    "export { run } from '@example/jobs/run'",
    "async function load() { await import('@example/jobs/features/queue') }",
    "import '@example/jobs/private'",
    "import '@example/jobs/environment'",
    "import '@example/external'",
    "import '@example/omitted'",
    'async function dynamic(name: string) { await import(name) }',
  ].join('\n');
  const configs = [
    [
      'pnpm-workspace.yaml',
      "packages:\n  - 'packages/*'\n  - 'apps/*'\n  - '!packages/omitted'",
    ],
    [
      'packages/jobs/package.json',
      JSON.stringify({
        name: '@example/jobs',
        exports: {
          '.': { types: './lib/types/index.d.ts', default: './lib/index.js' },
          './run': { types: './lib/types/run.d.ts', default: './lib/run.js' },
          './features/*': './src/features/*.ts',
          './environment': {
            browser: './src/browser.ts',
            default: './src/node.ts',
          },
        },
      }),
    ],
    [
      'packages/jobs/tsconfig.json',
      '{"compilerOptions":{"rootDir":"src","outDir":"lib/types"}}',
    ],
    [
      'apps/front/package.json',
      '{"name":"front","dependencies":{"@example/jobs":"workspace:*"}}',
    ],
    [
      'packages/omitted/package.json',
      '{"name":"@example/omitted","main":"./src/index.ts"}',
    ],
  ];
  const entries = [
    [file, code],
    ...['index', 'run', 'private', 'node', 'browser', 'features/queue'].map(
      (n) => [`packages/jobs/src/${n}.ts`, 'export const version=1'],
    ),
    ['packages/omitted/src/index.ts', 'export const z=1'],
  ];
  const facts = JSON.parse(
    execFileSync('node', [join(__dirname, '../archreader/frontend.cjs')], {
      input: JSON.stringify({ root: 'src', configs, entries }),
    }),
  );
  assert.deepEqual(
    facts.sites.map((s) => [s[0], s[1], s[4][0]]),
    [
      [file, 1, 'packages/jobs/src/index.ts'],
      [file, 2, 'packages/jobs/src/run.ts'],
      [file, 3, 'packages/jobs/src/features/queue.ts'],
    ],
  );
  assert.deepEqual(Object.keys(facts.workspacePackages).sort(), [
    'apps/front',
    'packages/jobs',
  ]);
});

test('stream completed public objects exactly once, before a full model result is available', async () => {
  const { publicItems } = await import('../plugin/public-output.mjs');
  const events = [];
  const reader = publicItems((kind, row) => events.push([kind, row.name]));
  reader.feed('{"nodes":[{"name":"loop } ["}');
  assert.deepEqual(events, [['nodes', 'loop } [']]);
  reader.feed(',{"name":"session"}],"private":[{"name":"not public"}]}');
  assert.deepEqual(events, [
    ['nodes', 'loop } ['],
    ['nodes', 'session'],
  ]);
});
