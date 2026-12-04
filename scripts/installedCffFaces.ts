import { readFile } from 'node:fs/promises';

import { UnsupportedFeatureError } from '../packages/core/src/error/unsupportedFeatureError.ts';
import { parseOpenTypeFont } from '../packages/core/src/font/fontFile/parseOpenTypeFont.ts';

import { runText } from './readerOracle.ts';

/** A face of an installed font file: its path and its index in the file. */
export type InstalledFace = readonly [file: string, face: number];

/** The faces Fontconfig lists with CFF outlines: those the oracle tests read, and those parseOpenTypeFont refuses by design, which they skip. */
export interface InstalledCffFaces {
  readonly read: ReadonlyArray<InstalledFace>;
  readonly cff2: ReadonlyArray<InstalledFace>;
}

/** Whether parseOpenTypeFont refuses the face by design because its outlines are CFF2 (UnsupportedFeatureError reason `font-cff2`). Any other outcome, a face read or one refused for another reason, is false, so an oracle test reads that face and fails on the refusal. */
export const hasCff2Outlines = (bytes: Uint8Array, face: number): boolean => {
  try {
    parseOpenTypeFont(bytes, { face, copyInput: false });
    return false;
  } catch (error) {
    return error instanceof UnsupportedFeatureError && error.reason === 'font-cff2';
  }
};

/**
 * Every face `fc-list :fontformat=CFF` lists, sorted by file and face index. Fontconfig reports a font with CFF2 outlines as CFF too, and those faces are set apart in `cff2`.
 * The devcontainer and the CI oracle job install fonts-noto-cjk and Ghostscript, whose libgs10-common depends on fonts-urw-base35, so the Noto CJK and URW base35 families are among them.
 */
export const installedCffFaces = async (): Promise<InstalledCffFaces> => {
  const faces = (await runText('fc-list', [':fontformat=CFF', 'file', 'index']))
    .split('\n')
    .flatMap((line): Array<InstalledFace> => {
      const match = /^(.+): :index=(\d+)$/u.exec(line.trim());
      return match?.[1] === undefined ? [] : [[match[1], Number(match[2])]];
    })
    .toSorted(([left, leftIndex], [right, rightIndex]) => left.localeCompare(right) || leftIndex - rightIndex);
  const files = new Map<string, Uint8Array>();
  const read: Array<InstalledFace> = [];
  const cff2: Array<InstalledFace> = [];
  for (const [file, face] of faces) {
    const bytes = files.get(file) ?? new Uint8Array(await readFile(file));
    files.set(file, bytes);
    (hasCff2Outlines(bytes, face) ? cff2 : read).push([file, face]);
  }
  return { read, cff2 };
};

/** Whether a face belongs to a family the oracle tests require: Noto Sans, Sans Mono or Serif CJK, or URW base35. */
export const isRequiredFamily = ([file]: InstalledFace): boolean => /\/Noto(?:Sans|SansMono|Serif)CJK-[^/]*$/u.test(file) || file.includes('/urw-base35/');
