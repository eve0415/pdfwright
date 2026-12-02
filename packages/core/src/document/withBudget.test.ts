import type { SavedPdf, StreamedSavedPdf } from '../write/savedPdf.ts';
import type { LoadedDocument } from './loadDocument.ts';

import { describe, expect, it } from 'vitest';

import fograBytes from '../../../../tests/fixtures/icc/fogra28l.icc?icc-bytes';
import srgbBytes from '../../../../tests/fixtures/icc/sRGB.icm?icc-bytes';
import { convertToCmyk } from '../colorConvert/convertToCmyk.ts';
import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { deflateZlib } from '../flate/deflate.ts';
import { pt } from '../length/length.ts';
import { pdfReference } from '../object/pdfObject.ts';
import { buildPdf, latin1Bytes, latin1Text, streamBody } from '../testing/pdfBuilder.ts';

import { loadDocument } from './loadDocument.ts';
import { currentMeter } from './operation.ts';
import { createDocument } from './pdfDocument.ts';
import { rect } from './rect.ts';
import { withBudget } from './withBudget.ts';

const outcomeOf = (run: () => void): string => {
  try {
    run();
    return 'done';
  } catch (error: unknown) {
    return error instanceof ResourceLimitError ? error.reason : String(error);
  }
};

// Path operators of distinct lengths, so that the two streams cost different amounts to decode.
const text = latin1Bytes(Array.from({ length: 2000 }, (_, index) => `${String(index)} 0 m ${String(index)} 1 l S\n`).join(''));
const deflated = deflateZlib(text);
// A Flate stream whose Adler-32 checksum is wrong, and one whose checksum is cut short.
const mismatched = Uint8Array.from(deflated, (byte, index) => (index === deflated.length - 1 ? byte ^ 0xff : byte));
const truncated = deflateZlib(text.subarray(0, 30_000)).subarray(0, -2);

const bytes = buildPdf([
  {
    xref: 'classic',
    objects: [
      { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
      { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
      { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]/Resources<<>>>>' },
      { number: 4, body: streamBody('/Filter/FlateDecode', latin1Text(mismatched)) },
      { number: 5, body: streamBody('/Filter/FlateDecode', latin1Text(truncated)) },
    ],
    trailer: '/Root 1 0 R',
  },
]).bytes;

const checksum = pdfReference(4, 0);
const trailer = pdfReference(5, 0);
// The three reads of one job: the first stream, the second, and the first again, which the parsed-object cache would serve without parsing.
const job = [checksum, trailer, checksum];

// With no parsed-object cache every read parses and decodes again, except that the object parsed last stays cached: each test reads a document only after another object, or loads a fresh one.
const load = (maxProcessedBytes?: number): LoadedDocument =>
  loadDocument(bytes, maxProcessedBytes === undefined ? { parsedObjectCacheBytes: 0 } : { parsedObjectCacheBytes: 0, maxProcessedBytes });

// The bytes each read of the job charges, measured inside a scope that none of them reaches.
const costs = (() => {
  const document = load();
  return job.map(reference =>
    withBudget([document], {}, () => {
      document.decodeStream(reference);
      return currentMeter().used;
    }),
  );
})();
const [checksumCost = 0, trailerCost = 0] = costs;
const total = costs.reduce((sum, cost) => sum + cost, 0);

const reads = (document: LoadedDocument): Array<string> => job.map(reference => outcomeOf(() => document.decodeStream(reference)));

// Reads the first stream inside a scope on one document, then the second from a content callback of a call on another document.
const inCallback = (maxProcessedBytes: number): string => {
  const listed = load();
  const other = load();
  return withBudget([listed], { maxProcessedBytes }, () => {
    listed.decodeStream(checksum);
    let outcome = '';
    other.page(0).appendContent(() => {
      outcome = outcomeOf(() => listed.decodeStream(trailer));
    });
    return outcome;
  });
};

describe('withBudget', () => {
  it('measures two streams of different costs', () => {
    expect([costs[0] === costs[2], checksumCost === trailerCost, Math.max(...costs) < total]).toStrictEqual([true, false, true]);
  });

  it('refuses the third of three reads that each fit alone but not together, which run outside a scope succeed', () => {
    const scoped = (maxProcessedBytes: number): Array<string> => {
      const document = load();
      return withBudget([document], { maxProcessedBytes }, () => reads(document));
    };
    expect([scoped(total), scoped(total - 1)]).toStrictEqual([
      ['done', 'done', 'done'],
      ['done', 'done', 'max-processed-bytes'],
    ]);
    // Each read fits the document's own budget, and outside a scope each starts with all of it.
    expect(reads(load(Math.max(...costs)))).toStrictEqual(['done', 'done', 'done']);
  });

  it('still returns the Flate checksum and truncated-trailer warnings of each read', () => {
    const document = load();
    const outside = [document.decodeStream(checksum), document.decodeStream(trailer)];
    const inside = withBudget([document], { maxProcessedBytes: total }, () => [document.decodeStream(checksum), document.decodeStream(trailer)]);
    expect(inside.map(decoded => decoded.warnings.map(warning => warning.code))).toStrictEqual([['flate-checksum-mismatch'], ['flate-truncated-trailer']]);
    expect(inside).toStrictEqual(outside);
  });

  it('caps a larger limit, or none, at the document limit', () => {
    for (const options of [{ maxProcessedBytes: 10 * total }, {}]) {
      const document = load(checksumCost + trailerCost);
      expect(withBudget([document], options, () => reads(document))).toStrictEqual(['done', 'done', 'max-processed-bytes']);
    }
    const short = load(checksumCost + trailerCost - 1);
    expect(withBudget([short], {}, () => reads(short))).toStrictEqual(['done', 'max-processed-bytes', 'max-processed-bytes']);
  });

  it('charges a scope inside another to both, including the read that ran the inner one out', () => {
    const document = load();
    const outcomes = withBudget([document], { maxProcessedBytes: total }, () => {
      const inner = withBudget([document], { maxProcessedBytes: checksumCost }, () => [
        outcomeOf(() => document.decodeStream(checksum)),
        outcomeOf(() => document.decodeStream(trailer)),
      ]);
      // The outer has spent the inner's whole limit and one byte more, so the job's last read no longer fits.
      return [inner, outcomeOf(() => document.decodeStream(trailer)), outcomeOf(() => document.decodeStream(checksum))];
    });
    expect(outcomes).toStrictEqual([['done', 'max-processed-bytes'], 'done', 'max-processed-bytes']);
  });

  it('shares one budget between the documents it lists, and leaves an unlisted one its own', () => {
    const first = load();
    const second = load();
    expect(
      withBudget([first, second], { maxProcessedBytes: checksumCost + trailerCost - 1 }, () => [
        outcomeOf(() => first.decodeStream(checksum)),
        outcomeOf(() => second.decodeStream(trailer)),
      ]),
    ).toStrictEqual(['done', 'max-processed-bytes']);
    expect(
      withBudget([first], { maxProcessedBytes: checksumCost }, () => [
        outcomeOf(() => first.decodeStream(checksum)),
        outcomeOf(() => second.decodeStream(trailer)),
      ]),
    ).toStrictEqual(['done', 'done']);
  });

  it('charges a read of a listed document made from a callback of a call on another document', () => {
    expect([inCallback(checksumCost + trailerCost), inCallback(checksumCost + trailerCost - 1)]).toStrictEqual(['done', 'max-processed-bytes']);
  });

  it('refuses an empty list, a value loadDocument did not return, and limits that are not non-negative integers', () => {
    const document = load();
    expect(() => withBudget([], {}, () => 0)).toThrow(expect.objectContaining({ name: 'InvalidArgumentError', reason: 'budget-documents' }));
    // @ts-expect-error -- a created document is not a loaded one
    expect(() => withBudget([createDocument()], {}, () => 0)).toThrow(expect.objectContaining({ name: 'InvalidArgumentError', reason: 'budget-documents' }));
    for (const maxProcessedBytes of [-1, 1.5, Number.NaN]) {
      expect(() => withBudget([document], { maxProcessedBytes }, () => 0)).toThrow(
        expect.objectContaining({ name: 'InvalidArgumentError', reason: 'budget-options' }),
      );
    }
    expect(() => withBudget([document], { maxImageBytes: -1 }, () => 0)).toThrow(
      expect.objectContaining({ name: 'InvalidArgumentError', reason: 'budget-options' }),
    );
    // @ts-expect-error -- options must be an object
    expect(() => withBudget([document], null, () => 0)).toThrow(expect.objectContaining({ name: 'InvalidArgumentError', reason: 'budget-options' }));
    expect(withBudget([document], { maxProcessedBytes: 0 }, () => outcomeOf(() => document.decodeStream(checksum)))).toBe('max-processed-bytes');
  });

  it('refuses a callback that returns a promise, after charging the work it did before', async () => {
    let decoded = 0;
    // Reads the stream, then returns a promise that rejects, which the scope must keep from going unhandled.
    const reading = (document: LoadedDocument) => (): Promise<void> => {
      document.decodeStream(checksum);
      decoded++;
      return Promise.reject(new Error('dropped'));
    };
    const first = load();
    // @ts-expect-error -- run must be synchronous
    expect(() => withBudget([first], { maxProcessedBytes: checksumCost }, reading(first))).toThrow(InvalidArgumentError);
    const second = load();
    // @ts-expect-error -- run must be synchronous
    expect(() => withBudget([second], { maxProcessedBytes: checksumCost }, reading(second))).toThrow(expect.objectContaining({ reason: 'budget-callback' }));
    const third = load();
    // @ts-expect-error -- run must be synchronous
    expect(() => withBudget([third], { maxProcessedBytes: checksumCost - 1 }, reading(third))).toThrow(
      expect.objectContaining({ reason: 'max-processed-bytes' }),
    );
    await Promise.resolve();
    expect(decoded).toBe(2);
  });
});

const streamed = (saved: SavedPdf): StreamedSavedPdf => {
  if (saved.kind !== 'streamed') {
    throw new Error('expected a streamed save');
  }
  return saved;
};

describe('withBudget and streamed saves', () => {
  // A flat RGB image, whose conversion is generated again on every read of the save.
  const side = 64;
  const declared = side * side * 3;
  const created = createDocument();
  const image = created.image({ width: side, height: side, colorSpace: 'DeviceRGB', bitsPerComponent: 8, samples: new Uint8Array(declared).fill(0x80) });
  created.addPage({ mediaBox: rect(pt(0), pt(0), pt(side), pt(side)) }).draw(content => {
    content.image(image, [side, 0, 0, side, 0, 0]);
  });
  const source = created.save().toBytes();
  const options = { sourceRgbProfile: srgbBytes, outputProfile: fograBytes, outputIntent: { outputConditionIdentifier: 'FOGRA28' }, pdfx: false } as const;
  const converted = (maxImageBytes?: number) => {
    const document = loadDocument(source, maxImageBytes === undefined ? { parsedObjectCacheBytes: 0 } : { parsedObjectCacheBytes: 0, maxImageBytes });
    convertToCmyk(document, options);
    return { document, saved: streamed(document.save()) };
  };

  it('charges a synchronous read made inside a scope on the document to the scope, and a read after it to its own budget', () => {
    const { document, saved } = converted();
    const whole = saved.toBytes();
    const cost = withBudget([document], {}, () => {
      saved.toBytes();
      return currentMeter().used;
    });
    expect(withBudget([document], { maxProcessedBytes: cost }, () => saved.toBytes())).toStrictEqual(whole);
    const reads = [() => saved.toBytes(), () => saved.chunks, () => saved.byteLength, () => saved.measureByteLength()];
    expect(reads.map(read => withBudget([document], { maxProcessedBytes: cost - 1 }, () => outcomeOf(read)))).toStrictEqual(
      Array.from(reads, () => 'max-processed-bytes'),
    );
    expect(saved.toBytes()).toStrictEqual(whole);
  });

  it('charges the declared bytes of a converted image again for each read inside one scope', () => {
    const { document, saved } = converted();
    const twice = (maxImageBytes: number): Array<string> =>
      withBudget([document], { maxImageBytes }, () => [outcomeOf(() => saved.toBytes()), outcomeOf(() => saved.toBytes())]);
    expect([twice(2 * declared), twice(2 * declared - 1)]).toStrictEqual([
      ['done', 'done'],
      ['done', 'max-image-bytes'],
    ]);
  });

  it('caps a larger image limit at the document limit', () => {
    const { document, saved } = converted(declared);
    expect(withBudget([document], { maxImageBytes: 10 * declared }, () => [outcomeOf(() => saved.toBytes()), outcomeOf(() => saved.toBytes())])).toStrictEqual([
      'done',
      'max-image-bytes',
    ]);
  });
});
