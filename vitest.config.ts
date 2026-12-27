import type { Runtime } from './tests/providedContext.ts';
import type { TestProjectInlineConfiguration } from 'vitest/config';

import { readFile } from 'node:fs/promises';

import { cloudflareTest } from '@cloudflare/vitest-plugin';
import { playwright } from '@vitest/browser-playwright';
import { defineConfig } from 'vitest/config';

const include = ['packages/*/src/**/*.test.ts', 'tests/**/*.test.ts'];
const oracleInclude = ['packages/*/src/**/*.oracle.test.ts', 'tests/**/*.oracle.test.ts'];
const nodeInclude = ['packages/*/src/**/*.node.test.ts', 'tests/**/*.node.test.ts', 'scripts/**/*.node.test.ts'];

const testTimeout = 30_000;

const WORKERS_COMPATIBILITY_DATE = '2026-12-17';

// The oldest compatibility date the library supports on Cloudflare Workers, which the workers-floor project runs the public entries at.
const WORKERS_COMPATIBILITY_FLOOR = '2025-05-05';
const workersFloorInclude = ['tests/publicApi.test.ts', 'tests/runtime.test.ts'];

const project = (runtime: Runtime) => ({ name: runtime, include, exclude: [...oracleInclude, ...nodeInclude], provide: { runtime }, testTimeout });

const workersProject = (
  compatibilityDate: string,
  overrides: { readonly name?: string; readonly include?: Array<string> } = {},
): TestProjectInlineConfiguration => ({
  plugins: [cloudflareTest({ miniflare: { compatibilityDate, compatibilityFlags: [] } })],
  test: { ...project('workers'), ...overrides, provide: { runtime: 'workers', compatibilityDate } },
});

// Bun and Deno each run this config in their own process, and there the suite runs once, in that runtime.
// Everywhere else the config runs in Node, which hosts the Node, browser, workerd and oracle projects.
const projects = (): Array<TestProjectInlineConfiguration> => {
  if ('Bun' in globalThis) {
    return [{ test: project('bun') }];
  }
  if ('Deno' in globalThis) {
    return [{ test: project('deno') }];
  }
  return [
    // V8 keeps a function, and the context it closes over, alive while a background compilation of it is pending, so the node project compiles on the main thread, and the heap its tests measure after a collection does not depend on how far the compiler threads have got.
    { test: { ...project('node'), include: [...include, ...nodeInclude], exclude: oracleInclude, execArgv: ['--expose-gc', '--no-concurrent-recompilation'] } },
    { test: { name: 'oracle', include: oracleInclude, provide: { runtime: 'node' }, testTimeout } },
    {
      optimizeDeps: { include: ['fast-check', 'fflate', 'fzstd', 'pako'] },
      test: {
        ...project('browser'),
        browser: { enabled: true, headless: true, provider: playwright(), instances: [{ browser: 'chromium' }] },
      },
    },
    workersProject(WORKERS_COMPATIBILITY_DATE),
    workersProject(WORKERS_COMPATIBILITY_FLOOR, { name: 'workers-floor', include: workersFloorInclude }),
  ];
};

export default defineConfig({
  plugins: [
    {
      name: 'icc-fixture-bytes',
      async load(id: string): Promise<string | undefined> {
        const suffix = '?icc-bytes';
        if (!id.endsWith(suffix)) {
          return undefined;
        }
        const bytes = await readFile(id.slice(0, -suffix.length));
        return `export default Uint8Array.from(atob('${bytes.toString('base64')}'), character => character.charCodeAt(0));`;
      },
    },
  ],
  test: {
    restoreMocks: true,
    unstubEnvs: true,
    unstubGlobals: true,
    expect: { requireAssertions: true },
    sequence: { shuffle: true },
    setupFiles: ['tests/setupFastCheck.ts'],
    coverage: { include: ['packages/*/src/**/*.ts'], exclude: ['packages/*/src/**/testing/**/!(pdfBuilder.ts)'], reportOnFailure: true },
    projects: projects(),
  },
});
