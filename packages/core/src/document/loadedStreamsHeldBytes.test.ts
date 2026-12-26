import type { LoadedDocument, LoadOptions } from './loadDocument.ts';
import type { DecodedStream, DecodeStreamOptions } from './loadedStreams.ts';

import { describe, expect, it } from 'vitest';

import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { deflateZlib } from '../flate/deflate.ts';
import { pdfReference } from '../object/pdfObject.ts';
import { HeldBytes } from '../operation/heldBytes.ts';
import { buildPdf, latin1Bytes, latin1Text, streamBody } from '../testing/pdfBuilder.ts';

import { createBudget } from './budget.ts';
import { internalsOf, withDocumentOperation } from './documentInternals.ts';
import { loadDocument } from './loadDocument.ts';
import { readDecodedStream } from './loadedStreams.ts';

const reference = pdfReference(4, 0);
// A bound no decode here comes near, so that the ledger refuses nothing and the decode takes through it.
const LARGE = { maxBytes: 2 ** 40, reason: 'max-held-bytes', call: 'decodeStream' } as const;
// With no parsed object kept between reads, the document's caches count nothing, so that no reservation is made room for by dropping what they keep.
const UNCACHED = { parsedObjectCacheBytes: 0 } as const satisfies LoadOptions;

const hex = (bytes: Uint8Array): string => `${[...bytes].map(byte => byte.toString(16).padStart(2, '0')).join('')}>`;

// 3,000 decoded bytes, not a power of two, so that a count of the inflate buffer's capacity and one of the data's length differ, and compressing to far fewer bytes, so that the peak falls in the inflate with the ASCIIHexDecode output still held.
const decoded = latin1Bytes('abcdefghijklmnopqrstuvwxy'.repeat(120));
const compressed = deflateZlib(decoded);

// A page whose object 4 is a stream with `dictionary` and `data`, beside `others`.
const pdf = (dictionary: string, data: string, others: ReadonlyArray<{ readonly number: number; readonly body: string }> = []): Uint8Array =>
  buildPdf([
    {
      xref: 'classic',
      trailer: '/Root 1 0 R',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
        { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
        { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 10 10]/Resources<<>>>>' },
        { number: 4, body: streamBody(dictionary, data) },
        ...others,
      ],
    },
  ]).bytes;

// ASCIIHexDecode and then FlateDecode (ISO 32000-1:2008, 7.4.2 and 7.4.4).
const hexThenFlate = pdf('/Filter[/ASCIIHexDecode/FlateDecode]', hex(compressed));
// ASCIIHexDecode twice and then FlateDecode, whose first ASCIIHexDecode output, the 105 bytes of hexThenFlate's data, would raise the peak if it were still held in the inflate.
const twiceHexThenFlate = pdf('/Filter[/ASCIIHexDecode/ASCIIHexDecode/FlateDecode]', hex(latin1Bytes(hex(compressed))));
// FlateDecode alone over the same data.
const flateAlone = pdf('/Filter/FlateDecode', latin1Text(compressed));

// FlateDecode with a PNG predictor of 87 columns (ISO 32000-1:2008, 7.4.4.4), each of 23 rows tagged None, whose output is the 2,001 bytes of ASCIIHexDecode data of 1,000 bytes, which ASCIIHexDecode then decodes.
const payload = latin1Bytes('0123456789'.repeat(100));
const payloadHex = latin1Bytes(hex(payload));
const tagged = Uint8Array.from({ length: 23 * 88 }, (_, at) => (at % 88 === 0 ? 0 : (payloadHex[Math.floor(at / 88) * 87 + (at % 88) - 1] ?? 0)));
const predictedThenHex = pdf('/Filter[/FlateDecode/ASCIIHexDecode]/DecodeParms[<</Predictor 10/Columns 87>>null]', latin1Text(deflateZlib(tagged)));

// Object 4 names its one filter, ASCIIHexDecode, through object 5, which onIndirectRead is told of before any filter runs; object 6 is the FlateDecode stream of flateAlone.
const nested = pdf('/Filter 5 0 R', '41>', [
  { number: 5, body: '/ASCIIHexDecode' },
  { number: 6, body: streamBody('/Filter/FlateDecode', latin1Text(compressed)) },
]);

// Options for decoding object 4 of nested under `maxHeldBytes`, whose onIndirectRead reads object 6 of `document` with no bound of its own.
const nestedOptions = (document: LoadedDocument, maxHeldBytes: number): DecodeStreamOptions => ({
  maxHeldBytes,
  onIndirectRead: () => {
    expect(document.decodeStream(pdfReference(6, 0)).data).toStrictEqual(decoded);
  },
});

interface Decoded {
  readonly result: DecodedStream;
  readonly processed: number;
}

// What decoding object 4 of `bytes`, freshly loaded under `load`, returns and charges, under `options` and with `held` as the call's ledger when one is given.
const decode = (bytes: Uint8Array, options: DecodeStreamOptions = {}, held?: HeldBytes, load: LoadOptions = UNCACHED): Decoded => {
  const document = loadDocument(bytes, load);
  const budget = createBudget([document]);
  const result = budget.run(() => (held === undefined ? document.decodeStream(reference, options) : decodeHeld(document, options, held)));
  return { result, processed: budget.processedBytes.spent };
};

const decodeHeld = (document: LoadedDocument, options: DecodeStreamOptions, held: HeldBytes): DecodedStream => {
  const parts = internalsOf(document);
  if (parts === undefined) {
    throw new Error('expected a loaded document');
  }
  return withDocumentOperation(document, () => readDecodedStream(parts.objects, reference, parts.maxDecodedBytes, options, undefined, parts, held));
};

// Object 4 of nested, freshly loaded, decoded under `maxHeldBytes`, or with `held` as the call's ledger when one is given.
const decodeNested = (maxHeldBytes: number, held?: HeldBytes): DecodedStream => {
  const document = loadDocument(nested, UNCACHED);
  const options = nestedOptions(document, maxHeldBytes);
  return held === undefined ? document.decodeStream(reference, options) : decodeHeld(document, options, held);
};

// The ledger's peak and each holder's peak and what it still takes after the decode, under a ledger with a bound no reservation reaches, after checking that the decode returns and charges what one without a ledger does and gives everything back.
const holders = (bytes: Uint8Array): { readonly peak: number; readonly holders: Record<string, readonly [number, number]> } => {
  const held = new HeldBytes(LARGE);
  expect(decode(bytes, {}, held)).toStrictEqual(decode(bytes));
  expect(held.usedBytes).toBe(0);
  return {
    peak: held.peakBytes,
    holders: Object.fromEntries(held.accounts.map(({ holder, peakBytes, rawBytes }) => [holder, [peakBytes, rawBytes] as const])),
  };
};

// The reason and holder of what `run` throws, the holder being what its detail names before "would hold"; undefined when it returns.
const refusalOf = (run: () => void): readonly [string, string | undefined] | undefined => {
  try {
    run();
  } catch (error: unknown) {
    if (!(error instanceof ResourceLimitError)) {
      throw error;
    }
    return [error.reason, /^(.+?) would hold more than /u.exec(error.message)?.[1]];
  }
  return undefined;
};

// The cross-reference index of five object numbers at 16 bytes each, the one document holder that counts anything here.
const INDEX = 80;
// What the document's holders take at their peak and still take after the decode.
const DOCUMENT = {
  'The parsed-object caches': [0, 0],
  'The endstream index': [0, 0],
  'The table of shared resources': [0, 0],
  'The cross-reference index': [INDEX, 0],
  'The document warnings': [0, 0],
  'The edited objects': [0, 0],
} as const;

describe('decodeStream maxHeldBytes', () => {
  it('compresses the fixture to far fewer bytes than it decodes to', () => {
    expect(compressed.length).toBe(52);
  });

  it('counts the ASCIIHexDecode output beside the inflate buffer and the decoded data', () => {
    // The 52 bytes ASCIIHexDecode wrote, the inflate buffer of 4,096 bytes and the exact copy of the 3,000 bytes it holds.
    expect(holders(hexThenFlate)).toStrictEqual({
      peak: 52 + 4096 + 3000 + INDEX,
      holders: {
        ...DOCUMENT,
        'The stream decode': [52 + 4096 + 3000, 0],
      },
    });
  });

  it("gives back a filter's output once the filter after it has written its own", () => {
    // The second ASCIIHexDecode output of 52 bytes beside the inflate buffer of 4,096 bytes and the exact copy of the 3,000 bytes it holds, without the 105 bytes of the first.
    expect(holders(twiceHexThenFlate)).toStrictEqual({
      peak: 52 + 4096 + 3000 + INDEX,
      holders: {
        ...DOCUMENT,
        'The stream decode': [52 + 4096 + 3000, 0],
      },
    });
  });

  it('counts one filter without the output of a filter before it', () => {
    expect(holders(flateAlone)).toStrictEqual({
      peak: 4096 + 3000 + INDEX,
      holders: {
        ...DOCUMENT,
        'The stream decode': [4096 + 3000, 0],
      },
    });
  });

  it('gives back the inflated data once its predictor has written its output', () => {
    // The inflate buffer of 2,048 bytes and the exact copy of the 2,024 tagged bytes it holds; the predictor's output and the ASCIIHexDecode stage after it, 2,001 + 1,024 + 1,000 bytes, stay below that once the 2,024 bytes are given back.
    expect(holders(predictedThenHex)).toStrictEqual({
      peak: 2048 + 2024 + INDEX,
      holders: {
        ...DOCUMENT,
        'The stream decode': [2048 + 2024, 0],
      },
    });
  });

  it('decodes at its peak and refuses one byte under it before the reservation it was for', () => {
    const peak = 52 + 4096 + 3000 + INDEX;
    expect(decode(hexThenFlate, { maxHeldBytes: peak })).toStrictEqual(decode(hexThenFlate));
    expect(refusalOf(() => decode(hexThenFlate, { maxHeldBytes: peak - 1 }))).toStrictEqual(['max-held-bytes', 'The stream decode']);
    // The refused reservation, the 3,000-byte copy, was never counted: the decode's peak is the inflate buffer's last growth, beside the ASCIIHexDecode output, and the decode gave everything back.
    const held = new HeldBytes({ maxBytes: peak - 1, reason: 'max-held-bytes', call: 'decodeStream' });
    expect(refusalOf(() => decode(hexThenFlate, {}, held))).toStrictEqual(['max-held-bytes', 'The stream decode']);
    expect(Object.fromEntries(held.accounts.map(({ holder, peakBytes, rawBytes }) => [holder, [peakBytes, rawBytes]]))).toStrictEqual({
      ...DOCUMENT,
      'The stream decode': [52 + 2048 + 4096, 0],
    });
    expect(held.usedBytes).toBe(0);
  });

  it('runs under the smaller of its own bound and the document cap', () => {
    const peak = 4096 + 3000 + INDEX;
    expect(decode(flateAlone, { maxHeldBytes: Number.MAX_SAFE_INTEGER }, undefined, { ...UNCACHED, maxHeldBytes: peak })).toStrictEqual(decode(flateAlone));
    expect(refusalOf(() => decode(flateAlone, { maxHeldBytes: Number.MAX_SAFE_INTEGER }, undefined, { ...UNCACHED, maxHeldBytes: peak - 1 }))).toStrictEqual([
      'max-held-bytes',
      'The stream decode',
    ]);
    expect(refusalOf(() => decode(flateAlone, {}, undefined, { ...UNCACHED, maxHeldBytes: peak - 1 }))).toStrictEqual(['max-held-bytes', 'The stream decode']);
  });

  it('counts in its bound what a read made from onIndirectRead holds', () => {
    // The cross-reference index of seven object numbers, and the inflate buffer and copy of the nested read, which outweigh the 256-byte buffer and 1-byte copy of the read's own ASCIIHexDecode.
    const peak = 112 + 4096 + 3000;
    const held = new HeldBytes(LARGE);
    expect(decodeNested(0, held).data).toStrictEqual(latin1Bytes('A'));
    expect([held.peakBytes, held.usedBytes]).toStrictEqual([peak, 0]);
    expect(decodeNested(peak).data).toStrictEqual(latin1Bytes('A'));
    expect(refusalOf(() => decodeNested(peak - 1))).toStrictEqual(['max-held-bytes', 'The stream decode']);
  });

  it('counts the copy of data no filter decodes', () => {
    const plain = pdf('', latin1Text(decoded));
    expect(holders(plain).holders['The stream decode']).toStrictEqual([3000, 0]);
    expect(refusalOf(() => decode(plain, { maxHeldBytes: 3000 + INDEX - 1 }))).toStrictEqual(['max-held-bytes', 'The stream decode']);
  });

  it('returns and charges the same at the largest safe integer as with no bound', () => {
    for (const bytes of [hexThenFlate, flateAlone, predictedThenHex]) {
      const unbounded = decode(bytes);
      expect(decode(bytes, { maxHeldBytes: Number.MAX_SAFE_INTEGER })).toStrictEqual(unbounded);
      expect(decode(bytes, {}, undefined, { maxHeldBytes: Number.MAX_SAFE_INTEGER })).toStrictEqual(decode(bytes, {}, undefined, {}));
    }
    expect(decode(hexThenFlate).result.data).toStrictEqual(decoded);
    expect(decode(predictedThenHex).result.data).toStrictEqual(payload);
  });

  it.each([-1, 1.5, Number.POSITIVE_INFINITY, null, '1'])('refuses %s as maxHeldBytes with reason stream-options', value => {
    const document = loadDocument(flateAlone);
    const options = Object.defineProperty({ maxHeldBytes: 0 } satisfies DecodeStreamOptions, 'maxHeldBytes', { value });
    const read = () => document.decodeStream(reference, options);
    expect(read).toThrow(InvalidArgumentError);
    expect(read).toThrow(expect.objectContaining({ reason: 'stream-options' }));
  });
});
