// Lists the entries of every workspace package from its exports maps, and reads the names an entry module re-exports.

import type { PackageManifest } from './packageManifest.ts';

import { existsSync } from 'node:fs';
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';

import { readManifest } from './packageManifest.ts';

/** A workspace package: its manifest's entries and the directory that holds it. */
export interface WorkspacePackage extends PackageManifest {
  readonly directory: string;
}

/** Every package under `packages/` of the repository at `root`, sorted by directory; throws when there is none. */
export const workspacePackages = async (root: string): Promise<Array<WorkspacePackage>> => {
  const directories = (await readdir(path.join(root, 'packages'), { withFileTypes: true })).filter(entry => entry.isDirectory()).map(entry => entry.name);
  const packages: Array<WorkspacePackage> = [];
  for (const directory of directories.toSorted()) {
    const file = path.join(root, 'packages', directory, 'package.json');
    if (existsSync(file)) {
      packages.push({ ...readManifest(file, JSON.parse(await readFile(file, 'utf8'))), directory: path.dirname(file) });
    }
  }
  if (packages.length === 0) {
    throw new Error(`no package found under ${path.join(root, 'packages')}`);
  }
  return packages;
};

const reExportBlocks = /export\s+(type\s+)?\{([^}]+)\}\s+from\s+'([^']+)'/gu;

/** One name an entry module re-exports, and the module it re-exports it from. */
export interface ReExport {
  readonly name: string;
  readonly from: string;
  /** Whether the name is exported as a type only. */
  readonly typeOnly: boolean;
}

/** The names of the `export { … } from` and `export type { … } from` statements of an entry module's text, in source order. */
export const reExports = (text: string): Array<ReExport> => {
  const names: Array<ReExport> = [];
  for (const match of text.matchAll(reExportBlocks)) {
    const [, typeKeyword, list, from] = match;
    if (list === undefined || from === undefined) {
      continue;
    }
    for (const item of list.split(',')) {
      const trimmed = item.trim();
      const inlineType = trimmed.startsWith('type ');
      const name = trimmed
        .replace(/^type\s+/u, '')
        .split(/\s+as\s+/u)
        .at(-1);
      if (name !== undefined && name.length > 0) {
        names.push({ name, from, typeOnly: typeKeyword !== undefined || inlineType });
      }
    }
  }
  return names;
};

/** The export statements of an entry module's text that `reExports` does not read, which a check built on it would miss. */
export const unreadExports = (text: string): Array<string> => text.replaceAll(reExportBlocks, '').match(/\bexport\b[^;]*;?/gu) ?? [];
