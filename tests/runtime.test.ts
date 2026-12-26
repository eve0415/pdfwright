import type { Runtime } from './providedContext.ts';

import { readConfigureGlobal } from 'fast-check';
import { describe, expect, inject, it } from 'vitest';

import { readManifest } from '../scripts/packageManifest.ts';

// Vite expands the globs when it transforms this file, so a package added later is loaded here too; an entry outside them fails the comparison with the exports maps.
const manifests = import.meta.glob('../packages/*/package.json', { eager: true });
const entries = {
  ...import.meta.glob('../packages/*/src/index.ts', { eager: true }),
  ...import.meta.glob('../packages/*/src/codec.ts', { eager: true }),
  ...import.meta.glob('../packages/*/src/inspect.ts', { eager: true }),
  ...import.meta.glob('../packages/*/src/print.ts', { eager: true }),
  ...import.meta.glob('../packages/*/src/render.ts', { eager: true }),
  ...import.meta.glob('../packages/*/src/testing.ts', { eager: true }),
};

/** `../packages/<name>` for a path inside a package. */
const packageDirectory = (file: string): string => file.split('/').slice(0, 3).join('/');

/** The runtime this module is evaluated in, read from globals only that runtime defines. */
const detectRuntime = (): Runtime => {
  if ('Bun' in globalThis) {
    return 'bun';
  }
  if ('Deno' in globalThis) {
    return 'deno';
  }
  // workerd reports this fixed user agent: https://developers.cloudflare.com/workers/runtime-apis/web-standards/#navigatoruseragent
  if (navigator.userAgent === 'Cloudflare-Workers') {
    return 'workers';
  }
  if ('document' in globalThis) {
    return 'browser';
  }
  return 'node';
};

describe('runtime', () => {
  it('runs the test body in the runtime its project is configured for', () => {
    expect(detectRuntime()).toBe(inject('runtime'));
  });

  // The oldest compatibility date the library supports on Cloudflare Workers, from which workerd defines WeakRef.
  it('runs workerd no earlier than 2025-05-05, and has WeakRef in every runtime', () => {
    const date = inject('compatibilityDate');
    const workerd = date === undefined ? 'not workerd' : date >= '2025-05-05' ? 'workerd from 2025-05-05' : 'workerd before 2025-05-05';
    expect([workerd, typeof WeakRef]).toStrictEqual([inject('runtime') === 'workers' ? 'workerd from 2025-05-05' : 'not workerd', 'function']);
  });

  it('loads the property-test setup, which sets a seed and a run count', () => {
    // fast-check draws a fresh seed and runs 100 times unless the setup file configured it.
    const { seed, numRuns } = readConfigureGlobal();
    expect([typeof seed, typeof numRuns]).toStrictEqual(['number', 'number']);
  });

  it('loads every entry the exports maps name, each with exports', () => {
    const loaded = Object.entries(entries).map(([file, entry]) => `${file} ${Object.keys(entry).length > 0 ? 'has exports' : 'is empty'}`);
    // A list rather than a map, so that two subpaths naming one source module fail rather than collapse into one entry.
    const named = Object.entries(manifests).flatMap(([file, module]) =>
      readManifest(file, 'default' in module ? module.default : undefined).entries.map(({ source }) => `${packageDirectory(file)}/${source} has exports`),
    );
    expect(loaded.toSorted()).toStrictEqual(named.toSorted());
  });
});
