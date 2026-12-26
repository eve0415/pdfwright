import type { TestObject, TestSection } from '@pdfwright/core/testing';

import { deflateZlib } from '@pdfwright/core/codec';
import { buildPdf, latin1Text, streamBody } from '@pdfwright/core/testing';

/** One stream in the Illustrator `/Private` dictionary, stored as given under its filter. The key is written as given, so a test can name blocks in either spelling. */
export interface ShapedStream {
  readonly key: string;
  readonly stored: Uint8Array;
  readonly filter?: string;
  /** Stream dictionary entries other than Length. */
  readonly dictionary?: string;
  /** Object number of an indirect Length. */
  readonly lengthReference?: number;
}

/** The parts of an Illustrator page-piece container that a test replaces; every other object is fixed. */
export interface ShapedPdfInput {
  readonly streams: ReadonlyArray<ShapedStream>;
  readonly objects?: ReadonlyArray<TestObject>;
  readonly objectStreams?: TestSection['objectStreams'];
  /** Direct `/Private` entries after the stream references, such as `/ContainerVersion 9`. */
  readonly privateEntries?: string;
  /** The page's `/LastModified` string body. */
  readonly pageDate?: string;
  /** The page's `/PieceInfo` value. */
  readonly pieceInfo?: string;
  /** The entries of the Illustrator page-piece dictionary, object 5. */
  readonly applicationEntries?: string;
  /** Puts the page in an object stream indexed by a cross-reference stream. */
  readonly pageInObjectStream?: boolean;
  /** An incremental update appended to the file. */
  readonly update?: ReadonlyArray<TestObject>;
  /** The box entries of each page, `/MediaBox[0 0 200 200]` for one page by default; every page shares the first page's page-piece data. */
  readonly pageBoxes?: ReadonlyArray<string>;
}

export const SHAPED_DATE = "D:20260927204901+09'00'";
const STREAM_BASE = 10;
const PAGE_BASE = 1000;

/** The `%AI12_CompressedData` wrapper around zlib data, which the reader inflates without a Zstandard decoder. */
export const zlibWrapped = (native: Uint8Array): Uint8Array => {
  const header = new TextEncoder().encode('%AI12_CompressedData');
  const data = deflateZlib(native);
  const wrapped = new Uint8Array(header.length + data.length);
  wrapped.set(header);
  wrapped.set(data, header.length);
  return wrapped;
};

/** The `%AI24_ZStandard_Data` wrapper around a Zstandard frame. */
export const zstandardWrapped = (frame: Uint8Array): Uint8Array => {
  const header = new TextEncoder().encode('%AI24_ZStandard_Data');
  const wrapped = new Uint8Array(header.length + frame.length);
  wrapped.set(header);
  wrapped.set(frame, header.length);
  return wrapped;
};

/** The two spellings of the private-data block keys. */
export type BlockKeySpelling = 'AIPDFPrivateData' | 'AIPrivateData';

/** Splits bytes into blocks of the given lengths and a last block holding the rest. */
export const splitBlocks = (bytes: Uint8Array, lengths: ReadonlyArray<number>): Array<Uint8Array> => {
  const output: Array<Uint8Array> = [];
  let offset = 0;
  for (const length of lengths) {
    output.push(bytes.slice(offset, offset + length));
    offset += length;
  }
  output.push(bytes.slice(offset));
  return output;
};

/** Names each block with the spelling and its number, counted from 1. */
export const privateDataBlocks = (spelling: BlockKeySpelling, blocks: ReadonlyArray<Uint8Array>): Array<ShapedStream> =>
  blocks.map((stored, index) => ({ key: `${spelling}${String(index + 1)}`, stored }));

/**
 * A plain-text header block shaped like block 1 of files saved by Illustrator 28 to 31 with ContainerVersion 11: bounding-box comments, `extraLines`, and an `%AI7_Thumbnail` of 2 × 2 pixels as hex data between `%%BeginData` and `%%EndData`, with CR line ends.
 */
export const privateDataTextHeader = (extraLines: ReadonlyArray<string> = []): Uint8Array =>
  new TextEncoder().encode(
    [
      '%%BoundingBox: 0 0 100 70',
      '%%HiResBoundingBox: 0 0 100 70',
      ...extraLines,
      '%AI7_Thumbnail: 2 2 8',
      '%%BeginData: 12 Hex Bytes',
      '%FF00FF00',
      '%00FF00FF',
      '%%EndData',
      '',
    ].join('\r'),
  );

/** Writes a PDF of one page, or of the pages `pageBoxes` gives, shaped like an Illustrator export, with each object written as text so a test can make any entry malformed. */
export const illustratorShapedPdf = (input: ShapedPdfInput): Uint8Array => {
  const pageDate = input.pageDate ?? SHAPED_DATE;
  const [firstBoxes = '/MediaBox[0 0 200 200]', ...otherBoxes] = input.pageBoxes ?? [];
  const pageWith = (boxes: string): string =>
    `<</Type/Page/Parent 2 0 R${boxes}/Resources<<>>/Contents 4 0 R/PieceInfo ${input.pieceInfo ?? '<< /Illustrator 5 0 R >>'}/LastModified(${pageDate})>>`;
  const page = pageWith(firstBoxes);
  const others = otherBoxes.map((boxes, index) => ({ number: PAGE_BASE + index, body: pageWith(boxes) }));
  const kids = ['3 0 R', ...others.map(({ number }) => `${String(number)} 0 R`)].join(' ');
  const references = input.streams.map((stream, index) => `/${stream.key} ${String(STREAM_BASE + index)} 0 R`).join(' ');
  const objects: Array<TestObject> = [
    { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
    { number: 2, body: `<</Type/Pages/Kids[${kids}]/Count ${String(others.length + 1)}>>` },
    ...others,
    ...(input.pageInObjectStream === true ? [] : [{ number: 3, body: page }]),
    { number: 4, body: streamBody('', 'q 0 0 0 1 k 20 20 30 30 re f Q') },
    { number: 5, body: `<<${input.applicationEntries ?? `/LastModified(${SHAPED_DATE})/Private 6 0 R`}>>` },
    { number: 6, body: `<< ${references} ${input.privateEntries ?? ''} >>` },
    ...input.streams.map((stream, index) => {
      const dictionary = (stream.filter === undefined ? '' : `/Filter/${stream.filter}`) + (stream.dictionary ?? '');
      const data = latin1Text(stream.stored);
      return {
        number: STREAM_BASE + index,
        body:
          stream.lengthReference === undefined
            ? streamBody(dictionary, data)
            : `<<${dictionary}/Length ${String(stream.lengthReference)} 0 R>>\nstream\n${data}\nendstream`,
      };
    }),
    ...(input.objects ?? []),
  ];
  const objectStreams = [...(input.objectStreams ?? [])];
  if (input.pageInObjectStream === true) {
    objectStreams.push({ number: 9, members: [{ number: 3, body: page }] });
  }
  const first: TestSection = { xref: objectStreams.length === 0 ? 'classic' : 'stream', objects, objectStreams, trailer: '/Root 1 0 R' };
  const sections: Array<TestSection> = input.update === undefined ? [first] : [first, { xref: 'classic', objects: input.update, trailer: '/Root 1 0 R' }];
  return buildPdf(sections).bytes;
};
