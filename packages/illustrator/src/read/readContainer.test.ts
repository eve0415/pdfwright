import type { ShapedPdfInput, ShapedStream } from '../testing/illustratorShapedPdf.ts';
import type { ContainerFacts } from './readContainer.ts';

import {
  InvalidArgumentError,
  ParseError,
  ResourceLimitError,
  UnsupportedFeatureError,
  ValidationError,
  createDocument,
  loadDocument,
  pdfDate,
  pdfReference,
  pt,
  rect,
} from '@pdfwright/core';
import { deflateZlib } from '@pdfwright/core/codec';
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { comparison } from '../../../core/src/testing/byteComparison.ts';
import { attachPrivateData } from '../container/privateData.ts';
import { IllustratorResourceLimitError } from '../error/illustratorResourceLimitError.ts';
import { decodeZstandard } from '../testing/decodeZstandard.ts';
import {
  SHAPED_DATE,
  illustratorShapedPdf,
  privateDataBlocks,
  privateDataTextHeader,
  splitBlocks,
  zlibWrapped,
  zstandardWrapped,
} from '../testing/illustratorShapedPdf.ts';
import { rawZstandardFrame } from '../testing/rawZstandardFrame.ts';
import { writeIllustratorPdfExample } from '../testing/writeIllustratorPdfExample.ts';
import { encodeRawFrame, encodeZstandardFrame } from '../zstd/frame.ts';

import { IllustratorContainerError } from './illustratorContainerError.ts';
import { NativeWork } from './nativeWork.ts';
import { readIllustratorContainer, readPrivateStream } from './readContainer.ts';
import { readIllustratorPdf } from './readIllustratorPdf.ts';

const encoder = new TextEncoder();
const native = encoder.encode('%!PS-Adobe-3.0 \r%%Title: (Container)\r%%EndComments\r%AI5_BeginLayer\r');
const wrapped = zlibWrapped(native);
const metaData = native.subarray(0, 46);
const block = { key: 'AIPDFPrivateData1', stored: wrapped };
const metaStream = { key: 'AIMetaData', stored: metaData };

const thrown = (action: () => void): Error | undefined => {
  try {
    action();
  } catch (error: unknown) {
    if (error instanceof Error) {
      return error;
    }
    throw error;
  }
  return undefined;
};

describe('Illustrator container reader', () => {
  it('reads the facts of a container written without the package writer', () => {
    const facts = readIllustratorContainer(
      illustratorShapedPdf({ streams: [metaStream, block], privateEntries: '/ContainerVersion 9 /NumBlock 1' }),
      decodeZstandard,
    );
    const { pageTrimSize, pageSpotColorants, metaData: readMetaData, versions, work, ...data } = facts;
    expect(pageTrimSize(0)).toStrictEqual([pt(200), pt(200)]);
    expect(pageSpotColorants([0])).toStrictEqual([]);
    expect(work).toBeInstanceOf(NativeWork);
    expect(readMetaData()).toStrictEqual(metaData);
    expect(versions()).toStrictEqual({ containerVersion: 9, creatorVersion: undefined, roundtripStreamType: undefined, roundtripVersion: undefined });
    expect(data).toStrictEqual({
      privateKeys: ['AIMetaData', 'AIPDFPrivateData1', 'ContainerVersion', 'NumBlock'],
      numBlock: 1,
      privateDataHeader: undefined,
      blockLengths: [wrapped.length],
      compression: { kind: 'zlib' },
      frameHeaderDescriptor: undefined,
      windowDescriptor: undefined,
      pageDate: encoder.encode(SHAPED_DATE),
      applicationDate: encoder.encode(SHAPED_DATE),
      native,

      pageCount: 1,
    });
  });

  it('joins private-data blocks in numeric order whatever order their keys are written in', () => {
    // Ten blocks of distinct lengths written 10, 2, 1, 3 … 9, so neither the written order nor the text order of the keys is the numeric one.
    const lengths = [11, 12, 13, 14, 15, 16, 17, 18, 19];
    const pieces = splitBlocks(wrapped, lengths);
    const order = [10, 2, 1, 3, 4, 5, 6, 7, 8, 9];
    const streams = order.map(index => ({ key: `AIPDFPrivateData${String(index)}`, stored: pieces[index - 1] ?? new Uint8Array() }));
    const facts = readIllustratorContainer(illustratorShapedPdf({ streams }), decodeZstandard);
    expect(facts.native).toStrictEqual(native);
    expect(facts.blockLengths).toStrictEqual(pieces.map(piece => piece.length));
  });

  // ISO 32000-1:2008, 7.4.4: FlateDecode data is a zlib stream.
  it('inflates FlateDecode blocks and metadata', () => {
    const [first = new Uint8Array(), second = new Uint8Array()] = splitBlocks(wrapped, [30]);
    const streams = [
      { key: 'AIMetaData', stored: deflateZlib(metaData), filter: 'FlateDecode' },
      { key: 'AIPDFPrivateData1', stored: first },
      { key: 'AIPDFPrivateData2', stored: deflateZlib(second), filter: 'FlateDecode' },
    ];
    const facts = readIllustratorContainer(illustratorShapedPdf({ streams }), decodeZstandard);
    expect([facts.native, facts.metaData(), facts.blockLengths]).toStrictEqual([native, metaData, [first.length, second.length]]);
  });

  // ISO 32000-1:2008, 7.3.8.2, Table 5: filters in an array are applied in order.
  it('decodes a block with a filter array in order', () => {
    const stored = deflateZlib(Uint8Array.of(wrapped.length - 1, ...wrapped, 128));
    const pdf = illustratorShapedPdf({ streams: [{ ...block, stored, dictionary: '/Filter[/FlateDecode/RunLengthDecode]' }] });
    const facts = readIllustratorContainer(pdf, decodeZstandard);
    expect([facts.native, facts.blockLengths]).toStrictEqual([native, [wrapped.length]]);
  });

  // ISO 32000-1:2008, 7.3.10: a reference can stand in for a name object.
  it('decodes a block with an indirect Filter', () => {
    const pdf = illustratorShapedPdf({
      streams: [{ ...block, stored: deflateZlib(wrapped), dictionary: '/Filter 20 0 R' }],
      objects: [{ number: 20, body: '/FlateDecode' }],
    });
    const facts = readIllustratorContainer(pdf, decodeZstandard);
    expect([facts.native, facts.blockLengths]).toStrictEqual([native, [wrapped.length]]);
  });

  // ISO 32000-1:2008, 7.3.10, Example 3: a stream Length can be indirect; 7.3.9: a null dictionary entry is equivalent to an omitted entry.
  it('reads a block with an indirect Length and a Filter that resolves to null', () => {
    const header = encoder.encode('% text header with an embedded endstream\nendobj marker\r');
    const pdf = illustratorShapedPdf({
      streams: [
        { ...block, stored: header, dictionary: '/Filter 21 0 R', lengthReference: 20 },
        { key: 'AIPDFPrivateData2', stored: wrapped },
      ],
      objects: [
        { number: 20, body: String(header.length) },
        { number: 21, body: 'null' },
      ],
    });
    const original = pdf.slice();
    const facts = readIllustratorContainer(pdf, decodeZstandard);
    expect([facts.native, facts.blockLengths, facts.privateDataHeader]).toStrictEqual([native, [header.length, wrapped.length], header]);
    facts.privateDataHeader?.fill(0);
    expect(pdf).toStrictEqual(original);
  });

  // ISO 32000-1:2008, 7.4.4.4: PNG Sub (tag 1) stores each byte minus the byte to its left.
  it('applies the predictor in the DecodeParms of a block', () => {
    const predicted = Uint8Array.of(1, ...wrapped.map((byte, index) => byte - (wrapped[index - 1] ?? 0)));
    const pdf = illustratorShapedPdf({
      streams: [
        { ...block, stored: deflateZlib(predicted), filter: 'FlateDecode', dictionary: `/DecodeParms<</Predictor 11/Columns ${String(wrapped.length)}>>` },
      ],
    });
    const facts = readIllustratorContainer(pdf, decodeZstandard);
    expect([facts.native, facts.blockLengths]).toStrictEqual([native, [wrapped.length]]);
  });

  it.each([
    // ISO 32000-1:2008, 7.4.3: one ASCII85 group encoding %AI1, followed by EOD.
    { filter: 'ASCII85Decode', stored: encoder.encode(',sb*W~>') },
    // ISO 32000-1:2008, 7.4.4.2: the 9-bit LZW codes for Clear, %, A, I, 1 and EOD.
    { filter: 'LZWDecode', stored: Uint8Array.of(128, 9, 72, 36, 145, 140, 4) },
  ])('decodes $filter on a block', ({ filter, stored }) => {
    const tail = wrapped.subarray(4);
    const pdf = illustratorShapedPdf({
      streams: [
        { ...block, filter, stored },
        { key: 'AIPDFPrivateData2', stored: tail },
      ],
    });
    const facts = readIllustratorContainer(pdf, decodeZstandard);
    expect([facts.native, facts.blockLengths]).toStrictEqual([native, [4, tail.length]]);
  });

  // ISO 32000-1:2008, 7.5.7: a page dictionary may be stored in an object stream, which a cross-reference stream indexes.
  it('reads a page held in an object stream', () => {
    const facts = readIllustratorContainer(illustratorShapedPdf({ streams: [block], pageInObjectStream: true }), decodeZstandard);
    expect([facts.native, facts.pageDate]).toStrictEqual([native, encoder.encode(SHAPED_DATE)]);
  });

  // ISO 32000-1:2008, 7.5.6: the most recent copy of each object is the one accessed from the file.
  it('reads the page-piece dictionary an incremental update replaced', () => {
    const update = [{ number: 5, body: '<</LastModified(D:20261001000000Z)/Private 6 0 R>>' }];
    const facts = readIllustratorContainer(illustratorShapedPdf({ streams: [block], update }), decodeZstandard);
    expect([facts.applicationDate, facts.pageDate]).toStrictEqual([encoder.encode('D:20261001000000Z'), encoder.encode(SHAPED_DATE)]);
  });

  // RFC 8878, 3.1.1.1.2: a frame with the Single_Segment_flag set has no Window_Descriptor.
  it.each([
    { descriptor: 0x60, windowDescriptor: undefined },
    { descriptor: 0xa0, windowDescriptor: undefined },
    { descriptor: 0x40, windowDescriptor: 0x58 },
    { descriptor: 0x00, windowDescriptor: 0x58 },
  ])('reports the window descriptor of a frame with header descriptor $descriptor', ({ descriptor, windowDescriptor }) => {
    const content = Uint8Array.from({ length: 300 }, (_, index) => index % 251);
    const facts = readIllustratorContainer(
      illustratorShapedPdf({ streams: [{ key: 'AIPDFPrivateData1', stored: zstandardWrapped(rawZstandardFrame(content, descriptor)) }] }),
      decodeZstandard,
    );
    expect([facts.native, facts.compression]).toStrictEqual([content, { kind: 'zstandard', frameHeaderDescriptor: descriptor, windowDescriptor }]);
  });

  it('refuses a Zstandard frame of four bytes at the end of the payload', () => {
    const pdf = illustratorShapedPdf({ streams: [{ key: 'AIPDFPrivateData1', stored: zstandardWrapped(Uint8Array.of(0x28, 0xb5, 0x2f, 0xfd)) }] });
    const error = thrown(() => {
      readIllustratorContainer(pdf, decodeZstandard);
    });
    expect(error).toBeInstanceOf(ParseError);
    expect(error).toMatchObject({ offset: 24 });
  });

  it('passes a single-segment Zstandard frame to the decoder without a window descriptor', () => {
    // RFC 8878, 3.1.1.1.1: descriptor 0x20 sets the Single_Segment_flag, so the header has a one-byte content size and no Window_Descriptor.
    const payload = Uint8Array.of(1);
    const frame = rawZstandardFrame(payload, 0x20);
    const frames: Array<Uint8Array> = [];
    const pdf = illustratorShapedPdf({ streams: [{ key: 'AIPDFPrivateData1', stored: zstandardWrapped(frame) }] });
    const facts = readIllustratorContainer(pdf, bytes => {
      frames.push(bytes);
      return decodeZstandard(bytes);
    });
    expect([frames, facts.native, facts.compression]).toStrictEqual([
      [frame],
      payload,
      { kind: 'zstandard', frameHeaderDescriptor: 0x20, windowDescriptor: undefined },
    ]);
  });

  it('reads concatenated Zstandard frames when the first declares a content size', () => {
    const first = Uint8Array.of(5, 13);
    const second = Uint8Array.of(21, 34, 55);
    const frames = Uint8Array.of(...rawZstandardFrame(first, 0x20), ...rawZstandardFrame(second, 0x00));
    const pdf = illustratorShapedPdf({ streams: [{ key: 'AIPDFPrivateData1', stored: zstandardWrapped(frames) }] });
    expect(readIllustratorContainer(pdf, decodeZstandard).native).toStrictEqual(Uint8Array.of(...first, ...second));
  });

  it('reads an ordinary Zstandard frame after a skippable frame', () => {
    const content = Uint8Array.of(5, 13, 21);
    // RFC 8878, 3.1.2: the skippable magic is followed by a four-byte little-endian size and that many bytes.
    const skipped = new Uint8Array(0xc0).fill(7);
    const frames = Uint8Array.of(0x50, 0x2a, 0x4d, 0x18, 0xc0, 0, 0, 0, ...skipped, ...rawZstandardFrame(content, 0x20));
    const pdf = illustratorShapedPdf({ streams: [{ key: 'AIPDFPrivateData1', stored: zstandardWrapped(frames) }] });
    expect(readIllustratorContainer(pdf, decodeZstandard).native).toStrictEqual(content);
  });
});

// Each row changes one object of the container the first test reads. ISO 32000-1:2008, 14.5: page-piece data lives in the page's PieceInfo dictionary, keyed by the conforming product's name, and each data dictionary carries a LastModified date.
const refusals = [
  { name: 'page-piece data without an Illustrator entry', input: { streams: [block], pieceInfo: '<< /Other 5 0 R >>' }, error: ValidationError },
  {
    name: 'a Private entry that is not a dictionary',
    input: { streams: [block], applicationEntries: `/LastModified(${SHAPED_DATE})/Private 7` },
    error: ParseError,
  },
  { name: 'an Illustrator entry without LastModified', input: { streams: [block], applicationEntries: '/Private 6 0 R' }, error: ParseError },
  { name: 'a Private dictionary without private-data blocks', input: { streams: [metaStream] }, error: ValidationError },
] as const satisfies Array<{ name: string; input: ShapedPdfInput; error: typeof ParseError | typeof ValidationError }>;

describe('Illustrator container refusals', () => {
  it('refuses a ContainerVersion that is not an integer when the versions are read, not before', () => {
    const { versions, native: read } = readIllustratorContainer(
      illustratorShapedPdf({ streams: [block], privateEntries: '/ContainerVersion 9.5' }),
      decodeZstandard,
    );
    expect(read).toStrictEqual(native);
    expect(versions).toThrow(ParseError);
  });

  it.each(refusals)('refuses $name', ({ input, error }) => {
    const pdf = illustratorShapedPdf(input);
    expect(() => readIllustratorContainer(pdf, decodeZstandard)).toThrow(error);
  });

  it.each([
    { name: 'an image filter', dictionary: '/Filter/DCTDecode', reason: 'stream-filter' },
    { name: 'an unknown filter', dictionary: '/Filter/Unknown', reason: 'stream-filter' },
    { name: 'a Crypt filter requiring decryption', dictionary: '/Filter/Crypt/DecodeParms<</Name/StdCF>>', reason: 'stream-filter' },
    { name: 'an external-file stream', dictionary: '/F(external)', reason: 'external-stream' },
  ])('refuses $name on a private-data block', ({ dictionary, reason }) => {
    const pdf = illustratorShapedPdf({ streams: [{ ...block, dictionary }] });
    const read = (): ContainerFacts => readIllustratorContainer(pdf, decodeZstandard);
    expect(read).toThrow(UnsupportedFeatureError);
    expect(read).toThrow(expect.objectContaining({ reason }));
  });

  it('refuses malformed decode parameters on a private-data block', () => {
    const pdf = illustratorShapedPdf({
      streams: [{ ...block, stored: deflateZlib(wrapped), filter: 'FlateDecode', dictionary: '/DecodeParms<</Columns/bad>>' }],
    });
    const read = (): ContainerFacts => readIllustratorContainer(pdf, decodeZstandard);
    expect(read).toThrow(ParseError);
    expect(read).toThrow(expect.objectContaining({ offset: 0, reason: 'stream-filter' }));
  });

  it('refuses a private-data block that references a non-stream object', () => {
    const pdf = illustratorShapedPdf({ streams: [], privateEntries: '/AIPDFPrivateData1 10 0 R', objects: [{ number: 10, body: '17' }] });
    const read = (): ContainerFacts => readIllustratorContainer(pdf, decodeZstandard);
    expect(read).toThrow(IllustratorContainerError);
    expect(read).toThrow(expect.objectContaining({ containerReason: 'stream-type' }));
  });

  it('reads a private-data block at the stream resolution depth limit and refuses one level deeper', () => {
    const pdf = (depth: number): Uint8Array =>
      illustratorShapedPdf({
        streams: [{ ...block, lengthReference: 40 }],
        objects: Array.from({ length: depth - 1 }, (_, index) => ({
          number: 40 + index,
          body: index === depth - 2 ? String(wrapped.length) : `<</Length ${String(41 + index)} 0 R>>\nstream\nq Q\nendstream`,
        })),
      });
    const atLimit = readIllustratorContainer(pdf(32), decodeZstandard);
    expect([atLimit.native, atLimit.blockLengths]).toStrictEqual([native, [wrapped.length]]);
    const pastLimit = pdf(33);
    const read = (): ContainerFacts => readIllustratorContainer(pastLimit, decodeZstandard);
    expect(read).toThrow(ResourceLimitError);
    expect(read).toThrow(expect.objectContaining({ reason: 'stream-resolution-depth' }));
  });

  it('retains the PDF decoded-byte limit for an object stream that holds a block Length', () => {
    const limit = 16 * 1024 * 1024;
    const length = String(wrapped.length);
    const overhead = `20 0 21 ${String(length.length + 1)} \n${length}\n()\n`.length;
    const pdf = (size: number): Uint8Array =>
      illustratorShapedPdf({
        streams: [{ ...block, lengthReference: 20 }],
        objectStreams: [
          {
            number: 9,
            encoding: 'flate',
            members: [
              { number: 20, body: length },
              { number: 21, body: `(${' '.repeat(size - overhead)})` },
            ],
          },
        ],
      });
    const atLimit = readIllustratorContainer(pdf(limit), decodeZstandard, 2 ** 40);
    expect([atLimit.native, atLimit.blockLengths]).toStrictEqual([native, [wrapped.length]]);
    const pastLimit = pdf(limit + 1);
    const read = (): ContainerFacts => readIllustratorContainer(pastLimit, decodeZstandard, 2 ** 40);
    expect(read).toThrow(ResourceLimitError);
    expect(read).toThrow(expect.objectContaining({ reason: 'max-decoded-bytes' }));
  });
});

// Every block 1 to 3 is present once, so a key repeated beside them, in the same dictionary or the same object, leaves them counted.
const countedPrivate = `/LastModified(${SHAPED_DATE})/Private << /AIPDFPrivateData1 10 0 R /AIPDFPrivateData2 11 0 R /AIPDFPrivateData3 12 0 R /NumBlock 3 >>`;

// A key for block 1 of `bytes` bytes, its number written with leading zeros.
const blockKeyOf = (bytes: number): string => `${'0'.repeat(bytes - 'AIPDFPrivateData'.length - 1)}1`;

describe('private-data block key length', () => {
  // Escaping the zeros makes the written name longer than the decoded PDF name.
  const limitKey = `AIPDFPrivateData${blockKeyOf(127).replaceAll('0', '#30')}`;
  const longKey = `AIPDFPrivateData${blockKeyOf(128)}`;

  it.each(['', '/NumBlock 1'])('reads a 127-byte block key and refuses a 128-byte block key with entries "%s"', privateEntries => {
    const atLimit = illustratorShapedPdf({ streams: [{ ...block, key: limitKey }], privateEntries: `${privateEntries} / 7 /AIPDFPrivateData1#00 8` });
    const facts = readIllustratorContainer(atLimit, decodeZstandard);
    const keys = [`AIPDFPrivateData${blockKeyOf(127)}`, ...(privateEntries === '' ? [] : ['NumBlock']), '', 'AIPDFPrivateData1\0'];
    expect([facts.privateKeys, facts.blockLengths, facts.native]).toStrictEqual([keys, [wrapped.length], native]);

    const mixed = illustratorShapedPdf({
      streams: [
        { ...block, key: longKey },
        { ...block, key: 'AIPrivateData2' },
      ],
      privateEntries,
    });
    expect(() => readIllustratorContainer(mixed, decodeZstandard)).toThrow(IllustratorContainerError);
    expect(() => readIllustratorContainer(mixed, decodeZstandard)).toThrow(expect.objectContaining({ containerReason: 'block-spelling' }));

    const pastLimit = illustratorShapedPdf({ streams: [{ ...block, key: longKey }], privateEntries });
    const read = () => readIllustratorContainer(pastLimit, decodeZstandard);
    expect(read).toThrow(IllustratorContainerError);
    expect(read).toThrow(expect.objectContaining({ containerReason: 'block-numbering' }));
  });

  it.each([
    { name: 'two block keys name one stream', otherEntries: `/AIPDFPrivateData2 10 0 R /${longKey} 10 0 R /NumBlock 2` },
    { name: 'a block is not a stream', otherEntries: `/${longKey} 17 /NumBlock 1` },
  ])('refuses a 128-byte block key before checking whether $name', ({ otherEntries }) => {
    const pdf = illustratorShapedPdf({ streams: [{ key: 'AIMetaData', stored: wrapped }], privateEntries: otherEntries });
    const read = () => readIllustratorContainer(pdf, decodeZstandard);
    expect(read).toThrow(IllustratorContainerError);
    expect(read).toThrow(expect.objectContaining({ containerReason: 'block-numbering' }));
  });
});

describe('NumBlock', () => {
  // A Zstandard payload in three blocks, so the decoder would be called for any set of blocks the reader joined.
  const content = Uint8Array.from({ length: 300 }, (_, index) => index % 251);
  const pieces = splitBlocks(zstandardWrapped(rawZstandardFrame(content, 0x60)), [100, 100]);
  const blockStreams = (indices: ReadonlyArray<string>): ShapedPdfInput['streams'] =>
    indices.map(index => ({ key: `AIPDFPrivateData${index}`, stored: pieces[Number(index) - 1] ?? new Uint8Array() }));

  it.each([
    { name: 'three blocks', indices: ['1', '2', '3'], numBlock: '3' },
    { name: 'three blocks written out of order', indices: ['3', '1', '2'], numBlock: '3' },
  ])('reads $name that NumBlock counts', ({ indices, numBlock }) => {
    const pdf = illustratorShapedPdf({ streams: blockStreams(indices), privateEntries: `/NumBlock ${numBlock}` });
    const facts = readIllustratorContainer(pdf, decodeZstandard);
    expect(facts.numBlock).toBe(Number(numBlock));
    // The wrapped frame takes 330 bytes, and its one raw block holds the content as stored, so blocks joined in any other order decode to other bytes.
    expect(facts.blockLengths).toStrictEqual([100, 100, 130]);
    expect(facts.native).toStrictEqual(content);
  });

  it.each([
    { name: 'a missing middle block', indices: ['1', '3'], numBlock: '3' },
    { name: 'a missing last block', indices: ['1', '2'], numBlock: '3' },
    { name: 'a block beyond NumBlock', indices: ['1', '2', '3'], numBlock: '2' },
    { name: 'as many blocks as NumBlock numbered from 2', indices: ['2', '3'], numBlock: '2' },
    { name: 'a block numbered 0', indices: ['0', '1'], numBlock: '2' },
    { name: 'two keys for block 1', indices: ['1', '01'], numBlock: '2' },
    { name: 'a NumBlock of 0', indices: ['1'], numBlock: '0' },
    { name: 'a negative NumBlock', indices: ['1'], numBlock: '-1' },
    // A check that walked from 1 to NumBlock would not finish for this value.
    { name: 'a NumBlock of 2^53 − 1 for one block', indices: ['1'], numBlock: '9007199254740991' },
  ])('refuses $name before decoding', ({ indices, numBlock }) => {
    const pdf = illustratorShapedPdf({ streams: blockStreams(indices), privateEntries: `/NumBlock ${numBlock}` });
    const calls: Array<Uint8Array> = [];
    const zstandard = (frame: Uint8Array): Uint8Array => {
      calls.push(frame);
      return decodeZstandard(frame);
    };
    expect(() => readIllustratorContainer(pdf, zstandard)).toThrow(ParseError);
    expect(() => readIllustratorContainer(pdf, zstandard)).toThrow(/NumBlock/u);
    expect(calls).toHaveLength(0);
  });

  it('refuses a miscounted block before reading a block it cannot read', () => {
    // Reading block 3 would raise UnsupportedFeatureError for its filter, so a ParseError shows the count was checked first.
    const streams = [...blockStreams(['1']), { key: 'AIPDFPrivateData3', stored: pieces[2] ?? new Uint8Array(), filter: 'Unknown' }];
    const pdf = illustratorShapedPdf({ streams, privateEntries: '/NumBlock 3' });
    expect(() => readIllustratorContainer(pdf, decodeZstandard)).toThrow(IllustratorContainerError);
    expect(() => readIllustratorContainer(pdf, decodeZstandard)).toThrow(expect.objectContaining({ containerReason: 'block-numbering' }));
  });

  // The dictionary as read keeps only the last of a repeated key, so blocks 1, 1, 2 and 3 read as three blocks numbered 1 to 3.
  const repeated = blockStreams(['1', '1', '2', '3']);
  const directPrivate = `/LastModified(${SHAPED_DATE})/Private << /AIPDFPrivateData1 10 0 R /AIPDFPrivateData1 11 0 R /AIPDFPrivateData2 12 0 R /AIPDFPrivateData3 13 0 R /NumBlock 3 >>`;
  it.each([
    { name: 'its own object', input: { streams: repeated, privateEntries: '/NumBlock 3' } },
    { name: 'the page-piece dictionary that holds it directly', input: { streams: repeated, applicationEntries: directPrivate } },
    {
      name: 'a page in an object stream that holds it directly',
      input: { streams: repeated, pieceInfo: `<< /Illustrator << ${directPrivate} >> >>`, pageInObjectStream: true },
    },
  ])('refuses a block key repeated in the Private dictionary of $name before decoding', ({ input }) => {
    const pdf = illustratorShapedPdf(input);
    const calls: Array<Uint8Array> = [];
    const zstandard = (frame: Uint8Array): Uint8Array => {
      calls.push(frame);
      return decodeZstandard(frame);
    };
    expect(() => readIllustratorContainer(pdf, zstandard)).toThrow(ParseError);
    expect(() => readIllustratorContainer(pdf, zstandard)).toThrow(/NumBlock/u);
    expect(calls).toHaveLength(0);
  });

  it.each([
    { name: 'the Private dictionary', input: { privateEntries: '/NumBlock 3 /CreatorVersion 1 /CreatorVersion 2' } },
    { name: 'the page-piece dictionary that holds Private directly', input: { applicationEntries: `${countedPrivate}/LastModified(${SHAPED_DATE})` } },
    { name: 'the page that holds Private directly', input: { pieceInfo: `<< /Illustrator << ${countedPrivate} >> >>/Rotate 0/Rotate 0` } },
  ])('reads counted blocks when a key other than a block key is repeated in $name', ({ input }) => {
    const pdf = illustratorShapedPdf({ streams: blockStreams(['1', '2', '3']), ...input });
    expect(readIllustratorContainer(pdf, decodeZstandard).native).toStrictEqual(content);
  });

  // Each malformed name in the page, which the load reads, is a warning: 1,024 leave the document's warnings whole, and 1,025 cut them short at 1,024, after which a repeated block key could have gone unreported.
  it.each([
    { names: 1024, blocks: ['1', '2', '3'], privateEntries: '/NumBlock 3', outcome: 'read' },
    { names: 1025, blocks: ['1', '2', '3'], privateEntries: '/NumBlock 3', outcome: ['IllustratorContainerError', 'warnings-truncated'] },
    { names: 1025, blocks: ['1', '2', '3'], privateEntries: '', outcome: 'read' },
    { names: 1025, blocks: ['1', '2'], privateEntries: '/NumBlock 3', outcome: ['IllustratorContainerError', 'block-numbering'] },
    { names: 1024, blocks: ['1', '2'], privateEntries: '/AIPDFPrivateData3 10 0 R /NumBlock 3', outcome: ['IllustratorContainerError', 'block-reference'] },
    { names: 1025, blocks: ['1', '2'], privateEntries: '/AIPDFPrivateData3 10 0 R /NumBlock 3', outcome: ['IllustratorContainerError', 'block-reference'] },
  ])(
    'refuses counted blocks it cannot rule out repeats in after $names warnings on the page (blocks $blocks, "$privateEntries")',
    ({ names, blocks, privateEntries, outcome }) => {
      const pdf = illustratorShapedPdf({
        streams: blockStreams(blocks),
        privateEntries,
        pieceInfo: `<< /Illustrator 5 0 R >>/Junk[${'/A#zz '.repeat(names)}]`,
      });
      const error = thrown(() => readIllustratorContainer(pdf, decodeZstandard));
      expect(error === undefined ? 'read' : [error.name, error instanceof IllustratorContainerError ? error.containerReason : undefined]).toStrictEqual(
        outcome,
      );
    },
  );

  // Block 3 of a container that NumBlock counts, after 1,025 malformed names on the page: a block that cannot be read keeps its own refusal, and blocks read whole give way to the truncated warnings only once they would be joined, a wrapper the reader does not know included.
  it.each([
    {
      name: 'a block that is not a stream',
      streams: blockStreams(['1', '2']),
      entries: '/AIPDFPrivateData3 20 0 R',
      outcome: ['IllustratorContainerError', 'stream-type'],
    },
    {
      name: 'a block with an unknown filter',
      streams: [...blockStreams(['1', '2']), { key: 'AIPDFPrivateData3', stored: pieces[2] ?? new Uint8Array(), filter: 'Unknown' }],
      entries: '',
      outcome: ['UnsupportedFeatureError', 'stream-filter'],
    },
    {
      name: 'a block with malformed decode parameters',
      streams: [
        ...blockStreams(['1', '2']),
        { key: 'AIPDFPrivateData3', stored: deflateZlib(pieces[2] ?? new Uint8Array()), filter: 'FlateDecode', dictionary: '/DecodeParms<</Columns/bad>>' },
      ],
      entries: '',
      outcome: ['ParseError', 'stream-filter'],
    },
    {
      name: 'blocks past maxNativeBytes plus their allowance',
      streams: [...blockStreams(['1', '2']), { key: 'AIPDFPrivateData3', stored: deflateZlib(new Uint8Array(1024 * 1024 + 1)), filter: 'FlateDecode' }],
      entries: '',
      outcome: ['IllustratorResourceLimitError', 'max-native-bytes'],
    },
    {
      name: 'blocks whose wrapper is not known',
      streams: [{ key: 'AIPDFPrivateData1', stored: new TextEncoder().encode('%unknown') }, ...blockStreams(['2', '3'])],
      entries: '',
      outcome: ['IllustratorContainerError', 'warnings-truncated'],
    },
  ])('keeps the refusal of $name after 1,025 warnings, or gives way to the truncated warnings', ({ streams, entries, outcome }) => {
    const pdf = illustratorShapedPdf({
      streams,
      privateEntries: `${entries} /NumBlock 3`,
      pieceInfo: `<< /Illustrator 5 0 R >>/Junk[${'/A#zz '.repeat(1025)}]`,
      objects: [{ number: 20, body: '17' }],
    });
    const error = thrown(() => readIllustratorContainer(pdf, decodeZstandard, 0));
    const field =
      error instanceof IllustratorContainerError
        ? error.containerReason
        : error instanceof IllustratorResourceLimitError
          ? error.illustratorReason
          : error !== undefined && 'reason' in error
            ? error.reason
            : undefined;
    expect(error === undefined ? 'read' : [error.name, field]).toStrictEqual(outcome);
  });

  // Duplicate-key warnings carry keys up to 256 bytes, so the repeat check refuses a repeated 256-byte block key, and the length check, which refuses any block key over 127 bytes with the same reason, refuses a 257-byte one. The message names the check that refused.
  const refusedAsRepeated = ['IllustratorContainerError', 'block-numbering', expect.stringContaining('are not numbered 1 to NumBlock 3')];
  const refusedAsOverlong = ['IllustratorContainerError', 'block-numbering', expect.stringContaining('block key exceeds 127 bytes')];
  it.each([
    {
      name: 'a repeated 256-byte block key',
      blocks: [blockKeyOf(256), blockKeyOf(256), '2', '3'],
      extra: '',
      outcome: refusedAsRepeated,
    },
    {
      name: 'a repeated 257-byte block key',
      blocks: [blockKeyOf(257), blockKeyOf(257), '2', '3'],
      extra: '',
      outcome: refusedAsOverlong,
    },
    { name: 'a repeated 256-byte other key', blocks: ['1', '2', '3'], extra: `/${'X'.repeat(256)} 1 /${'X'.repeat(256)} 2`, outcome: 'read' },
    { name: 'a repeated 257-byte other key', blocks: ['1', '2', '3'], extra: `/${'X'.repeat(257)} 1 /${'X'.repeat(257)} 2`, outcome: 'read' },
    {
      name: 'a repeated 257-byte other key beside a 257-byte block key',
      blocks: [blockKeyOf(257), '2', '3'],
      extra: `/${'X'.repeat(257)} 1 /${'X'.repeat(257)} 2`,
      outcome: refusedAsOverlong,
    },
  ])('checks counted block keys beside $name', ({ blocks, extra, outcome }) => {
    const pdf = illustratorShapedPdf({ streams: blockStreams(blocks), privateEntries: `/NumBlock 3 ${extra}` });
    const error = thrown(() => readIllustratorContainer(pdf, decodeZstandard));
    expect(
      error === undefined ? 'read' : [error.name, error instanceof IllustratorContainerError ? error.containerReason : undefined, error.message],
    ).toStrictEqual(outcome);
  });

  it('refuses a block key repeated in a Private dictionary held directly by an indirect PieceInfo dictionary', () => {
    const pdf = illustratorShapedPdf({
      streams: [{ key: 'AIPDFPrivateData1', stored: zstandardWrapped(rawZstandardFrame(content, 0x60)) }],
      pieceInfo: '7 0 R',
      update: [
        {
          number: 7,
          body: `<< /Illustrator << /LastModified(${SHAPED_DATE})/Private << /AIPDFPrivateData1 10 0 R /AIPDFPrivateData1 10 0 R /NumBlock 1 >> >> >>`,
        },
      ],
    });
    const calls: Array<Uint8Array> = [];
    const zstandard = (frame: Uint8Array): Uint8Array => {
      calls.push(frame);
      return decodeZstandard(frame);
    };
    expect(() => readIllustratorContainer(pdf, zstandard)).toThrow(ParseError);
    expect(calls).toHaveLength(0);
  });

  // The page's PieceInfo entry names object 7, whose value names object 8, the dictionary, which holds Illustrator and Private directly.
  const chained = (privateEntries: string): Uint8Array =>
    illustratorShapedPdf({
      streams: [{ key: 'AIPDFPrivateData1', stored: zstandardWrapped(rawZstandardFrame(content, 0x60)) }],
      pieceInfo: '7 0 R',
      update: [
        { number: 7, body: '8 0 R' },
        { number: 8, body: `<< /Illustrator << /LastModified(${SHAPED_DATE})/Private << ${privateEntries} >> >> >>` },
      ],
    });
  it('reads a PieceInfo dictionary reached through a reference to a reference', () => {
    expect(readIllustratorContainer(chained('/AIPDFPrivateData1 10 0 R /NumBlock 1'), decodeZstandard).native).toStrictEqual(content);
  });

  it('refuses a block key repeated in a Private dictionary held directly by a PieceInfo dictionary reached through two references', () => {
    const pdf = chained('/AIPDFPrivateData1 10 0 R /AIPDFPrivateData1 10 0 R /NumBlock 1');
    expect(() => readIllustratorContainer(pdf, decodeZstandard)).toThrow(ParseError);
    expect(() => readIllustratorContainer(pdf, decodeZstandard)).toThrow(/NumBlock/u);
  });

  it('reads counted blocks when a block key is repeated in another object', () => {
    const pdf = illustratorShapedPdf({
      streams: blockStreams(['1', '2', '3']),
      privateEntries: '/NumBlock 3',
      pieceInfo: '<< /Illustrator 5 0 R /Other << /AIPDFPrivateData1 1 /AIPDFPrivateData1 2 >> >>',
    });
    expect(readIllustratorContainer(pdf, decodeZstandard).native).toStrictEqual(content);
  });

  // EF BB BF is the UTF-8 byte order mark, so these names are AIPDFPrivateData1 behind three more bytes: a different name, which a decoder that drops the mark reads as block 1.
  it.each([
    {
      name: 'another entry',
      input: {
        streams: [...blockStreams(['1', '2', '3']), { key: '#EF#BB#BFAIPDFPrivateData1', stored: encoder.encode('other') }],
        privateEntries: '/NumBlock 3',
      },
    },
    {
      name: 'a repeated entry',
      input: { streams: blockStreams(['1', '2', '3']), privateEntries: '/#EF#BB#BFAIPDFPrivateData1 1 /#EF#BB#BFAIPDFPrivateData1 2 /NumBlock 3' },
    },
  ])('reads counted blocks beside a name that is a block key behind a byte order mark in $name', ({ input }) => {
    const pdf = illustratorShapedPdf(input);
    const facts = readIllustratorContainer(pdf, decodeZstandard);
    expect(facts.blockLengths).toStrictEqual(pieces.map(piece => piece.length));
    expect(facts.native).toStrictEqual(content);
  });
});

interface Recording {
  readonly calls: Array<Uint8Array>;
  readonly zstandard: (frame: Uint8Array) => Uint8Array;
}

// A decoder that records each frame it is passed, so a test can tell whether a payload reached it.
const recording = (): Recording => {
  const calls: Array<Uint8Array> = [];
  return {
    calls,
    zstandard: frame => {
      calls.push(frame);
      return decodeZstandard(frame);
    },
  };
};

// Neither key spelling nor layout is in a specification; both are as observed in files saved by Illustrator, the AIPDFPrivateData spelling with ContainerVersion 9 and the AIPrivateData spelling with ContainerVersion 11 and 12.
describe('private-data key spellings and layouts', () => {
  const content = Uint8Array.from({ length: 300 }, (_, index) => index % 251);
  // The header names both wrappers in comments, so a reader that searched for either wrapper would find it inside block 1 and decode the wrong bytes.
  const header = privateDataTextHeader(['%%Title: (%AI24_ZStandard_Data)', '%%Creator: (%AI12_CompressedData)']);
  const headerLayout = [header, ...splitBlocks(zlibWrapped(native), [40])];
  const zstandardLayout = splitBlocks(zstandardWrapped(rawZstandardFrame(content, 0x60)), [100, 100]);

  it('reads AIPrivateData blocks whose joined data starts with the Zstandard wrapper', () => {
    const { calls, zstandard } = recording();
    const pdf = illustratorShapedPdf({
      streams: privateDataBlocks('AIPrivateData', zstandardLayout),
      privateEntries: '/ContainerVersion 12 /NumBlock 3 /RoundtripStreamType 2 /RoundtripVersion 24',
    });
    const facts = readIllustratorContainer(pdf, zstandard);
    expect([facts.native, facts.compression, facts.blockLengths, facts.privateDataHeader, calls.length]).toStrictEqual([
      content,
      { kind: 'zstandard', frameHeaderDescriptor: 0x60, windowDescriptor: undefined },
      [100, 100, 130],
      undefined,
      1,
    ]);
    expect([facts.versions(), facts.numBlock]).toStrictEqual([
      { containerVersion: 12, creatorVersion: undefined, roundtripStreamType: 2, roundtripVersion: 24 },
      3,
    ]);
  });

  it.each(['AIPrivateData', 'AIPDFPrivateData'] as const)(
    'reads %s blocks whose first block is a text header and whose second starts with the zlib wrapper',
    spelling => {
      const { calls, zstandard } = recording();
      const pdf = illustratorShapedPdf({ streams: privateDataBlocks(spelling, headerLayout), privateEntries: '/ContainerVersion 11 /NumBlock 3' });
      const facts = readIllustratorContainer(pdf, zstandard);
      // The header is shorter than 65,536 bytes, so skipping a full-size first block would land past the wrapper.
      expect(header.length).toBeLessThan(65_536);
      expect([facts.native, facts.compression, facts.privateDataHeader, facts.blockLengths, calls.length]).toStrictEqual([
        native,
        { kind: 'zlib' },
        header,
        headerLayout.map(block => block.length),
        0,
      ]);
    },
  );

  it('reads a header layout whose wrapper runs on from block 2 into block 3', () => {
    const pdf = illustratorShapedPdf({ streams: privateDataBlocks('AIPrivateData', [header, ...splitBlocks(zlibWrapped(native), [7])]) });
    const facts = readIllustratorContainer(pdf, decodeZstandard);
    expect([facts.native, facts.privateDataHeader]).toStrictEqual([native, header]);
  });

  it('reports a truncated Zstandard frame after a text header at its offset in the joined blocks', () => {
    const pdf = illustratorShapedPdf({ streams: privateDataBlocks('AIPrivateData', [header, zstandardWrapped(Uint8Array.of(0x28, 0xb5, 0x2f, 0xfd))]) });
    expect(() => readIllustratorContainer(pdf, decodeZstandard)).toThrow(ParseError);
    expect(() => readIllustratorContainer(pdf, decodeZstandard)).toThrow(expect.objectContaining({ offset: header.length + 24 }));
  });

  it.each([
    { name: 'a header block alone', blocks: [header] },
    { name: 'a second block that does not start with a wrapper', blocks: [header, encoder.encode('%%Trailer\r'), zlibWrapped(native)] },
    { name: 'a wrapper one byte into the second block', blocks: [header, Uint8Array.of(13, ...zlibWrapped(native))] },
    { name: 'an empty second block before a wrapper that starts the third', blocks: [header, new Uint8Array(), zlibWrapped(native)] },
    { name: 'a first block that is not a comment line', blocks: [Uint8Array.of(0, 0xff), zlibWrapped(native)] },
  ])('refuses $name', ({ blocks }) => {
    const { calls, zstandard } = recording();
    const pdf = illustratorShapedPdf({ streams: privateDataBlocks('AIPrivateData', blocks) });
    expect(() => readIllustratorContainer(pdf, zstandard)).toThrow(UnsupportedFeatureError);
    expect(() => readIllustratorContainer(pdf, zstandard)).toThrow(/compression wrapper/u);
    expect(calls).toHaveLength(0);
  });

  // The two spellings never share a numbering, so blocks 1 and 2 under different spellings, which a reader merging the spellings would count as 1 to 2, are refused.
  it.each([
    { name: 'blocks 1 and 2 under different spellings', keys: ['AIPDFPrivateData1', 'AIPrivateData2'], privateEntries: '' },
    { name: 'blocks 1 and 2 under different spellings with NumBlock 2', keys: ['AIPDFPrivateData1', 'AIPrivateData2'], privateEntries: '/NumBlock 2' },
    { name: 'block 1 under each spelling', keys: ['AIPrivateData1', 'AIPDFPrivateData1'], privateEntries: '/NumBlock 1' },
  ])('refuses $name before decoding', ({ keys, privateEntries }) => {
    const { calls, zstandard } = recording();
    const blocks = splitBlocks(zstandardWrapped(rawZstandardFrame(content, 0x60)), [100]);
    const pdf = illustratorShapedPdf({ streams: keys.map((key, index) => ({ key, stored: blocks[index] ?? new Uint8Array() })), privateEntries });
    expect(() => readIllustratorContainer(pdf, zstandard)).toThrow(ParseError);
    expect(() => readIllustratorContainer(pdf, zstandard)).toThrow(/AIPDFPrivateData and AIPrivateData/u);
    expect(calls).toHaveLength(0);
  });

  // Block 2 names object 10, the stream block 1 names, so the joined data would hold that stream twice. The unknown filter shows the keys are checked before any block is read.
  it.each([
    { name: 'without NumBlock', privateEntries: '/AIPrivateData2 10 0 R' },
    { name: 'with NumBlock', privateEntries: '/AIPrivateData2 10 0 R /NumBlock 2' },
  ])('refuses two block keys that name one stream object, $name, before reading a block', ({ privateEntries }) => {
    const pdf = illustratorShapedPdf({ streams: [{ key: 'AIPrivateData1', stored: zlibWrapped(native), filter: 'Unknown' }], privateEntries });
    expect(() => readIllustratorContainer(pdf, decodeZstandard)).toThrow(IllustratorContainerError);
    expect(() => readIllustratorContainer(pdf, decodeZstandard)).toThrow(expect.objectContaining({ containerReason: 'block-reference' }));
  });

  // The payload after each wrapper is cut short, so the error offset is the end of the joined blocks whichever block the wrapper starts.
  it.each([
    { name: 'a zlib header of one byte', payload: zlibWrapped(native).subarray(0, 21), end: 21 },
    // RFC 8878, 3.1.1.1.2: descriptor 0x40 leaves the Single_Segment_flag clear, so a Window_Descriptor byte must follow it.
    { name: 'a Zstandard frame header without its Window_Descriptor', payload: zstandardWrapped(Uint8Array.of(0x28, 0xb5, 0x2f, 0xfd, 0x40)), end: 25 },
  ])('reports $name at its offset in the joined blocks before decoding', ({ payload, end }) => {
    for (const [blocks, base] of [
      [[payload], 0],
      [[header, payload], header.length],
    ] as const) {
      const { calls, zstandard } = recording();
      const pdf = illustratorShapedPdf({ streams: privateDataBlocks('AIPrivateData', blocks) });
      expect(() => readIllustratorContainer(pdf, zstandard)).toThrow(ParseError);
      expect(() => readIllustratorContainer(pdf, zstandard)).toThrow(expect.objectContaining({ offset: base + end }));
      expect(calls).toHaveLength(0);
    }
  });

  it('refuses mixed spellings before reading a block', () => {
    const pdf = illustratorShapedPdf({
      streams: [
        { key: 'AIPDFPrivateData1', stored: zlibWrapped(native) },
        { key: 'AIPrivateData2', stored: new Uint8Array(), filter: 'Unknown' },
      ],
    });
    expect(() => readIllustratorContainer(pdf, decodeZstandard)).toThrow(IllustratorContainerError);
    expect(() => readIllustratorContainer(pdf, decodeZstandard)).toThrow(expect.objectContaining({ containerReason: 'block-spelling' }));
  });

  it('refuses a repeated AIPrivateData key before decoding', () => {
    const { calls, zstandard } = recording();
    const pdf = illustratorShapedPdf({
      streams: privateDataBlocks('AIPrivateData', [zstandardWrapped(rawZstandardFrame(content, 0x60))]),
      privateEntries: '/AIPrivateData1 10 0 R /NumBlock 1',
    });
    expect(() => readIllustratorContainer(pdf, zstandard)).toThrow(ParseError);
    expect(() => readIllustratorContainer(pdf, zstandard)).toThrow(/NumBlock/u);
    expect(calls).toHaveLength(0);
  });

  it('reads AIPrivateData blocks beside a name that is an AIPrivateData key behind a byte order mark', () => {
    const pdf = illustratorShapedPdf({
      streams: [...privateDataBlocks('AIPrivateData', zstandardLayout), { key: '#EF#BB#BFAIPrivateData1', stored: encoder.encode('other') }],
      privateEntries: '/NumBlock 3',
    });
    const facts = readIllustratorContainer(pdf, decodeZstandard);
    expect([facts.native, facts.privateKeys]).toStrictEqual([
      content,
      ['AIPrivateData1', 'AIPrivateData2', 'AIPrivateData3', '\uFEFFAIPrivateData1', 'NumBlock'],
    ]);
  });
});

describe('maxNativeBytes', () => {
  const content = Uint8Array.from({ length: 300 }, (_, index) => index % 251);
  it.each([
    { name: 'zlib', stored: zlibWrapped(native), expected: native },
    { name: 'Zstandard', stored: zstandardWrapped(rawZstandardFrame(content, 0x60)), expected: content },
  ])('reads $name native data of exactly maxNativeBytes and refuses one byte less', ({ stored, expected }) => {
    const { length } = expected;
    const pdf = illustratorShapedPdf({ streams: [{ key: 'AIPrivateData1', stored }] });
    expect(readIllustratorContainer(pdf, decodeZstandard, length).native).toStrictEqual(expected);
    expect(() => readIllustratorContainer(pdf, decodeZstandard, length - 1)).toThrow(ResourceLimitError);
    expect(() => readIllustratorContainer(pdf, decodeZstandard, length - 1)).toThrow(expect.objectContaining({ illustratorReason: 'max-native-bytes' }));
  });

  // RFC 8878, 3.1.1.1.1 and 3.1.1.1.4: descriptor 0xa0 gives a single-segment frame a four-byte content size, here the count the block holds plus 1000.
  const overstated = (count: number): Uint8Array => {
    const frame = rawZstandardFrame(content.subarray(0, count), 0xa0);
    new DataView(frame.buffer).setUint32(5, count + 1000, true);
    return frame;
  };
  // RFC 8878, 3.1.2: a skippable frame of two bytes.
  const skippable = [0x5f, 0x2a, 0x4d, 0x18, 2, 0, 0, 0, 9, 9];
  const declaring = rawZstandardFrame(content.subarray(0, 200), 0xa0);
  const undeclared = rawZstandardFrame(content.subarray(0, 200), 0x00);
  it.each([
    { name: 'a frame', frame: overstated(200), limit: 1199 },
    { name: 'a frame followed by other bytes', frame: Uint8Array.of(...overstated(200), 1, 2, 3), limit: 1199 },
    { name: 'a frame whose blocks are cut short', frame: overstated(200).subarray(0, 50), limit: 1199 },
    { name: 'a frame after a skippable one', frame: Uint8Array.of(...skippable, ...overstated(200)), limit: 1199 },
    { name: 'two frames, the first within the limit alone', frame: Uint8Array.of(...declaring, ...declaring), limit: 399 },
    { name: 'a frame after one that declares no size', frame: Uint8Array.of(...undeclared, ...declaring), limit: 199 },
  ])('refuses $name declaring one byte more than maxNativeBytes before calling the decoder', ({ frame, limit }) => {
    const { calls, zstandard } = recording();
    const pdf = illustratorShapedPdf({ streams: [{ key: 'AIPrivateData1', stored: zstandardWrapped(frame) }] });
    const read = (maxNativeBytes: number) => () => readIllustratorContainer(pdf, zstandard, maxNativeBytes);
    expect(read(limit)).toThrow(ResourceLimitError);
    expect(read(limit)).toThrow(expect.objectContaining({ illustratorReason: 'max-native-bytes' }));
    expect(calls).toHaveLength(0);
    thrown(read(limit + 1));
    expect(calls).toStrictEqual([frame]);
  });

  it('gives the decoder maxNativeBytes and refuses a longer result from a frame that declares no size', () => {
    const limits: Array<number> = [];
    const pdf = illustratorShapedPdf({ streams: [{ key: 'AIPrivateData1', stored: zstandardWrapped(undeclared) }] });
    const read = (maxNativeBytes: number) => () =>
      readIllustratorContainer(
        pdf,
        (frame, maxOutputBytes) => {
          limits.push(maxOutputBytes);
          return decodeZstandard(frame);
        },
        maxNativeBytes,
      );
    expect(read(200)().native).toStrictEqual(content.subarray(0, 200));
    expect(read(199)).toThrow(expect.objectContaining({ illustratorReason: 'max-native-bytes' }));
    expect(limits).toStrictEqual([200, 199]);
  });

  it.each([-1, 1.5, Number.NaN])('refuses a maxNativeBytes of %s', limit => {
    const pdf = illustratorShapedPdf({ streams: [block] });
    expect(() => readIllustratorContainer(pdf, decodeZstandard, limit)).toThrow(InvalidArgumentError);
  });
});

const pdfOf = (...stored: ReadonlyArray<Uint8Array>): Uint8Array =>
  illustratorShapedPdf({ streams: stored.map((bytes, index) => ({ key: `AIPrivateData${String(index + 1)}`, stored: bytes })) });

// The native data is far longer than its compressed form, so that decompressing it needs more than any call on the document.
describe('limits on decompressing the native data', () => {
  const size = 100_000;
  const content = new Uint8Array(size);
  const undeclared = zstandardWrapped(encodeZstandardFrame(content));
  const zlib = zlibWrapped(content);
  const declared = zstandardWrapped(rawZstandardFrame(content, 0xa0));

  // The joined blocks are held throughout. inflateZlib grows its buffer to 131,072 bytes and copies the data out of it, and a Zstandard decoder gives back the data alone.
  it.each([
    { name: 'zlib data', stored: zlib, peak: zlib.length + 131_072 + size },
    { name: 'a Zstandard frame that declares its size', stored: declared, peak: declared.length + size },
    { name: 'a Zstandard frame that declares no size', stored: undeclared, peak: undeclared.length + size },
  ])('holds the blocks and buffers of $name and then the native data alone', ({ stored, peak }) => {
    const pdf = pdfOf(stored);
    const read = (maxHeldBytes: number) => () => readIllustratorContainer(pdf, decodeZstandard, undefined, { maxHeldBytes });
    const { native: decompressed, work } = read(peak)();
    expect(decompressed).toStrictEqual(content);
    expect(work.room()).toMatchObject({ bytes: peak - size, option: 'maxHeldBytes' });
    expect(read(peak - 1)).toThrow(ResourceLimitError);
    expect(read(peak - 1)).toThrow(expect.objectContaining({ reason: 'max-held-bytes' }));
  });

  it('holds the text header it returns beside the native data', () => {
    const header = privateDataTextHeader();
    const { work } = readIllustratorContainer(pdfOf(header, zlib), undefined, undefined, { maxHeldBytes: 1_000_000 });
    expect(work.room()).toMatchObject({ bytes: 1_000_000 - header.length - size });
  });

  it.each([
    { name: 'zlib data', stored: zlib },
    { name: 'a Zstandard frame that declares its size', stored: declared },
    { name: 'a Zstandard frame that declares no size', stored: undeclared },
  ])('counts each byte of $name once as processed', ({ stored }) => {
    const { work } = readIllustratorContainer(pdfOf(stored), decodeZstandard, undefined, { maxProcessedBytes: 1_000_000 });
    expect(work.room()).toMatchObject({ bytes: 1_000_000 - size, option: 'maxProcessedBytes' });
  });

  it.each([
    { name: 'maxNativeBytes', load: { maxHeldBytes: 1_000_000 }, maxNativeBytes: size, refusal: { illustratorReason: 'max-native-bytes' } },
    { name: 'maxHeldBytes', load: { maxHeldBytes: undeclared.length + size }, maxNativeBytes: 1_000_000, refusal: { reason: 'max-held-bytes' } },
    { name: 'maxProcessedBytes', load: { maxProcessedBytes: size }, maxNativeBytes: 1_000_000, refusal: { reason: 'max-processed-bytes' } },
  ])('gives the decoder what $name leaves room for and names it when the decoder throws or returns more', ({ name, load, maxNativeBytes, refusal }) => {
    const limits: Array<number> = [];
    const read = (extra: number, failure?: Error) => () =>
      readIllustratorContainer(
        pdfOf(undeclared),
        (_, maxOutputBytes) => {
          limits.push(maxOutputBytes);
          if (failure !== undefined) {
            throw failure;
          }
          return new Uint8Array(maxOutputBytes + extra);
        },
        maxNativeBytes,
        load,
      );
    expect(read(0)().native).toStrictEqual(content);
    expect(read(1)).toThrow(ResourceLimitError);
    expect(read(1)).toThrow(expect.objectContaining(refusal));
    const cause = new Error('too long');
    const error = thrown(read(0, cause));
    expect(error).toBeInstanceOf(ParseError);
    expect(error).toMatchObject({ illustratorReason: 'native-zstandard', cause });
    expect(error?.message).toContain(name);
    expect(limits).toStrictEqual([size, size, size, size]);
  });

  it('gives the decoder the room there was before the declared size was held', () => {
    const limits: Array<number> = [];
    readIllustratorContainer(
      pdfOf(declared),
      (frame, maxOutputBytes) => {
        limits.push(maxOutputBytes);
        return decodeZstandard(frame);
      },
      undefined,
      { maxHeldBytes: declared.length + size + 1 },
    );
    expect(limits).toStrictEqual([size + 1]);
  });
});

const withMetadata = (size: number): Uint8Array =>
  illustratorShapedPdf({ streams: [block, { key: 'AIMetaData', stored: deflateZlib(new Uint8Array(size)), filter: 'FlateDecode' }] });

describe('private-data block bytes', () => {
  // The joined blocks may total maxNativeBytes plus 1 MiB (1,048,576 bytes): the wrapper, the framing of incompressible data and the text header of block 1.
  const maxNativeBytes = 4096;
  const limit = 1_052_672;
  type Storage = 'flate' | 'raw';
  const filtered = (parts: ReadonlyArray<Uint8Array>, storages: ReadonlyArray<Storage>): Array<ShapedStream> =>
    parts.map((part, index) =>
      storages[index] === 'flate'
        ? { key: `AIPDFPrivateData${String(index + 1)}`, stored: deflateZlib(part), filter: 'FlateDecode' }
        : { key: `AIPDFPrivateData${String(index + 1)}`, stored: part },
    );
  // Block 1 is a text header of whatever length makes the blocks total `total` bytes, and the wrapped payload follows in two blocks.
  const container = (total: number, storages: ReadonlyArray<Storage>) => {
    const header = new Uint8Array(total - wrapped.length).fill(0x41);
    header[0] = 0x25;
    const parts = [header, ...splitBlocks(wrapped, [40])];
    return { pdf: illustratorShapedPdf({ streams: filtered(parts, storages) }), lengths: parts.map(part => part.length) };
  };

  it.each([
    { name: 'Flate', storages: ['flate', 'flate', 'flate'] as const },
    { name: 'unfiltered', storages: ['raw', 'raw', 'raw'] as const },
    { name: 'mixed', storages: ['flate', 'raw', 'flate'] as const },
  ])('reads $name blocks that total exactly the limit and refuses one byte more', ({ storages }) => {
    const atLimit = container(limit, storages);
    const facts = readIllustratorContainer(atLimit.pdf, decodeZstandard, maxNativeBytes);
    expect([facts.native, facts.blockLengths]).toStrictEqual([native, atLimit.lengths]);
    const past = container(limit + 1, storages).pdf;
    expect(() => readIllustratorContainer(past, decodeZstandard, maxNativeBytes)).toThrow(ResourceLimitError);
    expect(() => readIllustratorContainer(past, decodeZstandard, maxNativeBytes)).toThrow(expect.objectContaining({ illustratorReason: 'max-native-bytes' }));
  });

  it('refuses blocks that are each under the limit and together over it', () => {
    const { pdf, lengths } = container(limit + 1, ['raw', 'raw', 'raw']);
    expect(lengths.every(length => length < limit)).toBe(true);
    expect(() => readIllustratorContainer(pdf, decodeZstandard, maxNativeBytes)).toThrow(expect.objectContaining({ illustratorReason: 'max-native-bytes' }));
  });

  it('charges Identity Crypt block bytes against the allowance for the next block', () => {
    const headerSize = limit - wrapped.length;
    const pdf = (extra: number): Uint8Array =>
      illustratorShapedPdf({
        streams: [
          { ...block, stored: new Uint8Array(headerSize + extra).fill(0x25), filter: 'Crypt', dictionary: '/DecodeParms<</Name/Identity>>' },
          { ...block, key: 'AIPDFPrivateData2' },
        ],
      });
    const atLimit = readIllustratorContainer(pdf(0), decodeZstandard, maxNativeBytes);
    expect([atLimit.native, atLimit.blockLengths]).toStrictEqual([native, [headerSize, wrapped.length]]);
    expect(atLimit.privateDataHeader === undefined ? undefined : comparison(atLimit.privateDataHeader, new Uint8Array(headerSize).fill(0x25))).toStrictEqual([
      headerSize,
      -1,
    ]);
    const pastLimit = pdf(1);
    const read = (): ContainerFacts => readIllustratorContainer(pastLimit, decodeZstandard, maxNativeBytes);
    expect(read).toThrow(ResourceLimitError);
    expect(read).toThrow(expect.objectContaining({ illustratorReason: 'max-native-bytes' }));
  });

  it('stops at the block that crosses the limit without reading the blocks after it', () => {
    // Block 3 is not a zlib stream, so inflating it would raise a ParseError instead.
    const header = new Uint8Array(limit - 10).fill(0x41);
    header[0] = 0x25;
    const streams = [
      ...filtered([header, wrapped], ['flate', 'flate']),
      { key: 'AIPDFPrivateData3', stored: Uint8Array.of(1, 2, 3, 4), filter: 'FlateDecode' },
    ];
    const pdf = illustratorShapedPdf({ streams });
    expect(() => readIllustratorContainer(pdf, decodeZstandard, maxNativeBytes)).toThrow(ResourceLimitError);
    expect(() => readIllustratorContainer(pdf, decodeZstandard, maxNativeBytes)).toThrow(expect.objectContaining({ illustratorReason: 'max-native-bytes' }));
  });

  it('caps RunLengthDecode at the remaining block budget before later runs are read', () => {
    const header = new Uint8Array(limit - wrapped.length).fill(0x41);
    header[0] = 0x25;
    const pdf = (stored: Uint8Array): Uint8Array =>
      illustratorShapedPdf({
        streams: [
          { ...block, stored: deflateZlib(header), filter: 'FlateDecode' },
          { key: 'AIPDFPrivateData2', stored, filter: 'RunLengthDecode' },
        ],
      });
    // ISO 32000-1:2008, 7.4.5: a literal run holds one more byte than its length code, 128 marks EOD, and 129 starts a repeat that needs another byte.
    const atLimit = readIllustratorContainer(pdf(Uint8Array.of(wrapped.length - 1, ...wrapped, 128)), decodeZstandard, maxNativeBytes);
    expect([atLimit.native, atLimit.blockLengths]).toStrictEqual([native, [header.length, wrapped.length]]);
    const past = pdf(Uint8Array.of(wrapped.length, ...wrapped, 0x41, 129));
    const read = (): ContainerFacts => readIllustratorContainer(past, decodeZstandard, maxNativeBytes);
    expect(read).toThrow(ResourceLimitError);
    expect(read).toThrow(expect.objectContaining({ illustratorReason: 'max-native-bytes' }));
  });

  it.each([1, 10, 100])('charges intermediate output from %i blocks whose last filter produces no bytes', count => {
    // ISO 32000-1:2008, 7.4.5: the first byte of 128 ends RunLengthDecode, regardless of the bytes after it.
    const inner = new Uint8Array(8192);
    inner[0] = 128;
    const intermediate = deflateZlib(inner);
    const stored = deflateZlib(intermediate);
    const charged = count * (intermediate.length + inner.length);
    const emptyBlocks = Array.from({ length: count }, (_, index) => ({
      key: `AIPDFPrivateData${String(index + 3)}`,
      stored,
      dictionary: '/Filter[/FlateDecode/FlateDecode/RunLengthDecode]',
    }));
    const pdf = (header: Uint8Array): Uint8Array =>
      illustratorShapedPdf({ streams: [{ ...block, stored: header }, { ...block, key: 'AIPDFPrivateData2' }, ...emptyBlocks] });
    const header = new Uint8Array(limit - wrapped.length - charged).fill(0x25);
    const atLimit = readIllustratorContainer(pdf(header), decodeZstandard, maxNativeBytes);
    expect([atLimit.native, atLimit.privateDataHeader, atLimit.blockLengths]).toStrictEqual([
      native,
      header,
      [header.length, wrapped.length, ...emptyBlocks.map(() => 0)],
    ]);
    const pastLimit = pdf(new Uint8Array(header.length + 1).fill(0x25));
    const read = (): ContainerFacts => readIllustratorContainer(pastLimit, decodeZstandard, maxNativeBytes);
    expect(read).toThrow(ResourceLimitError);
    expect(read).toThrow(expect.objectContaining({ illustratorReason: 'max-native-bytes' }));
  });

  it('distinguishes the private-data byte limit from the PDF operation byte limit', () => {
    const data = new Uint8Array(16_384).fill(7);
    const intermediate = deflateZlib(data);
    const stored = deflateZlib(intermediate);
    const pdf = illustratorShapedPdf({ streams: [{ ...block, stored, dictionary: '/Filter[/FlateDecode/FlateDecode]' }] });
    const reference = pdfReference(10, 0);
    const charged = intermediate.length + data.length;
    const load = (maxProcessedBytes: number) => {
      const document = loadDocument(pdf, { maxProcessedBytes });
      expect(document.encodedStream(reference).data).toStrictEqual(stored);
      return document;
    };
    // The decode charges the two items of Filter 128 each beside the bytes.
    const atLimit = load(stored.length + 256 + charged);
    const pastOperationLimit = load(stored.length + 256 + charged - 1);
    const read = (document: typeof atLimit, remaining: number) => readPrivateStream(document, reference, block.key, remaining);
    const operation = () => read(pastOperationLimit, charged);
    expect(operation).toThrow(ResourceLimitError);
    expect(operation).toThrow(expect.objectContaining({ reason: 'max-processed-bytes' }));
    const privateData = () => read(atLimit, charged - 1);
    expect(privateData).toThrow(ResourceLimitError);
    expect(privateData).toThrow(expect.objectContaining({ illustratorReason: 'max-native-bytes' }));
    expect(read(atLimit, charged)).toStrictEqual({ data, charged });
  });

  it('checks a split block passed through Identity Crypt before joining it for the next filter', () => {
    const stored = encoder.encode('1234>');
    const file = illustratorShapedPdf({ streams: [{ ...block, stored, dictionary: '/Filter[/Crypt/ASCIIHexDecode]' }] });
    const start = new TextDecoder().decode(file).indexOf('1234>');
    const document = loadDocument([file.subarray(0, start + 2), file.subarray(start + 2, start + 3), file.subarray(start + 3)]);
    const reference = pdfReference(10, 0);
    expect(readPrivateStream(document, reference, block.key, stored.length)).toStrictEqual({ data: Uint8Array.of(0x12, 0x34), charged: 2 });
    const over = () => readPrivateStream(document, reference, block.key, stored.length - 1);
    expect(over).toThrow(ResourceLimitError);
    expect(over).toThrow(expect.objectContaining({ illustratorReason: 'max-native-bytes' }));
  });

  it('refuses a Flate block that inflates past the limit on its own', () => {
    const pdf = illustratorShapedPdf({ streams: filtered([new Uint8Array(limit + 1).fill(0x41)], ['flate']) });
    expect(() => readIllustratorContainer(pdf, decodeZstandard, maxNativeBytes)).toThrow(expect.objectContaining({ illustratorReason: 'max-native-bytes' }));
  });

  it('reads Flate metadata of exactly the limit', () => {
    const read = readIllustratorContainer(withMetadata(limit), decodeZstandard, maxNativeBytes).metaData();
    expect(read === undefined ? undefined : comparison(read, new Uint8Array(limit))).toStrictEqual([limit, -1]);
  });

  it('refuses Flate metadata one byte past the limit', () => {
    const pdf = withMetadata(limit + 1);
    expect(() => readIllustratorContainer(pdf, decodeZstandard, maxNativeBytes).metaData()).toThrow(ResourceLimitError);
    expect(() => readIllustratorContainer(pdf, decodeZstandard, maxNativeBytes).metaData()).toThrow(
      expect.objectContaining({ illustratorReason: 'max-native-bytes' }),
    );
  });
});

const date = pdfDate({ year: 2026, month: 9, day: 28, hour: 12, minute: 34, second: 56, offset: 'Z' });

// Deterministic bytes from a seed, so a payload of a hundred kilobytes costs one draw.
const seededBytes = (length: number, seed: number): Uint8Array => {
  let state = seed;
  return Uint8Array.from({ length }, () => {
    state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0;
    return state >>> 24;
  });
};

const payload = fc.oneof(
  fc.uint8Array({ maxLength: 300 }),
  fc.tuple(fc.integer({ min: 65_000, max: 200_000 }), fc.nat()).map(([length, seed]) => seededBytes(length, seed)),
);

describe('properties', () => {
  it('reads back the native bytes, metadata prefix and 65,536-byte blocks the container writer stored', async () => {
    await fc.assert(
      fc.property(
        payload,
        fc.double({ min: 0, max: 1, noNaN: true }),
        fc.constantFrom('zstandard' as const, 'zstandard-raw-blocks' as const),
        (bytes, fraction, compression) => {
          const metaDataLength = Math.floor(fraction * bytes.length);
          const document = createDocument();
          const page = document.addPage({ mediaBox: rect(pt(0), pt(0), pt(10), pt(10)) });
          attachPrivateData(document, [page], { native: { bytes, metaDataLength }, lastModified: date, options: { compression } });
          const facts = readIllustratorContainer(document.save().toBytes(), decodeZstandard);
          const frame = compression === 'zstandard' ? encodeZstandardFrame(bytes) : encodeRawFrame(bytes);
          const total = 20 + frame.length;
          const lengths = Array.from({ length: Math.ceil(total / 65_536) }, (_, index) => Math.min(65_536, total - index * 65_536));
          expect(comparison(facts.native, bytes)).toStrictEqual([bytes.byteLength, -1]);
          const metaData = facts.metaData();
          expect(metaData === undefined ? undefined : comparison(metaData, bytes.subarray(0, metaDataLength))).toStrictEqual([metaDataLength, -1]);
          expect(facts.blockLengths).toStrictEqual(lengths);
        },
      ),
    );
  });
});

// The facts with what their functions read in place of the functions.
const called = (facts: ContainerFacts) => ({
  ...facts,
  pageTrimSize: facts.pageTrimSize(0),
  pageSpotColorants: facts.pageSpotColorants([0]),
  metaData: facts.metaData(),
  versions: facts.versions(),
});

it('borrows segmented private-data blocks through the allowance check and reads the same native payload', () => {
  const stored = zlibWrapped(encoder.encode('private payload for segmented input'));
  const pdf = illustratorShapedPdf({ streams: [{ key: 'AIPDFPrivateData1', stored }] });
  const decode = new TextDecoder('latin1');
  const first = decode.decode(pdf).indexOf(decode.decode(stored));
  const cuts = [pdf.subarray(0, first + 2), pdf.subarray(first + 2, first + 9), pdf.subarray(first + 9)];
  const loaded = loadDocument(cuts);
  const reference = pdfReference(10, 0);
  const encoded = loaded.encodedStream(reference);
  expect(readPrivateStream(loaded, reference, 'AIPDFPrivateData1', stored.length)).toStrictEqual({ data: encoded.data, charged: stored.length });
  const tooLarge = () => readPrivateStream(loaded, reference, 'AIPDFPrivateData1', stored.length - 1);
  expect(tooLarge).toThrow(ResourceLimitError);
  expect(tooLarge).toThrow(expect.objectContaining({ illustratorReason: 'max-native-bytes' }));
  const loadedParts = readIllustratorContainer(cuts, decodeZstandard);
  const singleParts = readIllustratorContainer(pdf, decodeZstandard);
  expect(called(loadedParts)).toStrictEqual(called(singleParts));
  const artwork = writeIllustratorPdfExample();
  const parts = Array.from({ length: Math.ceil(artwork.length / 17) }, (_, index) => artwork.subarray(index * 17, (index + 1) * 17));
  expect(readIllustratorPdf(parts, { zstandard: decodeZstandard })).toStrictEqual(readIllustratorPdf(artwork, { zstandard: decodeZstandard }));
});
