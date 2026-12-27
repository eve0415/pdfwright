import type { ContainerFacts } from '../read/readContainer.ts';
import type { NativeReadResult } from '../read/readNative.ts';

import { readIllustratorContainer as readContainer } from '../read/readContainer.ts';
import { readIllustratorPdfParts } from '../read/readIllustratorPdf.ts';

import { decodeZstandard } from './decodeZstandard.ts';

export type { ContainerFacts } from '../read/readContainer.ts';

export interface ReadResult extends ContainerFacts {
  readonly document: NativeReadResult['document'];
  readonly nativeOrigin: NativeReadResult['nativeOrigin'];
  readonly header: ReadonlyMap<string, string>;
  readonly unknownBlocks: ReadonlyArray<string>;
  readonly skipped: NativeReadResult['skipped'];
}

/** Resolves Illustrator page-piece streams and decompresses their native payload with fzstd, a development dependency. */
export const readIllustratorContainer = (pdf: Uint8Array): ContainerFacts => readContainer(pdf, decodeZstandard);

/** Reads the supported Illustrator-native layer model and every container fact, decompressing with fzstd. */
export const readIllustratorPdf = (pdf: Uint8Array): ReadResult => {
  const { facts, read } = readIllustratorPdfParts(pdf, decodeZstandard);
  return { ...facts, document: read.document, nativeOrigin: read.nativeOrigin, header: read.header, unknownBlocks: read.unknownBlocks, skipped: read.skipped };
};
