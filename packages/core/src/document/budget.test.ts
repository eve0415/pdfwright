import type { BudgetOptions, LoadedDocument, PdfReference, SavedPdf, StreamedSavedPdf } from '@pdfwright/core';

import {
  InvalidArgumentError,
  PdfDictionaryEntries,
  ResourceLimitError,
  compareDocuments,
  convertToCmyk,
  createBudget,
  createDocument,
  createPdfFunction,
  deflateZlib,
  extractText,
  loadDocument,
  pdfArray,
  pdfInteger,
  pdfName,
  pdfReal,
  pdfReference,
  pt,
  rect,
} from '@pdfwright/core';
import { buildPdf, latin1Bytes, latin1Text, streamBody } from '@pdfwright/core/testing';
import { describe, expect, it } from 'vitest';

import fograBytes from '../../../../tests/fixtures/icc/fogra28l.icc?icc-bytes';
import srgbBytes from '../../../../tests/fixtures/icc/sRGB.icm?icc-bytes';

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

// With no parsed-object cache every read parses and decodes again, except that a budget holds the object parsed last in it for its later entries.
const load = (maxProcessedBytes?: number): LoadedDocument =>
  loadDocument(bytes, maxProcessedBytes === undefined ? { parsedObjectCacheBytes: 0 } : { parsedObjectCacheBytes: 0, maxProcessedBytes });

// What a budget of no options over `document` has spent after one entry of `run`.
const spending = (document: LoadedDocument, run: () => void): number => {
  const budget = createBudget([document]);
  budget.run(run);
  return budget.processedBytes.spent;
};

// The bytes each read of the job charges, measured in a budget of its own that none of them reaches.
const costs = (() => {
  const document = load();
  return job.map(reference =>
    spending(document, () => {
      document.decodeStream(reference);
    }),
  );
})();
const [checksumCost = 0, trailerCost = 0] = costs;
const total = costs.reduce((sum, cost) => sum + cost, 0);
// The bytes parsing the array charges.
const arrayCost = (() => {
  const document = load();
  return spending(document, () => {
    document.get(array);
  });
})();

// The ResourceLimitError `run` throws; any other outcome fails the test.
const refusedBy = (run: () => void): ResourceLimitError => {
  try {
    run();
  } catch (error: unknown) {
    if (error instanceof ResourceLimitError) {
      return error;
    }
    throw error;
  }
  throw new Error('expected a ResourceLimitError');
};

// A first entry that reads one stream, a read outside the budget, and a second entry after an await that reads another, then an entry that only counts its calls.
const phases = async (maxProcessedBytes: number) => {
  const document = load();
  const budget = createBudget([document], { maxProcessedBytes });
  budget.run(() => document.decodeStream(checksum));
  const between = budget.processedBytes;
  await Promise.resolve();
  // Another object, so that the next read is not served from the cache; read outside the budget, so it charges nothing to it.
  document.get(array);
  const outside = budget.processedBytes.spent;
  const second = outcomeOf(() => budget.run(() => document.decodeStream(trailer)));
  let called = 0;
  const third = outcomeOf(() => {
    budget.run(() => {
      called++;
    });
  });
  return { between, outside, second, third, called, remaining: budget.processedBytes.remaining };
};

// Two promise chains entering one budget, each an entry, an await and another entry, interleaved as checksum, array, trailer, checksum so that no read is served from the cache; then one more entry.
const shared = async (maxProcessedBytes: number): Promise<Array<unknown>> => {
  const document = load();
  const budget = createBudget([document], { maxProcessedBytes });
  const chain = async (first: () => void, second: () => void): Promise<Array<string>> => {
    const before = outcomeOf(() => {
      budget.run(first);
    });
    await Promise.resolve();
    return [
      before,
      outcomeOf(() => {
        budget.run(second);
      }),
    ];
  };
  const outcomes = await Promise.all([
    chain(
      () => {
        document.decodeStream(checksum);
      },
      () => {
        document.decodeStream(trailer);
      },
    ),
    chain(
      () => {
        document.get(array);
      },
      () => {
        document.decodeStream(checksum);
      },
    ),
  ]);
  return [...outcomes, outcomeOf(() => budget.run(() => 0))];
};

// One read in an entry of a budget made inside another entry of the same budget: how it ended, and how an entry after it ends.
const reentered = (maxProcessedBytes: number): Array<string> => {
  const document = load();
  const budget = createBudget([document], { maxProcessedBytes });
  return [outcomeOf(() => budget.run(() => budget.run(() => document.decodeStream(checksum)))), outcomeOf(() => budget.run(() => 0))];
};

const reads = (document: LoadedDocument): Array<string> => job.map(reference => outcomeOf(() => document.decodeStream(reference)));

// Reads the first stream inside an entry of a budget on one document, then the second from a content callback of a call on another document.
const inCallback = (maxProcessedBytes: number): string => {
  const listed = load();
  const other = load();
  return createBudget([listed], { maxProcessedBytes }).run(() => {
    listed.decodeStream(checksum);
    let outcome = '';
    other.page(0).appendContent(() => {
      outcome = outcomeOf(() => listed.decodeStream(trailer));
    });
    return outcome;
  });
};

// One entry that returns a value whose next is a getter that reads the document and gives no method, so that the result is returned as it is: how it ended, and what the budget spent.
const checked = (maxProcessedBytes: number): Array<unknown> => {
  const document = load();
  const budget = createBudget([document], { maxProcessedBytes });
  const result = {
    get next(): undefined {
      document.decodeStream(checksum);
      return undefined;
    },
  };
  return [refusal(() => budget.run(() => result)), budget.processedBytes.spent];
};

describe('createBudget', () => {
  it('measures two streams of different costs', () => {
    expect([costs[0] === costs[2], checksumCost === trailerCost, Math.max(...costs) < total]).toStrictEqual([true, false, true]);
  });

  it('refuses the third of three reads that each fit alone but not together, which run outside any budget succeed', () => {
    const budgeted = (maxProcessedBytes: number): Array<string> => {
      const document = load();
      return createBudget([document], { maxProcessedBytes }).run(() => reads(document));
    };
    expect([budgeted(total), budgeted(total - 1)]).toStrictEqual([
      ['done', 'done', 'done'],
      ['done', 'done', 'max-processed-bytes'],
    ]);
    // Each read fits the document's own budget, and outside any budget each starts with all of it.
    expect(reads(load(Math.max(...costs)))).toStrictEqual(['done', 'done', 'done']);
  });

  it('still returns the Flate checksum and truncated-trailer warnings of each read', () => {
    const document = load();
    const outside = [document.decodeStream(checksum), document.decodeStream(trailer)];
    const inside = createBudget([document], { maxProcessedBytes: total }).run(() => [document.decodeStream(checksum), document.decodeStream(trailer)]);
    expect(inside.map(decoded => decoded.warnings.map(warning => warning.code))).toStrictEqual([['flate-checksum-mismatch'], ['flate-truncated-trailer']]);
    expect(inside).toStrictEqual(outside);
  });

  it('caps a larger limit, or none, at the document limit', () => {
    for (const options of [{ maxProcessedBytes: 10 * total }, {}]) {
      const document = load(checksumCost + trailerCost);
      expect(createBudget([document], options).run(() => reads(document))).toStrictEqual(['done', 'done', 'max-processed-bytes']);
    }
    const short = load(checksumCost + trailerCost - 1);
    expect(createBudget([short], {}).run(() => reads(short))).toStrictEqual(['done', 'max-processed-bytes', 'max-processed-bytes']);
  });

  it('charges a budget entered inside an entry of another to both, including the read that ran the inner one out', () => {
    const document = load();
    const outcomes = createBudget([document], { maxProcessedBytes: total }).run(() => {
      const inner = createBudget([document], { maxProcessedBytes: checksumCost }).run(() => [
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
      createBudget([first, second], { maxProcessedBytes: checksumCost + trailerCost - 1 }).run(() => [
        outcomeOf(() => first.decodeStream(checksum)),
        outcomeOf(() => second.decodeStream(trailer)),
      ]),
    ).toStrictEqual(['done', 'max-processed-bytes']);
    expect(
      createBudget([first], { maxProcessedBytes: checksumCost }).run(() => [
        outcomeOf(() => first.decodeStream(checksum)),
        outcomeOf(() => second.decodeStream(trailer)),
      ]),
    ).toStrictEqual(['done', 'done']);
  });

  it('charges a read of a listed document made from a callback of a call on another document', () => {
    expect([inCallback(checksumCost + trailerCost), inCallback(checksumCost + trailerCost - 1)]).toStrictEqual(['done', 'max-processed-bytes']);
  });

  it("accepts the Infinity a document reports for an unbounded maxSourceReadBytes, capped at the documents' own allowance", () => {
    const unbounded = load();
    const bounded = loadDocument(bytes, { maxSourceReadBytes: 88_888 });
    expect(
      [unbounded, bounded].map(document => createBudget([document], { maxSourceReadBytes: unbounded.limits.maxSourceReadBytes }).sourceReadBytes.limit),
    ).toStrictEqual([Number.POSITIVE_INFINITY, 88_888]);
  });

  it('refuses an empty list, a value loadDocument did not return, options that are not a plain object, and limits that are not non-negative safe integers', () => {
    const document = load();
    expect(
      refusal(() => {
        void createBudget([], {}).run(() => 0);
      }),
    ).toBe('InvalidArgumentError budget-documents');
    expect(
      refusal(() => {
        // @ts-expect-error -- a created document is not a loaded one
        void createBudget([createDocument()], {}).run(() => 0);
      }),
    ).toBe('InvalidArgumentError budget-documents');
    for (const maxProcessedBytes of [-1, 1.5, Number.NaN, 2 ** 53]) {
      expect(
        refusal(() => {
          void createBudget([document], { maxProcessedBytes }).run(() => 0);
        }),
      ).toBe('InvalidArgumentError budget-options');
    }
    expect(
      refusal(() => {
        void createBudget([document], { maxImageBytes: -1 }).run(() => 0);
      }),
    ).toBe('InvalidArgumentError budget-options');
    for (const maxSourceReadBytes of [-1, 1.5, Number.NEGATIVE_INFINITY, Number.NaN]) {
      expect(
        refusal(() => {
          void createBudget([document], { maxSourceReadBytes }).run(() => 0);
        }),
      ).toBe('InvalidArgumentError budget-options');
    }
    expect(
      refusal(() => {
        // @ts-expect-error -- options must be an object
        void createBudget([document], null).run(() => 0);
      }),
    ).toBe('InvalidArgumentError budget-options');
    expect(
      refusal(() => {
        // @ts-expect-error -- options must be a plain object
        void createBudget([document], []).run(() => 0);
      }),
    ).toBe('InvalidArgumentError budget-options');
    // The largest safe integer is a limit like any other, and 0 refuses the first byte.
    expect(
      refusal(() =>
        createBudget([document], { maxProcessedBytes: Number.MAX_SAFE_INTEGER, maxImageBytes: Number.MAX_SAFE_INTEGER }).run(() =>
          document.decodeStream(checksum),
        ),
      ),
    ).toBe('done');
    expect(
      refusal(() => {
        void createBudget([document], { maxProcessedBytes: 0 }).run(() => document.decodeStream(trailer));
      }),
    ).toBe('ResourceLimitError max-processed-bytes');
  });

  it('reads the list once, so that clearing or growing the caller array inside the callback changes nothing', () => {
    const cleared = load();
    const shrinking = [cleared];
    expect(
      refusal(() => {
        createBudget(shrinking, { maxProcessedBytes: 0 }).run(() => {
          shrinking.length = 0;
          cleared.decodeStream(checksum);
        });
      }),
    ).toBe('ResourceLimitError max-processed-bytes');
    // A document added inside the callback is not listed, so it runs under its own smaller limit rather than the budget's.
    const large = load();
    const small = load(checksumCost - 1);
    const growing = [large];
    expect(
      refusal(() => {
        createBudget(growing, {}).run(() => {
          growing.push(small);
          small.decodeStream(checksum);
        });
      }),
    ).toBe('ResourceLimitError max-processed-bytes');
    expect(
      refusal(() => {
        void createBudget([large], {}).run(() => large.decodeStream(checksum));
      }),
    ).toBe('done');
  });

  it('charges a budget entered three levels deep to the outermost, at its limit and one byte under it', () => {
    const deepest = (maxProcessedBytes: number): string => {
      const document = load();
      const outer = createBudget([document], { maxProcessedBytes });
      return refusal(() => {
        outer.run(() => {
          createBudget([document]).run(() => createBudget([document]).run(() => document.decodeStream(checksum)));
        });
        expect(outer.processedBytes.spent).toBe(checksumCost);
      });
    };
    expect([deepest(checksumCost), deepest(checksumCost - 1)]).toStrictEqual(['done', 'ResourceLimitError max-processed-bytes']);
  });

  it('charges the outer the whole parse each small inner budget did before refusing it, so retries cannot pass the outer limit', () => {
    const document = load();
    const parse = spending(document, () => {
      document.get(array);
    });
    const retries = (maxProcessedBytes: number): Array<unknown> => {
      const fresh = load();
      const outer = createBudget([fresh], { maxProcessedBytes });
      return outer.run(() => {
        const attempts = [0, 1, 2].map(() =>
          refusal(() => {
            createBudget([fresh], { maxProcessedBytes: 1 }).run(() => fresh.get(array));
          }),
        );
        return [attempts, outer.processedBytes.spent, refusal(() => fresh.get(checksum))];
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
        void createBudget([document], new Date()).run(() => 0);
      }),
    ).toBe('InvalidArgumentError budget-options');
    expect(
      refusal(() => {
        // @ts-expect-error -- options must be a plain object
        void createBudget([document], new Map([['maxProcessedBytes', 0]])).run(() => 0);
      }),
    ).toBe('InvalidArgumentError budget-options');
    expect(refusal(() => createBudget([document], new Limits()).run(() => 0))).toBe('InvalidArgumentError budget-options');
    expect(
      refusal(() => {
        // @ts-expect-error -- options must be a plain object, and a function is not one
        void createBudget([document], Math.max).run(() => 0);
      }),
    ).toBe('InvalidArgumentError budget-options');
    const bare: BudgetOptions = { maxProcessedBytes: 0 };
    Object.setPrototypeOf(bare, null);
    expect(refusal(() => createBudget([document], bare).run(() => document.decodeStream(checksum)))).toBe('ResourceLimitError max-processed-bytes');
  });

  it('charges the budget for work a function taking no document does inside it, such as joining segmented function samples', () => {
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
        expect(createBudget([document], { maxProcessedBytes }).run(() => createPdfFunction(sampled)([0.25]))).toStrictEqual([0.25]);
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
    // Reads the stream, then returns a promise that rejects, which the budget must keep from going unhandled.
    const reading = (document: LoadedDocument) => (): Promise<void> => {
      document.decodeStream(checksum);
      decoded++;
      return Promise.reject(new Error('dropped'));
    };
    const first = load();
    expect(
      refusal(() => {
        // @ts-expect-error -- run must be synchronous
        void createBudget([first], { maxProcessedBytes: checksumCost }).run(reading(first));
      }),
    ).toBe('InvalidArgumentError budget-callback');
    const second = load();
    expect(
      refusal(() => {
        // @ts-expect-error -- run must be synchronous
        void createBudget([second], { maxProcessedBytes: checksumCost - 1 }).run(reading(second));
      }),
    ).toBe('ResourceLimitError max-processed-bytes');
    await Promise.resolve();
    expect(decoded).toBe(1);
  });

  it('charges the entry for work a property of the returned value does while the result is checked', () => {
    expect([checked(checksumCost), checked(checksumCost - 1)[0]]).toStrictEqual([['done', checksumCost], 'ResourceLimitError max-processed-bytes']);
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
    expect(refusal(() => createBudget([document], {}).run(() => thenable))).toBe('InvalidArgumentError budget-callback');
    // A job queued for the thenable's then would have run before this timer fires.
    await new Promise(resolve => {
      setTimeout(resolve, 0);
    });
    expect(called).toBe(0);
  });

  it('refuses a value that only claims the promise prototype with the typed error, and runs no promise subclass constructor', () => {
    const document = load();
    const claimed: unknown = Object.create(Promise.prototype);
    expect(refusal(() => createBudget([document], {}).run(() => claimed))).toBe('InvalidArgumentError budget-callback');
    // A proxy that reports the promise prototype and a then method without being a promise.
    const proxied = new Proxy<object>(
      {},
      {
        getPrototypeOf: () => Promise.prototype,
        has: (_, property) => property === 'then',
        get: (_, property) => (property === 'then' ? (): undefined => undefined : undefined),
      },
    );
    expect(refusal(() => createBudget([document], {}).run(() => proxied))).toBe('InvalidArgumentError budget-callback');
    // A thenable whose getPrototypeOf throws, refused all the same rather than by the trap's error.
    const unreadable = new Proxy<object>(
      {},
      {
        getPrototypeOf: () => {
          throw new Error('a trap that throws');
        },
        has: (_, property) => property === 'then',
        get: (_, property) => (property === 'then' ? (): undefined => undefined : undefined),
      },
    );
    expect(refusal(() => createBudget([document], {}).run(() => unreadable))).toBe('InvalidArgumentError budget-callback');
    const wrapped = new Proxy(Promise.resolve(1), {});
    expect(
      refusal(() => {
        // @ts-expect-error -- run must do its work before it returns
        void createBudget([document], {}).run(() => wrapped);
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
        void createBudget([document], {}).run(() => counted);
      }),
    ).toBe('InvalidArgumentError budget-callback');
    expect(constructed).toBe(1);
  });

  it('refuses a generator, an async generator or another iterator, whose work would run after the budget, and a run that is not a function', () => {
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
        void createBudget([document], { maxProcessedBytes: 0 }).run(generator);
      }),
    ).toBe('InvalidArgumentError budget-callback');
    expect(
      refusal(() => {
        // @ts-expect-error -- run must do its work before it returns
        void createBudget([document], { maxProcessedBytes: 0 }).run(asyncGenerator);
      }),
    ).toBe('InvalidArgumentError budget-callback');
    expect(
      refusal(() => {
        // @ts-expect-error -- run must do its work before it returns
        void createBudget([document], {}).run(() => [1, 2].values());
      }),
    ).toBe('InvalidArgumentError budget-callback');
    // An async iterable that is not itself an iterator, such as a stream.
    const iterable = { [Symbol.asyncIterator]: asyncGenerator };
    expect(
      refusal(() => {
        // @ts-expect-error -- run must do its work before it returns
        void createBudget([document], {}).run(() => iterable);
      }),
    ).toBe('InvalidArgumentError budget-callback');
    expect(
      refusal(() => {
        // @ts-expect-error -- run must be a function
        void createBudget([document], {}).run(0);
      }),
    ).toBe('InvalidArgumentError budget-callback');
    // An object whose async-iterator property is not a method is no async iterable, so it is returned as it is.
    const notIterable = { [Symbol.asyncIterator]: undefined };
    expect(createBudget([document]).run(() => notIterable)).toBe(notIterable);
    // An array is iterable but not an iterator, so it is returned as it is.
    expect(createBudget([document], {}).run(() => [1, 2])).toStrictEqual([1, 2]);
    expect(started).toBe(0);
  });
});

describe('budgets across entries', () => {
  it('charges two entries separated by an await to one allowance, at its limit and one byte under it, and refuses every entry after it runs out', async () => {
    const both = checksumCost + trailerCost;
    expect([await phases(both), await phases(both - 1)]).toStrictEqual([
      { between: { limit: both, spent: checksumCost, remaining: trailerCost }, outside: checksumCost, second: 'done', third: 'done', called: 1, remaining: 0 },
      {
        between: { limit: both - 1, spent: checksumCost, remaining: trailerCost - 1 },
        outside: checksumCost,
        second: 'max-processed-bytes',
        third: 'max-processed-bytes',
        called: 0,
        remaining: 0,
      },
    ]);
  });

  it('refuses an entry after the budget ran out with ResourceLimitError before its callback runs', () => {
    const document = load();
    const budget = createBudget([document], { maxProcessedBytes: checksumCost - 1 });
    expect(() => budget.run(() => document.decodeStream(checksum))).toThrow(ResourceLimitError);
    let called = 0;
    const error = refusedBy(() => {
      budget.run(() => {
        called++;
      });
    });
    expect([error.reason, called]).toStrictEqual(['max-processed-bytes', 0]);
  });

  it('reads the limit in force, capped at the document limit, before any entry', () => {
    const document = load(checksumCost);
    expect([
      createBudget([document], { maxProcessedBytes: 10 * checksumCost }).processedBytes,
      createBudget([document]).processedBytes,
      createBudget([document], { maxProcessedBytes: checksumCost - 1 }).processedBytes,
      createBudget([document], { maxImageBytes: 7 }).imageBytes,
    ]).toStrictEqual([
      { limit: checksumCost, spent: 0, remaining: checksumCost },
      { limit: checksumCost, spent: 0, remaining: checksumCost },
      { limit: checksumCost - 1, spent: 0, remaining: checksumCost - 1 },
      { limit: 7, spent: 0, remaining: 7 },
    ]);
  });

  it('bounds two promise chains that share one budget by its limit, refusing whichever entry runs it out and every entry after it', async () => {
    const reads = checksumCost + arrayCost + trailerCost + checksumCost;
    expect([await shared(reads), await shared(reads - 1)]).toStrictEqual([
      [['done', 'done'], ['done', 'done'], 'done'],
      [['done', 'done'], ['done', 'max-processed-bytes'], 'max-processed-bytes'],
    ]);
  });

  it('charges each of two budgets on one document, entered by interleaved promise chains, what its own reads cost', async () => {
    const document = load();
    const budgets = [createBudget([document]), createBudget([document])] as const;
    const chain = async (budget: (typeof budgets)[number], reference: PdfReference): Promise<void> => {
      budget.run(() => document.decodeStream(reference));
      await Promise.resolve();
      budget.run(() => document.decodeStream(reference));
    };
    await Promise.all([chain(budgets[0], checksum), chain(budgets[1], trailer)]);
    // Recorded values: each budget holds the stream it parsed across both of its entries, so its second entry decodes the stream without parsing it again; parsing it in each entry would cost 96,374 and 76,914, twice the cost of one read.
    expect(budgets.map(budget => budget.processedBytes.spent)).toStrictEqual([95_677, 76_217]);
  });

  it('charges an entry made inside another entry of the same budget once, at its limit and one byte under it', () => {
    // Charged twice, the read at the limit would leave the budget past it, and the entry after it would be refused.
    expect([reentered(checksumCost), reentered(checksumCost - 1)]).toStrictEqual([
      ['done', 'done'],
      ['max-processed-bytes', 'max-processed-bytes'],
    ]);
  });

  it('charges a budget entered inside an entry of another to both, and not when it is entered outside it', () => {
    const document = load();
    const outer = createBudget([document]);
    const made = outer.run(() => createBudget([document]));
    const inner = createBudget([document]);
    outer.run(() => inner.run(() => document.decodeStream(checksum)));
    made.run(() => document.decodeStream(trailer));
    expect([outer.processedBytes.spent, inner.processedBytes.spent, made.processedBytes.spent]).toStrictEqual([checksumCost, checksumCost, trailerCost]);
  });

  it('throws the error of the inner budget when it and the outer have the same room left', () => {
    const document = load();
    // The inner has spent the trailer's cost, which leaves it the outer's whole limit.
    const inner = createBudget([document], { maxProcessedBytes: trailerCost + checksumCost - 1 });
    inner.run(() => document.decodeStream(trailer));
    const outer = createBudget([document], { maxProcessedBytes: checksumCost - 1 });
    const error = refusedBy(() => outer.run(() => inner.run(() => document.decodeStream(checksum))));
    // Both budgets refuse with the same reason, and only the message names which limit applied.
    expect([error.reason, error.message.includes(`(${String(trailerCost + checksumCost - 1)} bytes)`)]).toStrictEqual(['max-processed-bytes', true]);
  });
});

// A page whose content stream shows text, so that extracting its text charges processed bytes.
const shownText = `BT /F1 12 Tf 10 10 Td ${'(Hello) Tj '.repeat(400)}ET`;
const shown = buildPdf([
  {
    xref: 'classic',
    objects: [
      { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
      { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
      { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]/Resources<</Font<</F1 5 0 R>>>>/Contents 4 0 R>>' },
      { number: 4, body: streamBody('', shownText) },
      { number: 5, body: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>' },
    ],
    trailer: '/Root 1 0 R',
  },
]).bytes;

// The limit a ResourceLimitError's message names, which is all that tells two processed-bytes refusals apart.
const namedLimit = (error: ResourceLimitError): string | undefined => /\((\d+) bytes\)/u.exec(error.message)?.[1];

// One entry of `call` that the budget of `options` over `listed` refuses, then the budget's two processed-bytes readings and the outcomes of a later entry that charges nothing and of one that extracts the page's text again.
const afterRefusal = (listed: LoadedDocument, options: BudgetOptions, call: () => void) => {
  const budget = createBudget([listed], options);
  const error = refusedBy(() => {
    budget.run(call);
  });
  const { limit, spent, remaining } = budget.processedBytes;
  let called = 0;
  const free = refusal(() => {
    budget.run(() => {
      called++;
    });
  });
  const charging = refusal(() => budget.run(() => extractText(listed, 0)));
  return { reason: error.reason, named: namedLimit(error), spent, runOut: spent > limit, noRoom: remaining === 0, free, called, charging };
};

// How a call ended: done, or the reason of the ResourceLimitError it threw and the limit that error names.
const refusedNaming = (run: () => void): string => {
  try {
    run();
    return 'done';
  } catch (error: unknown) {
    if (error instanceof ResourceLimitError) {
      return `${error.reason} ${String(namedLimit(error))}`;
    }
    throw error;
  }
};

// One entry of an outer budget of `outerLimit`, inside which a budget of `innerLimit` extracts the page's text and is refused, and then a budget of `nextLimit` extracts it again in the same entry. Returns the outer's processed-bytes readings at the inner refusal, how the next budget's extraction ended and whether the outer counted any of it, and the outcome of a later outer entry that extracts the text again.
const afterInnerRefusal = (outerLimit: number, innerLimit: number, nextLimit: number) => {
  const document = loadDocument(shown);
  const outer = createBudget([document], { maxProcessedBytes: outerLimit });
  const inEntry = outer.run(() => {
    const error = refusedBy(() => createBudget([document], { maxProcessedBytes: innerLimit }).run(() => extractText(document, 0)));
    const { limit, spent, remaining } = outer.processedBytes;
    const next = refusedNaming(() => createBudget([document], { maxProcessedBytes: nextLimit }).run(() => extractText(document, 0)));
    return { named: namedLimit(error), spent, runOut: spent > limit, noRoom: remaining === 0, next, nextCharged: outer.processedBytes.spent > spent };
  });
  return { ...inEntry, later: refusal(() => outer.run(() => extractText(document, 0))) };
};

describe('reading whether a budget has run out', () => {
  const extractCost = (() => {
    const document = loadDocument(shown);
    return spending(document, () => extractText(document, 0));
  })();
  // A cap of half the call's cost refuses at the first charge that passes it, which counts in full against the budget.
  const cap = Math.floor(extractCost / 2);
  const reached = (() => {
    const document = loadDocument(shown);
    const budget = createBudget([document]);
    refusedBy(() => budget.run(() => extractText(document, 0, { maxProcessedBytes: cap })));
    return budget.processedBytes.spent;
  })();
  const compareCost = (() => {
    const [a, b] = [loadDocument(shown), loadDocument(shown)];
    return spending(a, () => compareDocuments(a, b));
  })();
  // What an outer budget with no limit of its own has spent when a budget of `cap` entered inside its entry refuses the call.
  const reachedInner = (() => {
    const document = loadDocument(shown);
    const outer = createBudget([document]);
    outer.run(() => refusedBy(() => createBudget([document], { maxProcessedBytes: cap }).run(() => extractText(document, 0))));
    return outer.processedBytes.spent;
  })();

  it('measures a cap that refuses before the budget is reached, at a charge short of the whole call', () => {
    expect([cap < reached - 1, reached < extractCost]).toStrictEqual([true, true]);
  });

  it("reads spent > limit only when the budget's own limit has run out, whichever limit threw, and remaining === 0 at the limit, where only an entry that charges nothing still runs", () => {
    const capped = (document: LoadedDocument) => () => extractText(document, 0, { maxProcessedBytes: cap });
    const [a, b, atLimit, pastLimit] = [loadDocument(shown), loadDocument(shown), loadDocument(shown), loadDocument(shown)];
    expect([
      // The cap binds and the budget has room left.
      afterRefusal(a, { maxProcessedBytes: 4 * extractCost }, capped(a)),
      // No cap: the budget binds.
      afterRefusal(b, { maxProcessedBytes: extractCost - 1 }, () => extractText(b, 0)),
      // The cap binds, and its refused charge reaches the budget's limit exactly, or passes it by one byte.
      afterRefusal(atLimit, { maxProcessedBytes: reached }, capped(atLimit)),
      afterRefusal(pastLimit, { maxProcessedBytes: reached - 1 }, capped(pastLimit)),
    ]).toStrictEqual([
      { reason: 'max-processed-bytes', named: String(cap), spent: reached, runOut: false, noRoom: false, free: 'done', called: 1, charging: 'done' },
      {
        reason: 'max-processed-bytes',
        named: String(extractCost - 1),
        spent: extractCost,
        runOut: true,
        noRoom: true,
        free: 'ResourceLimitError max-processed-bytes',
        called: 0,
        charging: 'ResourceLimitError max-processed-bytes',
      },
      {
        reason: 'max-processed-bytes',
        named: String(cap),
        spent: reached,
        runOut: false,
        noRoom: true,
        free: 'done',
        called: 1,
        charging: 'ResourceLimitError max-processed-bytes',
      },
      {
        reason: 'max-processed-bytes',
        named: String(cap),
        spent: reached,
        runOut: true,
        noRoom: true,
        free: 'ResourceLimitError max-processed-bytes',
        called: 0,
        charging: 'ResourceLimitError max-processed-bytes',
      },
    ]);
  });

  it('measures an inner budget that refuses before the outer is reached, at a charge short of the whole call', () => {
    expect([cap < reachedInner - 1, reachedInner < extractCost]).toStrictEqual([true, true]);
  });

  it('reads the outer budget after an inner budget entered in its entry is refused, whose error names the inner limit even when the same charge ran the outer out', () => {
    const roomy = 4 * extractCost;
    const refused = 'ResourceLimitError max-processed-bytes';
    expect([
      // The inner binds and the outer has room left.
      afterInnerRefusal(roomy, cap, roomy),
      // The outer binds.
      afterInnerRefusal(extractCost - 1, roomy, roomy),
      // The inner binds, and its refused charge reaches the outer's limit exactly, or passes it by one byte.
      afterInnerRefusal(reachedInner, cap, roomy),
      afterInnerRefusal(reachedInner - 1, cap, roomy),
    ]).toStrictEqual([
      { named: String(cap), spent: reachedInner, runOut: false, noRoom: false, next: 'done', nextCharged: true, later: 'done' },
      {
        named: String(extractCost - 1),
        spent: extractCost,
        runOut: true,
        noRoom: true,
        next: `max-processed-bytes ${String(extractCost - 1)}`,
        nextCharged: false,
        later: refused,
      },
      // At the limit the outer refuses the next budget only after its first charge has counted against the outer.
      {
        named: String(cap),
        spent: reachedInner,
        runOut: false,
        noRoom: true,
        next: `max-processed-bytes ${String(reachedInner)}`,
        nextCharged: true,
        later: refused,
      },
      {
        named: String(cap),
        spent: reachedInner,
        runOut: true,
        noRoom: true,
        next: `max-processed-bytes ${String(reachedInner - 1)}`,
        nextCharged: false,
        later: refused,
      },
    ]);
  });

  it("throws the entry's budget's error on a tie with a call's own maxProcessedBytes, and an inner budget's on a tie with the entry's", () => {
    // Each budget lists a second document and spends the whole extraction of its page first, which leaves it `cap` of room under a limit of `extractCost + cap`.
    const tied = (call: (document: LoadedDocument) => void): string | undefined => {
      const [document, other] = [loadDocument(shown), loadDocument(shown)];
      const budget = createBudget([document, other], { maxProcessedBytes: extractCost + cap });
      budget.run(() => extractText(other, 0));
      return namedLimit(
        refusedBy(() => {
          budget.run(() => {
            call(document);
          });
        }),
      );
    };
    expect([
      tied(document => {
        extractText(document, 0, { maxProcessedBytes: cap });
      }),
      tied(document => {
        createBudget([document], { maxProcessedBytes: cap }).run(() => extractText(document, 0));
      }),
    ]).toStrictEqual([String(extractCost + cap), String(cap)]);
  });

  it('reads the same way for a call on a listed and an unlisted document, which runs under the smaller document limit inside the entry', () => {
    const ownLimit = Math.floor(compareCost / 2);
    const [a, b] = [loadDocument(shown), loadDocument(shown, { maxProcessedBytes: ownLimit, maxLoadProcessedBytes: compareCost })];
    const [c, d] = [loadDocument(shown), loadDocument(shown)];
    const { spent: ownSpent, ...own } = afterRefusal(a, {}, () => compareDocuments(a, b));
    expect([
      // The unlisted document's limit binds, and the budget has room left, though the refused charge counted against it in full.
      { ...own, passedOwn: ownSpent > ownLimit },
      // The budget binds.
      afterRefusal(c, { maxProcessedBytes: compareCost - 1 }, () => compareDocuments(c, d)),
    ]).toStrictEqual([
      { reason: 'max-processed-bytes', named: String(ownLimit), runOut: false, noRoom: false, free: 'done', called: 1, charging: 'done', passedOwn: true },
      {
        reason: 'max-processed-bytes',
        named: String(compareCost - 1),
        spent: compareCost,
        runOut: true,
        noRoom: true,
        free: 'ResourceLimitError max-processed-bytes',
        called: 0,
        charging: 'ResourceLimitError max-processed-bytes',
      },
    ]);
  });
});

const streamed = (saved: SavedPdf): StreamedSavedPdf => {
  if (saved.kind !== 'streamed') {
    throw new Error('expected a streamed save');
  }
  return saved;
};

describe('budgets and streamed saves', () => {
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

  it('charges a synchronous read made inside an entry of a budget on the document to the budget, and a read after it to its own budget', () => {
    const { document, saved } = converted();
    const whole = saved.toBytes();
    const cost = spending(document, () => {
      saved.toBytes();
    });
    expect(createBudget([document], { maxProcessedBytes: cost }).run(() => saved.toBytes())).toStrictEqual(whole);
    const reads = [() => saved.toBytes(), () => saved.chunks, () => saved.byteLength, () => saved.measureByteLength()];
    expect(reads.map(read => createBudget([document], { maxProcessedBytes: cost - 1 }).run(() => outcomeOf(read)))).toStrictEqual(
      Array.from(reads, () => 'max-processed-bytes'),
    );
    expect(saved.toBytes()).toStrictEqual(whole);
  });

  it('charges a synchronous read in a later entry, after an await, to the same budget', async () => {
    const { document, saved } = converted();
    const cost = spending(document, () => {
      saved.toBytes();
    });
    const later = async (maxProcessedBytes: number): Promise<Array<string>> => {
      const budget = createBudget([document], { maxProcessedBytes });
      const first = outcomeOf(() => budget.run(() => saved.toBytes()));
      await Promise.resolve();
      return [first, outcomeOf(() => budget.run(() => saved.toBytes()))];
    };
    expect([await later(2 * cost), await later(2 * cost - 1)]).toStrictEqual([
      ['done', 'done'],
      ['done', 'max-processed-bytes'],
    ]);
  });

  it('charges the declared bytes of a converted image again for each read inside one entry', () => {
    const { document, saved } = converted();
    const twice = (maxImageBytes: number): Array<string> =>
      createBudget([document], { maxImageBytes }).run(() => [outcomeOf(() => saved.toBytes()), outcomeOf(() => saved.toBytes())]);
    expect([twice(2 * declared), twice(2 * declared - 1)]).toStrictEqual([
      ['done', 'done'],
      ['done', 'max-image-bytes'],
    ]);
  });

  it('caps a larger image limit at the document limit', () => {
    const { document, saved } = converted(declared);
    expect(
      createBudget([document], { maxImageBytes: 10 * declared }).run(() => [outcomeOf(() => saved.toBytes()), outcomeOf(() => saved.toBytes())]),
    ).toStrictEqual(['done', 'max-image-bytes']);
  });

  // Reads the save once in an entry inside another budget's entry with this image limit.
  const nested = (maxImageBytes: number): string => {
    const { document, saved } = converted();
    return refusal(() => {
      void createBudget([document], { maxImageBytes }).run(() => createBudget([document], {}).run(() => saved.toBytes()));
    });
  };

  it('charges the image bytes of a budget entered inside an entry of another to the outer, at its limit and one byte under it', () => {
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

describe('budgets and declared image sizes', () => {
  // An 8 by 8 RGB image, which declares 192 decoded bytes.
  const side = 8;
  const created = createDocument();
  const image = created.image({ width: side, height: side, colorSpace: 'DeviceRGB', bitsPerComponent: 8, samples: new Uint8Array(side * side * 3).fill(0x80) });
  created.addPage({ mediaBox: rect(pt(0), pt(0), pt(side), pt(side)) }).draw(content => {
    content.image(image, [side, 0, 0, side, 0, 0]);
  });
  const source = created.save().toBytes();
  const options = { sourceRgbProfile: srgbBytes, outputProfile: fograBytes, outputIntent: { outputConditionIdentifier: 'FOGRA28' }, pdfx: false } as const;

  // An inner budget too small for the image refuses its conversion, and the outer then converts another copy.
  const afterRefusal = (maxImageBytes: number): Array<string> => {
    const refused = loadDocument(source);
    const other = loadDocument(source);
    return createBudget([refused, other], { maxImageBytes }).run(() => [
      refusal(() => {
        createBudget([refused], { maxImageBytes: 100 }).run(() => convertToCmyk(refused, options));
      }),
      refusal(() => {
        convertToCmyk(other, options);
      }),
    ]);
  };

  it('refuses only image work in a budget whose image bytes a refused conversion ran out, not a later call that converts no image', () => {
    const document = loadDocument(source);
    const outcomes = createBudget([document], { maxImageBytes: 100 }).run(() => [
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

  it('runs later entries after an image refusal, refusing only their image work', () => {
    const document = loadDocument(source);
    const budget = createBudget([document], { maxImageBytes: 100 });
    const outcomes = [
      refusal(() => {
        budget.run(() => convertToCmyk(document, options));
      }),
      refusal(() => {
        budget.run(() => extractText(document, 0));
      }),
      refusal(() => {
        budget.run(() => document.decodeStream(contentsOf(document)));
      }),
      refusal(() => {
        budget.run(() => convertToCmyk(document, options));
      }),
    ];
    expect([outcomes, budget.imageBytes]).toStrictEqual([
      ['ResourceLimitError max-image-bytes', 'done', 'done', 'ResourceLimitError max-image-bytes'],
      { limit: 100, spent: 102, remaining: 0 },
    ]);
  });

  it('counts a declared size an inner budget refuses one byte past the inner limit against the outer, not in full', () => {
    // The refusal leaves 101 on the outer, so the second conversion's 192 fit in 293 and not in 292.
    expect([afterRefusal(293), afterRefusal(292)]).toStrictEqual([
      ['ResourceLimitError max-image-bytes', 'done'],
      ['ResourceLimitError max-image-bytes', 'ResourceLimitError max-image-bytes'],
    ]);
  });
});
