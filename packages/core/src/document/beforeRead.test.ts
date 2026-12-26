import type { LoadOptions, LoadedDocument, SourceRead } from '@pdfwright/core';

import { InvalidArgumentError, ParseError, ResourceLimitError, ValidationError, createDocument, loadDocument, pdfReference, placePage } from '@pdfwright/core';
import { deflateZlib } from '@pdfwright/core/codec';
import { compareDocuments, extractText, walkPaints } from '@pdfwright/core/inspect';
import { convertToCmyk } from '@pdfwright/core/print';
import { buildPdf, latin1Bytes, latin1Text, streamBody } from '@pdfwright/core/testing';
import { describe, expect, it } from 'vitest';

import fograBytes from '../../../../tests/fixtures/icc/fogra28l.icc?icc-bytes';
import srgbBytes from '../../../../tests/fixtures/icc/sRGB.icm?icc-bytes';

const FORM = '0 0 1 1 re f';
const PACKED = latin1Text(deflateZlib(latin1Bytes('hello')));

// Stream 4 takes its Filter and DecodeParms, and the form stream 5 its Length, from object stream 10, which also holds the page's colour space; the page's Resources and font are members of object stream 11, which loading decodes. A broken twin gives object stream 10 a First past its data, so that decoding it throws ParseError.
const twin = (broken: boolean) =>
  buildPdf([
    {
      xref: 'stream',
      trailer: '/Root 1 0 R',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
        { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
        { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 100]/Resources 30 0 R/Contents 6 0 R>>' },
        { number: 4, body: `<</Filter 20 0 R/DecodeParms 21 0 R/Length ${String(PACKED.length)}>>\nstream\n${PACKED}\nendstream` },
        { number: 5, body: `<</Type/XObject/Subtype/Form/BBox[0 0 10 10]/Length 22 0 R>>\nstream\n${FORM}\nendstream` },
        { number: 6, body: streamBody('', 'BT /F1 12 Tf 10 50 Td (Hi) Tj ET q /Fm Do Q /CS cs 0.2 0.4 0.6 sc 0 0 5 5 re f') },
      ],
      objectStreams: [
        {
          number: 10,
          members: [
            { number: 20, body: '/FlateDecode' },
            { number: 21, body: '<</Predictor 1>>' },
            { number: 22, body: String(FORM.length) },
            { number: 23, body: '[/CalRGB<</WhitePoint[0.9505 1 1.089]>>]' },
          ],
          dictionary: broken ? '/First 9999' : '',
        },
        {
          number: 11,
          members: [
            { number: 30, body: '<</XObject<</Fm 5 0 R>>/ColorSpace<</CS 23 0 R>>/Font<</F1 31 0 R>>>>' },
            { number: 31, body: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>' },
          ],
        },
      ],
    },
  ]);

const SPACES = [0, 1, 2, 3, 4, 5];

// A page painting with six colour spaces, each the one member of its own object stream, 50 to 55: more object streams than the four a document keeps decoded.
const sixStreams = buildPdf([
  {
    xref: 'stream',
    trailer: '/Root 1 0 R',
    objects: [
      { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
      { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
      {
        number: 3,
        body: `<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 100]/Resources<</ColorSpace<<${SPACES.map(index => `/C${String(index)} ${String(60 + index)} 0 R`).join('')}>>>>/Contents 4 0 R>>`,
      },
      { number: 4, body: streamBody('', SPACES.map(index => `/C${String(index)} cs 0.1 0.2 0.3 sc ${String(index)} 0 1 1 re f`).join('\n')) },
    ],
    objectStreams: SPACES.map(index => ({ number: 50 + index, members: [{ number: 60 + index, body: '[/CalRGB<</WhitePoint[0.9505 1 1.089]>>]' }] })),
  },
]);

const valid = twin(false);
const broken = twin(true);

const offset = (objectNumber: number): number => valid.offsets.get(objectNumber) ?? -1;
const inFile = (objectNumber: number): SourceRead => ({ kind: 'object', objectNumber, location: { kind: 'file', offset: offset(objectNumber) } });
const member = (objectNumber: number, stream: number, index: number): SourceRead => ({
  kind: 'object',
  objectNumber,
  location: { kind: 'object-stream', stream, index },
});
const decode = (objectNumber: number): SourceRead => ({ kind: 'object-stream', objectNumber, offset: offset(objectNumber) });

const generator = function* (): Generator<number> {
  yield 1;
};

// A document whose hook records the reads made once `recording` is set, after loading.
const recorded = (bytes: Uint8Array, observe: (read: SourceRead) => void = () => undefined, options: LoadOptions = {}) => {
  const reads: Array<SourceRead> = [];
  const state = { recording: false };
  const document = loadDocument(bytes, {
    ...options,
    beforeRead: read => {
      if (state.recording) {
        reads.push(read);
        observe(read);
      }
    },
  });
  state.recording = true;
  return { document, reads };
};

const CONVERSION = { sourceRgbProfile: srgbBytes, outputProfile: fograBytes, outputIntent: { outputConditionIdentifier: 'FOGRA28' } };

const decodedText = (document: LoadedDocument): string => latin1Text(document.decodeStream(pdfReference(4, 0)).data);

interface Call {
  readonly name: string;
  readonly run: (document: LoadedDocument) => void;
}

const calls = {
  get: { name: 'get of a member', run: document => document.get(pdfReference(20, 0)) },
  read: { name: 'read of a member', run: document => document.read(pdfReference(20, 0)) },
  encodedFilter: { name: 'encodedStream with an indirect Filter and DecodeParms', run: document => document.encodedStream(pdfReference(4, 0)) },
  decodedFilter: { name: 'decodeStream with an indirect Filter and DecodeParms', run: decodedText },
  encodedLength: { name: 'encodedStream with an indirect Length', run: document => document.encodedStream(pdfReference(5, 0)) },
  decodedLength: { name: 'decodeStream with an indirect Length', run: document => document.decodeStream(pdfReference(5, 0)) },
  readLength: { name: 'read of a stream with an indirect Length', run: document => document.read(pdfReference(5, 0)) },
  walkPaints: { name: 'walkPaints', run: document => walkPaints(document, 0, () => undefined) },
  extractText: { name: 'extractText', run: document => extractText(document, 0) },
  placePage: { name: 'placePage', run: document => placePage(createDocument(), document, 0) },
  convertToCmyk: { name: 'convertToCmyk', run: document => convertToCmyk(document, CONVERSION) },
  save: { name: 'a full save', run: document => document.save({ mode: 'full' }).toBytes() },
} satisfies Record<string, Call>;

// The error `run` throws, or undefined when it returns.
const refusal = (run: () => void): Error | undefined => {
  try {
    run();
  } catch (error: unknown) {
    if (error instanceof Error) {
      return error;
    }
    throw error;
  }
  return undefined;
};

describe('LoadOptions.beforeRead', () => {
  it('reports every parse and object-stream decode of a load and a later call, in order, before each runs', () => {
    const reads: Array<SourceRead> = [];
    const document = loadDocument(valid.bytes, {
      beforeRead: read => {
        reads.push(read);
      },
    });
    // Loading reads the catalog, the page tree and the page's Resources, which decodes object stream 11 after parsing its stream object.
    expect(reads.splice(0)).toStrictEqual([inFile(1), inFile(2), inFile(3), member(30, 11, 0), inFile(11), decode(11)]);
    expect(decodedText(document)).toBe('hello');
    // The member is reported before the object stream that holds it is parsed and decoded, and the second member is parsed from the stream decoded for the first.
    expect(reads).toStrictEqual([inFile(4), member(20, 10, 0), inFile(10), decode(10), member(21, 10, 1)]);
  });

  it.each([
    [calls.get, 3, 0],
    [calls.read, 3, 0],
    [calls.encodedFilter, 5, 0],
    [calls.decodedFilter, 5, 0],
    [calls.encodedLength, 4, 0],
    [calls.decodedLength, 4, 0],
    [calls.readLength, 4, 0],
    [calls.walkPaints, 14, 0],
    [calls.extractText, 7, 0],
    // A placement parses the content streams it copies again without their data, which the cache does not keep.
    [calls.placePage, 8, 3],
    [calls.convertToCmyk, 7, 0],
    // A full rewrite parses every object of the file again to copy it.
    [calls.save, 12, 8],
  ] as const)('counts the reads of $name: the same on two cold documents, and only those no cache serves when warm', (call, cold, warm) => {
    const first = recorded(valid.bytes);
    const second = recorded(valid.bytes);
    call.run(first.document);
    call.run(second.document);
    expect([first.reads.length, second.reads.length]).toStrictEqual([cold, cold]);
    expect(second.reads).toStrictEqual(first.reads);
    first.reads.length = 0;
    call.run(first.document);
    expect(first.reads.length).toBe(warm);
  });

  describe('refusing an object-stream decode', () => {
    const cause = new Error('no object streams');
    const refusing = () =>
      recorded(broken.bytes, read => {
        if (read.kind === 'object-stream') {
          throw cause;
        }
      });

    it.each([
      calls.get,
      calls.read,
      calls.encodedFilter,
      calls.decodedFilter,
      calls.encodedLength,
      calls.decodedLength,
      calls.readLength,
      calls.placePage,
      calls.save,
    ])('$name throws the refusal instead of the decode error', call => {
      expect(() => call.run(loadDocument(broken.bytes))).toThrow(ParseError);
      const { document, reads } = refusing();
      const error = refusal(() => call.run(document));
      expect(error).toBeInstanceOf(ResourceLimitError);
      expect(error).toStrictEqual(expect.objectContaining({ reason: 'read-refused', cause }));
      // The refused decode is the last read reported: nothing of object stream 10 was decoded.
      expect(reads.at(-1)).toStrictEqual(decode(10));
      expect(reads.filter(read => read.kind === 'object-stream')).toStrictEqual([decode(10)]);
    });

    it.each([
      { name: 'walkPaints', inspect: (document: LoadedDocument) => walkPaints(document, 0, () => undefined).complete },
      { name: 'extractText', inspect: (document: LoadedDocument) => extractText(document, 0).complete },
    ])('$name throws the refusal where it reports the damage as an incomplete page', ({ inspect }) => {
      expect([inspect(loadDocument(broken.bytes)), inspect(loadDocument(valid.bytes))]).toStrictEqual([false, true]);
      const { document, reads } = refusing();
      const error = refusal(() => inspect(document));
      expect(error).toBeInstanceOf(ResourceLimitError);
      expect(error).toStrictEqual(expect.objectContaining({ reason: 'read-refused', cause }));
      expect(reads.at(-1)).toStrictEqual(decode(10));
    });

    it('walkPaints reports and lets the callback refuse the decode of an object stream that its check of how objects are written makes again', () => {
      const decodes = (refused: number | undefined) => {
        const reported: Array<number> = [];
        const { document } = recorded(
          sixStreams.bytes,
          read => {
            if (read.kind === 'object-stream') {
              reported.push(read.objectNumber);
              if (reported.length === refused) {
                throw cause;
              }
            }
          },
          { parsedObjectCacheBytes: 0 },
        );
        return { reported, error: refusal(() => walkPaints(document, 0, () => undefined)) };
      };
      // The walk decodes the six object streams that hold the page's colour spaces; with no cache to keep them, the check of how they are written decodes the two that left the four kept decoded again.
      expect(decodes(undefined)).toStrictEqual({ reported: [50, 51, 52, 53, 54, 55, 50, 51], error: undefined });
      const { reported, error } = decodes(7);
      expect(error).toBeInstanceOf(ResourceLimitError);
      expect(error).toStrictEqual(expect.objectContaining({ reason: 'read-refused', cause }));
      expect(reported).toStrictEqual([50, 51, 52, 53, 54, 55, 50]);
    });

    it('walkPaints throws a refusal of the read that checks how an object stream is written, which would otherwise mark the page incomplete', () => {
      const state = { parses: 0 };
      const { document, reads } = recorded(valid.bytes, read => {
        // The first parse of object 10 precedes its decode; the second reads it again to check how it is written.
        if (read.kind === 'object' && read.objectNumber === 10 && ++state.parses === 2) {
          throw cause;
        }
      });
      const error = refusal(() => calls.walkPaints.run(document));
      expect(error).toBeInstanceOf(ResourceLimitError);
      expect(error).toStrictEqual(expect.objectContaining({ reason: 'read-refused', cause }));
      expect(reads).toStrictEqual([inFile(6), member(31, 11, 1), inFile(5), member(22, 10, 2), inFile(10), decode(10), member(23, 10, 3), inFile(10)]);
    });

    it('convertToCmyk throws the refusal where it reports the damage as an unreadable resource', () => {
      expect(() => calls.convertToCmyk.run(loadDocument(broken.bytes))).toThrow(expect.objectContaining({ reason: 'unreadable-resource' }));
      expect(() => calls.convertToCmyk.run(loadDocument(broken.bytes))).toThrow(ValidationError);
      const { document, reads } = refusing();
      const error = refusal(() => calls.convertToCmyk.run(document));
      expect(error).toBeInstanceOf(ResourceLimitError);
      expect(error).toStrictEqual(expect.objectContaining({ reason: 'read-refused', cause }));
      expect(reads.at(-1)).toStrictEqual(decode(10));
    });

    it('refuses an object parse before anything of it is parsed or kept', () => {
      const state = { refuse: true };
      const { document, reads } = recorded(valid.bytes, read => {
        if (state.refuse && read.kind === 'object') {
          throw cause;
        }
      });
      expect(() => document.get(pdfReference(4, 0))).toThrow(expect.objectContaining({ reason: 'read-refused', cause }));
      state.refuse = false;
      expect(document.get(pdfReference(4, 0))).toStrictEqual(expect.objectContaining({ kind: 'stream' }));
      expect(reads).toStrictEqual([inFile(4), inFile(4)]);
    });
  });

  describe('reading the document from the callback', () => {
    it('refuses every read of its objects, cached or not, edited or not, and allows objectLocation', () => {
      const outcomes: Array<unknown> = [];
      const other = loadDocument(valid.bytes);
      let document: LoadedDocument | undefined;
      let added = pdfReference(1, 0);
      const { document: observed } = recorded(valid.bytes, read => {
        if (document === undefined || read.objectNumber !== 4) {
          return;
        }
        const target = document;
        outcomes.push(
          refusal(() => target.get(pdfReference(1, 0))),
          refusal(() => target.read(pdfReference(21, 0))),
          refusal(() => target.get(added)),
          refusal(() => compareDocuments(target, other)),
          target.objectLocation(pdfReference(20, 0)),
        );
      });
      added = observed.object({ kind: 'integer', value: 7 });
      document = observed;
      expect(decodedText(observed)).toBe('hello');
      expect(outcomes.map(outcome => (outcome instanceof InvalidArgumentError ? outcome.reason : outcome))).toStrictEqual([
        'read-observer-reentry',
        'read-observer-reentry',
        'read-observer-reentry',
        'read-observer-reentry',
        { kind: 'object-stream', stream: 10, index: 0 },
      ]);
    });

    it.each([
      ['an absent object', pdfReference(99, 0), 'error'],
      ['another generation, read as null', pdfReference(4, 1), 'null'],
    ] as const)('refuses a read of a reference to %s, which reads no object', (_, reference, generationMismatch) => {
      const outcomes: Array<unknown> = [];
      let document: LoadedDocument | undefined;
      const { document: observed } = recorded(
        valid.bytes,
        () => {
          const target = document;
          document = undefined;
          outcomes.push(target === undefined ? undefined : refusal(() => target.get(reference)));
        },
        { generationMismatch },
      );
      // Outside the callback the reference reads as null.
      expect(observed.get(reference)).toStrictEqual({ kind: 'null' });
      document = observed;
      observed.get(pdfReference(4, 0));
      expect(outcomes.map(outcome => (outcome instanceof InvalidArgumentError ? outcome.reason : outcome))).toStrictEqual(['read-observer-reentry']);
    });

    it('refuses the read the callback observes when the refusal leaves the callback', () => {
      let document: LoadedDocument | undefined;
      const { document: observed } = recorded(valid.bytes, () => document?.get(pdfReference(1, 0)));
      document = observed;
      const error = refusal(() => observed.get(pdfReference(4, 0)));
      expect(error).toBeInstanceOf(ResourceLimitError);
      expect(error).toStrictEqual(expect.objectContaining({ reason: 'read-refused' }));
      const cause = error?.cause;
      expect(cause).toBeInstanceOf(InvalidArgumentError);
      expect(cause instanceof InvalidArgumentError ? cause.reason : undefined).toBe('read-observer-reentry');
    });
  });

  it.each([
    ['incremental', [member(20, 10, 0), inFile(10), decode(10), member(21, 10, 1)]],
    // A full rewrite parses every object of the file again to copy it, then the members it copies verbatim.
    [
      'full',
      [
        inFile(10),
        inFile(1),
        inFile(2),
        inFile(3),
        inFile(4),
        inFile(5),
        member(22, 10, 2),
        inFile(10),
        decode(10),
        inFile(6),
        inFile(10),
        inFile(11),
        member(23, 10, 3),
        member(20, 10, 0),
        member(21, 10, 1),
      ],
    ],
  ] as const)('reports each member an %s save reads to copy it verbatim when nothing parsed it, before the read', (mode, expected) => {
    const { document, reads } = recorded(valid.bytes);
    // Members 20 and 21 are replaced without being read, so that the save reads their source syntax first.
    document.set(pdfReference(20, 0), { kind: 'name', bytes: latin1Bytes('FlateDecode') });
    document.set(pdfReference(21, 0), { kind: 'null' });
    expect(reads).toStrictEqual([]);
    document.save({ mode }).toBytes();
    expect(reads).toStrictEqual(expected);
  });

  it('reports no member a save copies verbatim from syntax whose parsed object the cache holds', () => {
    const { document, reads } = recorded(valid.bytes);
    document.get(pdfReference(20, 0));
    expect(reads.splice(0)).toStrictEqual([member(20, 10, 0), inFile(10), decode(10)]);
    document.set(pdfReference(20, 0), { kind: 'name', bytes: latin1Bytes('FlateDecode') });
    document.set(pdfReference(21, 0), { kind: 'null' });
    document.save({ mode: 'incremental' }).toBytes();
    expect(reads).toStrictEqual([member(21, 10, 1)]);
  });

  it.each([0, 1, 2, 3, 4, 5])('refuses load at its read %i without reconstructing the file', refused => {
    const cause = new Error('refused');
    const reads: Array<SourceRead> = [];
    const error = refusal(() =>
      loadDocument(valid.bytes, {
        beforeRead: read => {
          reads.push(read);
          if (reads.length > refused) {
            throw cause;
          }
        },
      }),
    );
    expect(error).toBeInstanceOf(ResourceLimitError);
    expect(error).toStrictEqual(expect.objectContaining({ reason: 'read-refused', cause }));
    expect(reads).toStrictEqual([inFile(1), inFile(2), inFile(3), member(30, 11, 0), inFile(11), decode(11)].slice(0, refused + 1));
  });

  it('reports none of the scan that reconstructs a damaged file, and the catalog first', () => {
    const damaged = latin1Bytes(valid.text.replace(/startxref\n\d+/u, 'startxref\n1'));
    const reads: Array<SourceRead> = [];
    const document = loadDocument(damaged, {
      beforeRead: read => {
        reads.push(read);
      },
    });
    expect(document.structure.status).toBe('reconstructed');
    expect(reads).toStrictEqual([inFile(1), inFile(2), inFile(3), member(30, 11, 0), inFile(11), decode(11)]);
  });

  it.each([['read'], [null], [{}]])('refuses %o as the callback', beforeRead => {
    // @ts-expect-error a value that is not a function
    expect(() => loadDocument(valid.bytes, { beforeRead })).toThrow(InvalidArgumentError);
    // @ts-expect-error a value that is not a function
    expect(() => loadDocument(valid.bytes, { beforeRead })).toThrow(expect.objectContaining({ reason: 'read-observer-callback' }));
  });

  describe('a callback whose work runs after it returns', () => {
    // A thenable that is not a native promise, built without a literal then property.
    const thenable = new Proxy(
      {},
      {
        has: (_, property) => property === 'then',
        get: (_, property) => (property === 'then' ? (): void => undefined : undefined),
      },
    );
    // The same thenable with a prototype that cannot be read.
    const unreadable = new Proxy(
      {},
      {
        getPrototypeOf: () => {
          throw new Error('a trap that throws');
        },
        has: (_, property) => property === 'then',
        get: (_, property) => (property === 'then' ? (): void => undefined : undefined),
      },
    );
    const later = {
      'an async function that rejects': async () => {
        await Promise.resolve();
        throw new Error('refused too late');
      },
      'an async function that resolves': async () => {
        await Promise.resolve();
      },
      'a function returning a thenable': () => thenable,
      'a function returning a thenable whose prototype cannot be read': () => unreadable,
      'a generator function': generator,
    } satisfies Record<string, () => object>;

    it.each(Object.entries(later))('refuses %s at the first read of the load', (_, beforeRead) => {
      const reads: Array<SourceRead> = [];
      const error = refusal(() =>
        loadDocument(valid.bytes, {
          beforeRead: read => {
            reads.push(read);
            return beforeRead();
          },
        }),
      );
      expect(error).toBeInstanceOf(InvalidArgumentError);
      expect(error).toStrictEqual(expect.objectContaining({ reason: 'read-observer-callback' }));
      expect(reads).toStrictEqual([inFile(1)]);
    });

    it.each([undefined, null, 0, 'text', {}, [], () => undefined] as const)('accepts a callback that returns %o', value => {
      const reads: Array<SourceRead> = [];
      const document = loadDocument(valid.bytes, {
        beforeRead: read => {
          reads.push(read);
          return value;
        },
      });
      expect(decodedText(document)).toBe('hello');
      expect(reads).toHaveLength(11);
    });
  });
});
