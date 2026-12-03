import type { PdfReference } from '../object/pdfObject.ts';
import type { SavedPdf, StreamedSavedPdf } from '../write/savedPdf.ts';
import type { LoadedDocument } from './loadDocument.ts';
import type { BudgetOptions } from './withBudget.ts';

import { describe, expect, it } from 'vitest';

import fograBytes from '../../../../tests/fixtures/icc/fogra28l.icc?icc-bytes';
import srgbBytes from '../../../../tests/fixtures/icc/sRGB.icm?icc-bytes';
import { convertToCmyk } from '../colorConvert/convertToCmyk.ts';
import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { deflateZlib } from '../flate/deflate.ts';
import { createPdfFunction } from '../function/pdfFunction.ts';
import { extractText } from '../inspect/text/extractText.ts';
import { pt } from '../length/length.ts';
import { PdfDictionaryEntries, pdfArray, pdfInteger, pdfName, pdfReal, pdfReference } from '../object/pdfObject.ts';
import { buildPdf, latin1Bytes, latin1Text, streamBody } from '../testing/pdfBuilder.ts';

import { loadDocument } from './loadDocument.ts';
import { currentMeter } from './operation.ts';
import { createDocument } from './pdfDocument.ts';
import { rect } from './rect.ts';
import { withBudget } from './withBudget.ts';

// How a call ended: done, or the class of the error it threw and the reason that error carries.
const refusal = (run: () => void): string => {
  try {
    run();
    return 'done';
  } catch (error: unknown) {
    if (error instanceof ResourceLimitError) {
      return `ResourceLimitError ${error.reason}`;
    }
    if (error instanceof InvalidArgumentError) {
      return `InvalidArgumentError ${String(error.reason)}`;
    }
    throw error;
  }
};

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
      // An array whose parse is charged once it has been read through.
      { number: 6, body: `[${Array.from({ length: 2000 }, (_, index) => String(index % 97)).join(' ')}]` },
    ],
    trailer: '/Root 1 0 R',
  },
]).bytes;

const checksum = pdfReference(4, 0);
const array = pdfReference(6, 0);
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

  it('refuses an empty list, a value loadDocument did not return, options that are not a plain object, and limits that are not non-negative safe integers', () => {
    const document = load();
    expect(
      refusal(() => {
        void withBudget([], {}, () => 0);
      }),
    ).toBe('InvalidArgumentError budget-documents');
    expect(
      refusal(() => {
        // @ts-expect-error -- a created document is not a loaded one
        void withBudget([createDocument()], {}, () => 0);
      }),
    ).toBe('InvalidArgumentError budget-documents');
    for (const maxProcessedBytes of [-1, 1.5, Number.NaN, 2 ** 53]) {
      expect(
        refusal(() => {
          void withBudget([document], { maxProcessedBytes }, () => 0);
        }),
      ).toBe('InvalidArgumentError budget-options');
    }
    expect(
      refusal(() => {
        void withBudget([document], { maxImageBytes: -1 }, () => 0);
      }),
    ).toBe('InvalidArgumentError budget-options');
    expect(
      refusal(() => {
        // @ts-expect-error -- options must be an object
        void withBudget([document], null, () => 0);
      }),
    ).toBe('InvalidArgumentError budget-options');
    expect(
      refusal(() => {
        // @ts-expect-error -- options must be a plain object
        void withBudget([document], [], () => 0);
      }),
    ).toBe('InvalidArgumentError budget-options');
    // The largest safe integer is a limit like any other, and 0 refuses the first byte.
    expect(
      refusal(() =>
        withBudget([document], { maxProcessedBytes: Number.MAX_SAFE_INTEGER, maxImageBytes: Number.MAX_SAFE_INTEGER }, () => document.decodeStream(checksum)),
      ),
    ).toBe('done');
    expect(
      refusal(() => {
        void withBudget([document], { maxProcessedBytes: 0 }, () => document.decodeStream(trailer));
      }),
    ).toBe('ResourceLimitError max-processed-bytes');
  });

  it('reads the list once, so that clearing or growing the caller array inside the callback changes nothing', () => {
    const cleared = load();
    const shrinking = [cleared];
    expect(
      refusal(() => {
        withBudget(shrinking, { maxProcessedBytes: 0 }, () => {
          shrinking.length = 0;
          cleared.decodeStream(checksum);
        });
      }),
    ).toBe('ResourceLimitError max-processed-bytes');
    // A document added inside the callback is not listed, so it runs under its own smaller limit rather than the scope's.
    const large = load();
    const small = load(checksumCost - 1);
    const growing = [large];
    expect(
      refusal(() => {
        withBudget(growing, {}, () => {
          growing.push(small);
          small.decodeStream(checksum);
        });
      }),
    ).toBe('ResourceLimitError max-processed-bytes');
    expect(
      refusal(() => {
        void withBudget([large], {}, () => large.decodeStream(checksum));
      }),
    ).toBe('done');
  });

  it('charges a scope three levels deep to the outermost, at its limit and one byte under it', () => {
    const deepest = (maxProcessedBytes: number): string => {
      const document = load();
      return refusal(() => {
        const used = withBudget([document], { maxProcessedBytes }, () => {
          withBudget([document], {}, () => withBudget([document], {}, () => document.decodeStream(checksum)));
          return currentMeter().used;
        });
        expect(used).toBe(checksumCost);
      });
    };
    expect([deepest(checksumCost), deepest(checksumCost - 1)]).toStrictEqual(['done', 'ResourceLimitError max-processed-bytes']);
  });

  it('charges the outer the whole parse each small inner scope did before refusing it, so retries cannot pass the outer limit', () => {
    const document = load();
    const parse = withBudget([document], {}, () => {
      document.get(array);
      return currentMeter().used;
    });
    const retries = (maxProcessedBytes: number): Array<unknown> => {
      const fresh = load();
      return withBudget([fresh], { maxProcessedBytes }, () => {
        const attempts = [0, 1, 2].map(() =>
          refusal(() => {
            withBudget([fresh], { maxProcessedBytes: 1 }, () => fresh.get(array));
          }),
        );
        return [attempts, currentMeter().used, refusal(() => fresh.get(checksum))];
      });
    };
    const refused = 'ResourceLimitError max-processed-bytes';
    expect(retries(3 * parse)).toStrictEqual([[refused, refused, refused], 3 * parse, refused]);
  });

  it('refuses options with a prototype other than Object.prototype or none, and reads a null-prototype object', () => {
    const document = load();
    class Limits {
      readonly maxProcessedBytes = 0;
    }
    expect(
      refusal(() => {
        // @ts-expect-error -- options must be a plain object
        void withBudget([document], new Date(), () => 0);
      }),
    ).toBe('InvalidArgumentError budget-options');
    expect(
      refusal(() => {
        // @ts-expect-error -- options must be a plain object
        void withBudget([document], new Map([['maxProcessedBytes', 0]]), () => 0);
      }),
    ).toBe('InvalidArgumentError budget-options');
    expect(refusal(() => withBudget([document], new Limits(), () => 0))).toBe('InvalidArgumentError budget-options');
    expect(
      refusal(() => {
        // @ts-expect-error -- options must be a plain object, and a function is not one
        void withBudget([document], Math.max, () => 0);
      }),
    ).toBe('InvalidArgumentError budget-options');
    const bare: BudgetOptions = { maxProcessedBytes: 0 };
    Object.setPrototypeOf(bare, null);
    expect(refusal(() => withBudget([document], bare, () => document.decodeStream(checksum)))).toBe('ResourceLimitError max-processed-bytes');
  });

  it('charges the scope for work a function taking no document does inside it, such as joining segmented function samples', () => {
    const entries = new PdfDictionaryEntries();
    for (const [name, value] of [
      ['FunctionType', pdfInteger(0)],
      ['Domain', pdfArray([pdfReal(0), pdfReal(1)])],
      ['Range', pdfArray([pdfReal(0), pdfReal(1)])],
      ['Size', pdfArray([pdfInteger(2)])],
      ['BitsPerSample', pdfInteger(8)],
    ] as const) {
      entries.set(pdfName(name).bytes, value);
    }
    const sampled = { kind: 'stream', dictionary: entries, data: { byteLength: 2, spans: [Uint8Array.of(0), Uint8Array.of(255)] } } as const;
    const evaluated = (maxProcessedBytes: number): string => {
      const document = load();
      return refusal(() => {
        expect(withBudget([document], { maxProcessedBytes }, () => createPdfFunction(sampled)([0.25]))).toStrictEqual([0.25]);
      });
    };
    expect([evaluated(2), evaluated(1), refusal(() => createPdfFunction(sampled)([0.25]))]).toStrictEqual([
      'done',
      'ResourceLimitError max-processed-bytes',
      'done',
    ]);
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
    expect(
      refusal(() => {
        // @ts-expect-error -- run must be synchronous
        void withBudget([first], { maxProcessedBytes: checksumCost }, reading(first));
      }),
    ).toBe('InvalidArgumentError budget-callback');
    const second = load();
    expect(
      refusal(() => {
        // @ts-expect-error -- run must be synchronous
        void withBudget([second], { maxProcessedBytes: checksumCost - 1 }, reading(second));
      }),
    ).toBe('ResourceLimitError max-processed-bytes');
    await Promise.resolve();
    expect(decoded).toBe(1);
  });

  it('refuses a thenable that is not a native promise without calling its then', async () => {
    const document = load();
    let called = 0;
    // A thenable whose then rejects and records the call, built without a literal then property.
    const thenable = new Proxy(
      {},
      {
        has: (_, property) => property === 'then',
        get: (_, property) =>
          property === 'then'
            ? (_resolve: unknown, reject: (reason: unknown) => void): void => {
                called++;
                reject(new Error('rejected'));
              }
            : undefined,
      },
    );
    expect(refusal(() => withBudget([document], {}, () => thenable))).toBe('InvalidArgumentError budget-callback');
    // A job queued for the thenable's then would have run before this timer fires.
    await new Promise(resolve => {
      setTimeout(resolve, 0);
    });
    expect(called).toBe(0);
  });

  it('refuses a value that only claims the promise prototype with the typed error, and runs no promise subclass constructor', () => {
    const document = load();
    const claimed: unknown = Object.create(Promise.prototype);
    expect(refusal(() => withBudget([document], {}, () => claimed))).toBe('InvalidArgumentError budget-callback');
    // A proxy that reports the promise prototype and a then method without being a promise.
    const proxied = new Proxy<object>(
      {},
      {
        getPrototypeOf: () => Promise.prototype,
        has: (_, property) => property === 'then',
        get: (_, property) => (property === 'then' ? (): undefined => undefined : undefined),
      },
    );
    expect(refusal(() => withBudget([document], {}, () => proxied))).toBe('InvalidArgumentError budget-callback');
    const wrapped = new Proxy(Promise.resolve(1), {});
    expect(
      refusal(() => {
        // @ts-expect-error -- run must do its work before it returns
        void withBudget([document], {}, () => wrapped);
      }),
    ).toBe('InvalidArgumentError budget-callback');
    let constructed = 0;
    class Counted extends Promise<number> {
      constructor(executor: (resolve: (value: number) => void) => void) {
        constructed++;
        super(executor);
      }
    }
    const counted = new Counted(resolve => {
      resolve(1);
    });
    expect(
      refusal(() => {
        // @ts-expect-error -- run must do its work before it returns
        void withBudget([document], {}, () => counted);
      }),
    ).toBe('InvalidArgumentError budget-callback');
    expect(constructed).toBe(1);
  });

  it('refuses a generator, an async generator or another iterator, whose work would run after the scope, and a run that is not a function', () => {
    const document = load();
    let started = 0;
    const generator = function* (): Generator<number> {
      started++;
      yield document.decodeStream(checksum).data.length;
    };
    const asyncGenerator = async function* (): AsyncGenerator<number> {
      started++;
      await Promise.resolve();
      yield document.decodeStream(checksum).data.length;
    };
    expect(
      refusal(() => {
        // @ts-expect-error -- run must do its work before it returns
        void withBudget([document], { maxProcessedBytes: 0 }, generator);
      }),
    ).toBe('InvalidArgumentError budget-callback');
    expect(
      refusal(() => {
        // @ts-expect-error -- run must do its work before it returns
        void withBudget([document], { maxProcessedBytes: 0 }, asyncGenerator);
      }),
    ).toBe('InvalidArgumentError budget-callback');
    expect(
      refusal(() => {
        // @ts-expect-error -- run must do its work before it returns
        void withBudget([document], {}, () => [1, 2].values());
      }),
    ).toBe('InvalidArgumentError budget-callback');
    // An async iterable that is not itself an iterator, such as a stream.
    const iterable = { [Symbol.asyncIterator]: asyncGenerator };
    expect(
      refusal(() => {
        // @ts-expect-error -- run must do its work before it returns
        void withBudget([document], {}, () => iterable);
      }),
    ).toBe('InvalidArgumentError budget-callback');
    expect(
      refusal(() => {
        // @ts-expect-error -- run must be a function
        void withBudget([document], {}, 0);
      }),
    ).toBe('InvalidArgumentError budget-callback');
    // An array is iterable but not an iterator, so it is returned as it is.
    expect(withBudget([document], {}, () => [1, 2])).toStrictEqual([1, 2]);
    expect(started).toBe(0);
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

  // Reads the save once in a scope inside a scope with this image limit.
  const nested = (maxImageBytes: number): string => {
    const { document, saved } = converted();
    return refusal(() => {
      void withBudget([document], { maxImageBytes }, () => withBudget([document], {}, () => saved.toBytes()));
    });
  };

  it('charges the image bytes of a scope inside another to the outer, at its limit and one byte under it', () => {
    expect([nested(declared), nested(declared - 1)]).toStrictEqual(['done', 'ResourceLimitError max-image-bytes']);
  });
});

// The content stream of the first page, which decoding reads without converting an image.
const contentsOf = (document: LoadedDocument): PdfReference => {
  const page = document.get(document.page(0).reference);
  const contents = page.kind === 'dictionary' ? page.entries.get(pdfName('Contents').bytes) : undefined;
  if (contents?.kind !== 'reference') {
    throw new Error('the fixture page has no indirect Contents');
  }
  return contents;
};

describe('withBudget and declared image sizes', () => {
  // An 8 by 8 RGB image, which declares 192 decoded bytes.
  const side = 8;
  const created = createDocument();
  const image = created.image({ width: side, height: side, colorSpace: 'DeviceRGB', bitsPerComponent: 8, samples: new Uint8Array(side * side * 3).fill(0x80) });
  created.addPage({ mediaBox: rect(pt(0), pt(0), pt(side), pt(side)) }).draw(content => {
    content.image(image, [side, 0, 0, side, 0, 0]);
  });
  const source = created.save().toBytes();
  const options = { sourceRgbProfile: srgbBytes, outputProfile: fograBytes, outputIntent: { outputConditionIdentifier: 'FOGRA28' }, pdfx: false } as const;

  // An inner scope too small for the image refuses its conversion, and the outer then converts another copy.
  const afterRefusal = (maxImageBytes: number): Array<string> => {
    const refused = loadDocument(source);
    const other = loadDocument(source);
    return withBudget([refused, other], { maxImageBytes }, () => [
      refusal(() => {
        withBudget([refused], { maxImageBytes: 100 }, () => convertToCmyk(refused, options));
      }),
      refusal(() => {
        convertToCmyk(other, options);
      }),
    ]);
  };

  it('refuses only image work in a scope whose image budget a refused conversion ran out, not a later call that converts no image', () => {
    const document = loadDocument(source);
    const outcomes = withBudget([document], { maxImageBytes: 100 }, () => [
      refusal(() => {
        convertToCmyk(document, options);
      }),
      refusal(() => {
        extractText(document, 0);
      }),
      refusal(() => {
        document.decodeStream(contentsOf(document));
      }),
      refusal(() => {
        convertToCmyk(document, options);
      }),
    ]);
    expect(outcomes).toStrictEqual(['ResourceLimitError max-image-bytes', 'done', 'done', 'ResourceLimitError max-image-bytes']);
  });

  it('counts a declared size an inner scope refuses one byte past the inner limit against the outer, not in full', () => {
    // The refusal leaves 101 on the outer, so the second conversion's 192 fit in 293 and not in 292.
    expect([afterRefusal(293), afterRefusal(292)]).toStrictEqual([
      ['ResourceLimitError max-image-bytes', 'done'],
      ['ResourceLimitError max-image-bytes', 'ResourceLimitError max-image-bytes'],
    ]);
  });
});
