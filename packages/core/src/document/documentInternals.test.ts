import type { LoadedDocument } from './loadDocument.ts';

import { describe, expect, it } from 'vitest';

import fograBytes from '../../../../tests/fixtures/icc/fogra28l.icc?icc-bytes';
import srgbBytes from '../../../../tests/fixtures/icc/sRGB.icm?icc-bytes';
import { convertToCmyk } from '../colorConvert/convertToCmyk.ts';
import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { deflateZlib } from '../flate/deflate.ts';
import { listColorants } from '../inspect/colorants/listColorants.ts';
import { listFonts } from '../inspect/fonts/listFonts.ts';
import { walkPaints } from '../inspect/paints/walkPaints.ts';
import { extractText } from '../inspect/text/extractText.ts';
import { pt } from '../length/length.ts';
import { pdfReference } from '../object/pdfObject.ts';
import { currentMeter } from '../operation/operation.ts';
import { buildPdf, latin1Bytes, latin1Text, streamBody } from '../testing/pdfBuilder.ts';

import { createBudget } from './budget.ts';
import { loadDocument } from './loadDocument.ts';
import { createDocument } from './pdfDocument.ts';
import { rect } from './rect.ts';

// How a call ended: done, or the reason of the budget error it threw.
const outcomeOf = (run: () => void): string => {
  try {
    run();
    return 'done';
  } catch (error: unknown) {
    return error instanceof ResourceLimitError ? error.reason : String(error);
  }
};

const flated = (text: string): string => latin1Text(deflateZlib(latin1Bytes(text)));

// A page that fills and strokes 2,000 paths of distinct lengths in a Separation, shows text in Helvetica, and a stream no call reads, which a callback reads.
const content = `/S cs 1 sc ${Array.from({ length: 2000 }, (_, index) => `${String(index)} 0 m ${String(index)} 1 l B\n`).join('')}BT /F1 10 Tf (Budget) Tj ET`;
const bytes = buildPdf([
  {
    xref: 'classic',
    objects: [
      { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
      { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
      {
        number: 3,
        body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]/Resources<</ColorSpace<</S[/Separation/Spot/DeviceGray 6 0 R]>>/Font<</F1 7 0 R>>>>/Contents 4 0 R>>',
      },
      { number: 4, body: streamBody('/Filter/FlateDecode', flated(content)) },
      { number: 5, body: streamBody('/Filter/FlateDecode', flated('0 0 m 1 1 l S\n'.repeat(4000))) },
      { number: 6, body: streamBody('/FunctionType 4/Domain[0 1]/Range[0 1]', '{ 1 exch sub }') },
      { number: 7, body: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>' },
    ],
    trailer: '/Root 1 0 R',
  },
]).bytes;

const unread = pdfReference(5, 0);

// With no parsed-object cache every run parses and decodes afresh, so each run on a fresh document costs the same.
const load = (maxProcessedBytes?: number): LoadedDocument =>
  loadDocument(bytes, maxProcessedBytes === undefined ? { parsedObjectCacheBytes: 0 } : { parsedObjectCacheBytes: 0, maxProcessedBytes });

interface CapOptions {
  readonly maxProcessedBytes?: number;
}

const calls = {
  walkPaints: (document: LoadedDocument, options: CapOptions) => walkPaints(document, 0, () => undefined, options),
  extractText: (document: LoadedDocument, options: CapOptions) => extractText(document, 0, options),
  listFonts: (document: LoadedDocument, options: CapOptions) => listFonts(document, options),
  listColorants: (document: LoadedDocument, options: CapOptions) => listColorants(document, options),
} as const;

// The bytes a run of `call` charges on a fresh document, measured inside a scope it does not reach.
const costOf = (run: (document: LoadedDocument) => void): number => {
  const document = load();
  return createBudget([document], {}).run(() => {
    run(document);
    return currentMeter().used;
  });
};

describe('a processed-bytes cap on one inspection call', () => {
  for (const [name, call] of Object.entries(calls)) {
    const cost = costOf(document => call(document, {}));

    it(`lets ${name} process exactly its cap and refuses it one byte less, on a document whose own limit allows both`, () => {
      expect([outcomeOf(() => call(load(), { maxProcessedBytes: cost })), outcomeOf(() => call(load(), { maxProcessedBytes: cost - 1 }))]).toStrictEqual([
        'done',
        'max-processed-bytes',
      ]);
      expect(call(load(), { maxProcessedBytes: cost })).toStrictEqual(call(load(), {}));
    });

    it(`never lets a cap on ${name} raise the document's own limit`, () => {
      expect([
        outcomeOf(() => call(load(cost), { maxProcessedBytes: 10 * cost })),
        outcomeOf(() => call(load(cost - 1), { maxProcessedBytes: 10 * cost })),
      ]).toStrictEqual(['done', 'max-processed-bytes']);
    });

    it(`caps ${name} inside a budget scope at the limit and one byte under it, charging the scope exactly what the call spent`, () => {
      const scoped = (maxProcessedBytes: number): ReadonlyArray<string | number> => {
        const document = load();
        return createBudget([document], { maxProcessedBytes: 10 * cost }).run(() => [
          outcomeOf(() => call(document, { maxProcessedBytes })),
          currentMeter().used,
        ]);
      };
      const [refused] = scoped(cost - 1);
      expect([scoped(cost), refused]).toStrictEqual([['done', cost], 'max-processed-bytes']);
    });

    it(`bounds a larger cap on ${name} by what the enclosing scope has left`, () => {
      const scoped = (maxProcessedBytes: number): string => {
        const document = load();
        return createBudget([document], { maxProcessedBytes }).run(() => outcomeOf(() => call(document, { maxProcessedBytes: 10 * cost })));
      };
      expect([scoped(cost), scoped(cost - 1)]).toStrictEqual(['done', 'max-processed-bytes']);
    });

    it(`accepts a cap of 0 on ${name}, which refuses the call at its first charge, and refuses a cap of -1 as invalid`, () => {
      expect([outcomeOf(() => call(load(), { maxProcessedBytes: 0 })), outcomeOf(() => call(load(), { maxProcessedBytes: -0 }))]).toStrictEqual([
        'max-processed-bytes',
        'max-processed-bytes',
      ]);
      expect(() => call(load(), { maxProcessedBytes: -1 })).toThrow(InvalidArgumentError);
      expect(() => call(load(), { maxProcessedBytes: -1 })).toThrow(/maxProcessedBytes/);
    });

    it(`refuses a cap on ${name} that is not a non-negative safe integer, and reads null as no cap`, () => {
      for (const value of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1, '10']) {
        const options: CapOptions = {};
        Reflect.set(options, 'maxProcessedBytes', value);
        expect(() => call(load(), options)).toThrow(InvalidArgumentError);
        expect(() => call(load(), options)).toThrow(/maxProcessedBytes/);
      }
      const unset: CapOptions = {};
      Reflect.set(unset, 'maxProcessedBytes', null);
      expect([outcomeOf(() => call(load(cost), unset)), outcomeOf(() => call(load(cost - 1), unset))]).toStrictEqual(['done', 'max-processed-bytes']);
    });
  }
});

// Walks the page with this cap, or with none, reading through `read` once from the first paint's callback.
const walkReading =
  (read: (document: LoadedDocument) => void) =>
  (document: LoadedDocument, maxProcessedBytes?: number): void => {
    let first = true;
    const visit = (): undefined => {
      if (first) {
        first = false;
        read(document);
      }
      return undefined;
    };
    walkPaints(document, 0, visit, maxProcessedBytes === undefined ? {} : { maxProcessedBytes });
  };

describe('a processed-bytes cap on a paint walk', () => {
  const walkCost = costOf(document => calls.walkPaints(document, {}));

  // The walk with that read costs more than the walk alone; capped at its cost it succeeds, and one byte under it, or at the walk's own cost, it runs out.
  const capped = (walk: (document: LoadedDocument, maxProcessedBytes?: number) => void): ReadonlyArray<boolean | string> => {
    const cost = costOf(document => {
      walk(document);
    });
    return [
      cost > walkCost,
      ...[cost, cost - 1, walkCost].map(cap =>
        outcomeOf(() => {
          walk(load(), cap);
        }),
      ),
    ];
  };

  it("counts the callback's own reads of the document against the walk's cap", () => {
    const direct = walkReading(document => {
      document.decodeStream(unread);
    });
    expect(capped(direct)).toStrictEqual([true, 'done', 'max-processed-bytes', 'max-processed-bytes']);
  });

  it("counts a read of the document from a callback of a call on another document against the walk's cap", () => {
    const blank = createDocument();
    blank.addPage({ mediaBox: rect(pt(0), pt(0), pt(10), pt(10)) });
    const other = loadDocument(blank.save().toBytes());
    const hop = walkReading(document => {
      other.page(0).appendContent(() => {
        document.decodeStream(unread);
      });
    });
    expect(capped(hop)).toStrictEqual([true, 'done', 'max-processed-bytes', 'max-processed-bytes']);
  });

  it("pools a read from a call on another document with the walk under any cap, though without one the read has the document's limit of its own", () => {
    const blank = createDocument();
    blank.addPage({ mediaBox: rect(pt(0), pt(0), pt(10), pt(10)) });
    const other = loadDocument(blank.save().toBytes());
    const hop = walkReading(document => {
      other.page(0).appendContent(() => {
        document.decodeStream(unread);
      });
    });
    // The walk and the read together, as a scope on the document counts them.
    const pooled = costOf(document => {
      hop(document);
    });
    const outcomes = [
      [pooled - 1, undefined],
      [pooled - 1, Number.MAX_SAFE_INTEGER],
      [pooled, Number.MAX_SAFE_INTEGER],
    ].map(([limit, cap]) =>
      outcomeOf(() => {
        hop(load(limit), cap);
      }),
    );
    expect(outcomes).toStrictEqual(['done', 'max-processed-bytes', 'done']);
  });

  it("counts a read of the document's streamed save from the callback against the walk's cap", () => {
    // A flat RGB image, whose conversion a streamed save generates again on every read.
    const side = 64;
    const created = createDocument();
    const image = created.image({
      width: side,
      height: side,
      colorSpace: 'DeviceRGB',
      bitsPerComponent: 8,
      samples: new Uint8Array(side * side * 3).fill(0x80),
    });
    created.addPage({ mediaBox: rect(pt(0), pt(0), pt(side), pt(side)) }).draw(page => {
      page.image(image, [side, 0, 0, side, 0, 0]);
    });
    const source = created.save().toBytes();
    const converted = () => {
      const document = loadDocument(source, { parsedObjectCacheBytes: 0 });
      convertToCmyk(document, { sourceRgbProfile: srgbBytes, outputProfile: fograBytes, outputIntent: { outputConditionIdentifier: 'FOGRA28' }, pdfx: false });
      return { document, saved: document.save() };
    };
    // The outcome of a walk with this cap, or with none, that reads the save once from each paint's callback when `reading`, and the bytes it charged to a scope around it.
    const walked = (maxProcessedBytes: number | undefined, reading: boolean): { readonly outcome: string; readonly used: number } => {
      const { document, saved } = converted();
      const visit = (): undefined => {
        if (reading) {
          saved.toBytes();
        }
        return undefined;
      };
      return createBudget([document], {}).run(() => ({
        outcome: outcomeOf(() => walkPaints(document, 0, visit, maxProcessedBytes === undefined ? {} : { maxProcessedBytes })),
        used: currentMeter().used,
      }));
    };
    const alone = walked(undefined, false).used;
    const withRead = walked(undefined, true).used;
    expect([withRead > alone, walked(withRead, true), walked(withRead - 1, true).outcome, walked(alone, true).outcome]).toStrictEqual([
      true,
      { outcome: 'done', used: withRead },
      'max-processed-bytes',
      'max-processed-bytes',
    ]);
  });
});

// Extracts the text with this cap, or with none, from the first paint's callback of an uncapped walk, and returns how the extraction and the walk ended and the bytes the extraction charged to the walk.
const inWalk = (maxProcessedBytes?: number) => {
  const document = load();
  let inner = 'not run';
  let charged = 0;
  let first = true;
  const walk = outcomeOf(() =>
    walkPaints(document, 0, () => {
      if (first) {
        first = false;
        const before = currentMeter().used;
        inner = outcomeOf(() => extractText(document, 0, maxProcessedBytes === undefined ? {} : { maxProcessedBytes }));
        charged = currentMeter().used - before;
      }
      return undefined;
    }),
  );
  return { inner, walk, charged };
};

// A paint callback that runs `work` once, from the first paint.
const firstPaint = (work: () => void) => {
  let first = true;
  return (): undefined => {
    if (first) {
      first = false;
      work();
    }
    return undefined;
  };
};

// A loaded document of one blank page, whose `appendContent` callback can read another document.
const blankDocument = (): LoadedDocument => {
  const blank = createDocument();
  blank.addPage({ mediaBox: rect(pt(0), pt(0), pt(10), pt(10)) });
  return loadDocument(blank.save().toBytes());
};

const stop = (): undefined => {
  throw new RangeError('stop');
};

// Refuses a capped extraction on the document and throws from a capped walk's callback, catching both.
const endEarly = (document: LoadedDocument): ReadonlyArray<string> => [
  outcomeOf(() => extractText(document, 0, { maxProcessedBytes: 1 })),
  outcomeOf(() => walkPaints(document, 0, stop, { maxProcessedBytes: Number.MAX_SAFE_INTEGER })),
];

// The same walk without a cap; the extraction refused at its first charge did no work, so it has no counterpart. A walk that reaches its first paint changes what the next calls on the document parse, cap or no cap, so later calls are compared with a document that ran it.
const uncappedHistory = (document: LoadedDocument): void => {
  outcomeOf(() => walkPaints(document, 0, stop));
};

// The bytes `run` charges after the uncapped history, measured inside a scope it does not reach.
const costAfterHistory = (run: (document: LoadedDocument) => void): number => {
  const document = load();
  uncappedHistory(document);
  return createBudget([document], {}).run(() => {
    run(document);
    return currentMeter().used;
  });
};

// A walk with this cap, or with none, that reads the document through another document's `appendContent` from its first paint's callback.
const hop = (document: LoadedDocument, maxProcessedBytes?: number): void => {
  const other = blankDocument();
  const visit = firstPaint(() => {
    other.page(0).appendContent(() => {
      document.decodeStream(unread);
    });
  });
  walkPaints(document, 0, visit, maxProcessedBytes === undefined ? {} : { maxProcessedBytes });
};

// The bytes the walk of `hop` charges itself after the uncapped history: what a scope counts for the walk and the read, less the read, which outside a scope runs under budgets of its own.
const hopWalkCost = (): number => {
  const document = load();
  uncappedHistory(document);
  const other = blankDocument();
  return createBudget([document], {}).run(() => {
    let read = 0;
    const visit = firstPaint(() => {
      const before = currentMeter().used;
      other.page(0).appendContent(() => {
        document.decodeStream(unread);
      });
      read = currentMeter().used - before;
    });
    walkPaints(document, 0, visit);
    return currentMeter().used - read;
  });
};

const extract = (document: LoadedDocument, maxProcessedBytes?: number): void => {
  extractText(document, 0, maxProcessedBytes === undefined ? {} : { maxProcessedBytes });
};

describe('a document after a capped call on it ended early', () => {
  const endedEarly = ['max-processed-bytes', String(new RangeError('stop'))];
  // Each later call, with the document limit it needs without a cap.
  const later = [
    ['extractText', extract, () => costAfterHistory(extract)],
    ['a walk that reads the document from a call on another document', hop, hopWalkCost],
  ] as const;

  for (const [name, call, limitOf] of later) {
    // How the early ends went, and how `call` ends after them on a document of this limit with this cap, or with none.
    const after = (documentLimit: number | undefined, maxProcessedBytes?: number): ReadonlyArray<string> => {
      const document = load(documentLimit);
      return [
        ...endEarly(document),
        outcomeOf(() => {
          call(document, maxProcessedBytes);
        }),
      ];
    };

    it(`runs ${name} afterwards, uncapped and capped, at the limit and one byte under it, charging what it charges after the same calls without a cap`, () => {
      const limit = limitOf();
      const cost = costAfterHistory(document => {
        call(document);
      });
      const charged = (() => {
        const document = load();
        endEarly(document);
        return createBudget([document], {}).run(() => {
          call(document);
          return currentMeter().used;
        });
      })();
      expect([after(limit), after(limit - 1), after(undefined, cost), after(undefined, cost - 1), charged]).toStrictEqual([
        [...endedEarly, 'done'],
        [...endedEarly, 'max-processed-bytes'],
        [...endedEarly, 'done'],
        [...endedEarly, 'max-processed-bytes'],
        cost,
      ]);
    });
  }
});

describe('a processed-bytes cap and work on another document', () => {
  it("leaves the work a capped walk's callback does on another document, capped or not, off the walk's cap", () => {
    const walkCost = costOf(document => calls.walkPaints(document, {}));
    const textCost = costOf(document => calls.extractText(document, {}));
    const fresh = extractText(load(), 0);
    // How a walk capped at its own cost ends when its first paint's callback extracts the text of another document with this cap, or with none, and the text extracted.
    const run = (maxProcessedBytes?: number) => {
      const document = load();
      const other = load();
      let inner = 'not run';
      let text: unknown;
      const visit = firstPaint(() => {
        inner = outcomeOf(() => {
          text = extractText(other, 0, maxProcessedBytes === undefined ? {} : { maxProcessedBytes });
        });
      });
      return { walk: outcomeOf(() => walkPaints(document, 0, visit, { maxProcessedBytes: walkCost })), inner, text };
    };
    expect([run(), run(textCost), run(textCost - 1)]).toStrictEqual([
      { walk: 'done', inner: 'done', text: fresh },
      { walk: 'done', inner: 'done', text: fresh },
      { walk: 'done', inner: 'max-processed-bytes', text: undefined },
    ]);
  });
});

// A walk with this cap, or with none, whose first paint's callback runs a walk with the largest cap, whose first paint's callback reads the document through another document's `appendContent` when `reading`.
const nestedWalks = (document: LoadedDocument, outerCap: number | undefined, reading: boolean): void => {
  const other = blankDocument();
  const read = firstPaint(() => {
    if (reading) {
      other.page(0).appendContent(() => {
        document.decodeStream(unread);
      });
    }
  });
  const inner = firstPaint(() => {
    walkPaints(document, 0, read, { maxProcessedBytes: Number.MAX_SAFE_INTEGER });
  });
  walkPaints(document, 0, inner, outerCap === undefined ? {} : { maxProcessedBytes: outerCap });
};

describe('a processed-bytes cap on a call made inside another call on the document', () => {
  it('caps the inner call at the limit and one byte under it, charging the outer call what it spent, while the outer call goes on', () => {
    const { charged } = inWalk();
    expect([inWalk(charged), inWalk(charged - 1).inner, inWalk(charged - 1).walk]).toStrictEqual([
      { inner: 'done', walk: 'done', charged },
      'max-processed-bytes',
      'done',
    ]);
  });

  it("bounds a larger cap on the inner call by what the outer call's cap has left, at the limit and one byte under it", () => {
    const { charged } = inWalk();
    // How the inner extraction, capped at ten times its cost, and the walk end with the walk capped at `walkCap`, or uncapped, and what the walk had charged when the extraction started.
    const nested = (walkCap?: number) => {
      const document = load();
      let inner = 'not run';
      let before = 0;
      let first = true;
      const visit = (): undefined => {
        if (first) {
          first = false;
          before = currentMeter().used;
          inner = outcomeOf(() => extractText(document, 0, { maxProcessedBytes: 10 * charged }));
        }
        return undefined;
      };
      const walk = outcomeOf(() => walkPaints(document, 0, visit, walkCap === undefined ? {} : { maxProcessedBytes: walkCap }));
      return { inner, walk, before };
    };
    const { before } = nested();
    expect([nested(before + charged), nested(before + charged - 1)]).toStrictEqual([
      { inner: 'done', walk: 'max-processed-bytes', before },
      { inner: 'max-processed-bytes', walk: 'max-processed-bytes', before },
    ]);
  });

  it('counts a read of the document from a call on another document, made inside two nested capped walks, against the outer cap, at the limit and one byte under it', () => {
    const total = costOf(document => {
      nestedWalks(document, undefined, true);
    });
    // The read starts an operation of its own on the document, so only the caps it reaches count it; the walks alone stay under one byte less than the total.
    const walksAlone = costOf(document => {
      nestedWalks(document, undefined, false);
    });
    expect([
      walksAlone < total - 1,
      outcomeOf(() => {
        nestedWalks(load(), total, true);
      }),
      outcomeOf(() => {
        nestedWalks(load(), total - 1, true);
      }),
    ]).toStrictEqual([true, 'done', 'max-processed-bytes']);
  });
});

describe('a processed-bytes cap and image work', () => {
  // A flat RGB image of 64 by 64 samples, which declares 12,288 decoded bytes.
  const side = 64;
  const declared = side * side * 3;
  const created = createDocument();
  const image = created.image({ width: side, height: side, colorSpace: 'DeviceRGB', bitsPerComponent: 8, samples: new Uint8Array(declared).fill(0x80) });
  created.addPage({ mediaBox: rect(pt(0), pt(0), pt(side), pt(side)) }).draw(page => {
    page.image(image, [side, 0, 0, side, 0, 0]);
  });
  const source = created.save().toBytes();
  const options = { sourceRgbProfile: srgbBytes, outputProfile: fograBytes, outputIntent: { outputConditionIdentifier: 'FOGRA28' }, pdfx: false } as const;

  // Walks a document whose image limit is the image's declared size, running `work` once from the first paint's callback, with no cap and with the largest cap.
  const walked = (work: (document: LoadedDocument) => void): ReadonlyArray<string> =>
    [{}, { maxProcessedBytes: Number.MAX_SAFE_INTEGER }].map(cap => {
      const document = loadDocument(source, { parsedObjectCacheBytes: 0, maxImageBytes: declared });
      let first = true;
      const visit = (): undefined => {
        if (first) {
          first = false;
          work(document);
        }
        return undefined;
      };
      return outcomeOf(() => walkPaints(document, 0, visit, cap));
    });

  it('leaves the image budget of each read of a streamed save made from a callback as it is without a cap', () => {
    expect(
      walked(document => {
        convertToCmyk(document, options);
        const saved = document.save();
        saved.toBytes();
        saved.toBytes();
      }),
    ).toStrictEqual(['done', 'done']);
  });

  it('lets a call on the document made from a callback share the images the call has already charged, as it does without a cap', () => {
    expect(
      walked(document => {
        convertToCmyk(document, options);
        document.save();
      }),
    ).toStrictEqual(['done', 'done']);
  });

  it('lets a capped call made from a callback of an uncapped call share the images the uncapped call has already charged', () => {
    // The image limit is the image's declared size, so a save from the inner walk's callback that charged the converted image again would be refused.
    const outcomes = [{}, { maxProcessedBytes: Number.MAX_SAFE_INTEGER }].map(cap => {
      const document = loadDocument(source, { parsedObjectCacheBytes: 0, maxImageBytes: declared });
      let inner = 'not run';
      const visit = firstPaint(() => {
        convertToCmyk(document, options);
        inner = outcomeOf(() =>
          walkPaints(
            document,
            0,
            firstPaint(() => {
              document.save();
            }),
            cap,
          ),
        );
      });
      return { walk: outcomeOf(() => walkPaints(document, 0, visit)), inner };
    });
    expect(outcomes).toStrictEqual([
      { walk: 'done', inner: 'done' },
      { walk: 'done', inner: 'done' },
    ]);
  });

  // How a conversion and then `call` with the largest cap end in a scope of `limits`, and what the call charged to the scope.
  const afterConversion = (call: (typeof calls)[keyof typeof calls], limits: { readonly maxProcessedBytes?: number; readonly maxImageBytes?: number }) => {
    const document = loadDocument(source, { parsedObjectCacheBytes: 0 });
    return createBudget([document], limits).run(() => {
      const first = outcomeOf(() => {
        convertToCmyk(document, options);
      });
      const before = currentMeter().used;
      const capped = outcomeOf(() => call(document, { maxProcessedBytes: Number.MAX_SAFE_INTEGER }));
      return { first, capped, charged: currentMeter().used - before };
    });
  };

  for (const [name, call] of Object.entries(calls)) {
    it(`refuses a capped ${name} before it starts in a scope whose processed bytes ran out, and runs it in one whose image bytes ran out`, () => {
      const { charged } = afterConversion(call, { maxImageBytes: declared - 1 });
      expect([charged > 0, afterConversion(call, { maxProcessedBytes: 1 }), afterConversion(call, { maxImageBytes: declared - 1 })]).toStrictEqual([
        true,
        { first: 'max-processed-bytes', capped: 'max-processed-bytes', charged: 0 },
        { first: 'max-image-bytes', capped: 'done', charged },
      ]);
    });
  }

  it('refuses a save from a callback again after the image size it declares was refused in the same call, with or without a cap', () => {
    const outcomes = [{}, { maxProcessedBytes: Number.MAX_SAFE_INTEGER }].map(cap => {
      const document = loadDocument(source, { parsedObjectCacheBytes: 0 });
      convertToCmyk(document, options);
      const saves: Array<string> = [];
      let first = true;
      const visit = (): undefined => {
        if (first) {
          first = false;
          for (const _attempt of [1, 2]) {
            saves.push(
              outcomeOf(() => {
                document.save();
              }),
            );
          }
        }
        return undefined;
      };
      return createBudget([document], { maxImageBytes: declared - 1 }).run(() => ({ walk: outcomeOf(() => walkPaints(document, 0, visit, cap)), saves }));
    });
    const refusedTwice = { walk: 'done', saves: ['max-image-bytes', 'max-image-bytes'] };
    expect(outcomes).toStrictEqual([refusedTwice, refusedTwice]);
  });
});

describe('options a caller without type checking passes', () => {
  it('refuses a document loadDocument did not return before reading null options, as without the option', () => {
    const copy = { ...load() };
    const calls = [
      // @ts-expect-error -- options must be an object
      () => walkPaints(copy, 0, () => undefined, null),
      // @ts-expect-error -- options must be an object
      () => extractText(copy, 0, null),
      // @ts-expect-error -- options must be an object
      () => listFonts(copy, null),
      // @ts-expect-error -- options must be an object
      () => listColorants(copy, null),
    ];
    for (const call of calls) {
      expect(call).toThrow(InvalidArgumentError);
    }
  });
});

// The content of a page that fills 2,000 paths in Separation S`index` and shows text in font F`index`.
const pageContent = (index: number): string =>
  `/S${String(index)} cs 1 sc ${Array.from({ length: 2000 }, (_, path) => `${String(path)} 0 m ${String(path)} 1 l f\n`).join('')}BT /F${String(index)} 10 Tf (Page) Tj ET`;

describe('a processed-bytes cap across the pages of one call', () => {
  // Two pages that each fill 2,000 paths in a Separation of their own and show text in a font of their own.
  const twoPages = buildPdf([
    {
      xref: 'classic',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
        { number: 2, body: '<</Type/Pages/Kids[3 0 R 4 0 R]/Count 2>>' },
        ...[3, 4].map(number => ({
          number,
          body: `<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]/Resources<</ColorSpace<</S${String(number)}[/Separation/Spot${String(number)}/DeviceGray 7 0 R]>>/Font<</F${String(number)} ${String(number + 5)} 0 R>>>>/Contents ${String(number + 2)} 0 R>>`,
        })),
        { number: 5, body: streamBody('/Filter/FlateDecode', flated(pageContent(3))) },
        { number: 6, body: streamBody('/Filter/FlateDecode', flated(pageContent(4))) },
        { number: 7, body: streamBody('/FunctionType 4/Domain[0 1]/Range[0 1]', '{ 1 exch sub }') },
        { number: 8, body: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>' },
        { number: 9, body: '<</Type/Font/Subtype/Type1/BaseFont/Courier>>' },
      ],
      trailer: '/Root 1 0 R',
    },
  ]).bytes;
  const loadTwo = (): LoadedDocument => loadDocument(twoPages, { parsedObjectCacheBytes: 0 });
  const costIn = (run: (document: LoadedDocument) => void): number => {
    const document = loadTwo();
    return createBudget([document], {}).run(() => {
      run(document);
      return currentMeter().used;
    });
  };

  for (const [name, call] of [
    ['listFonts', (document: LoadedDocument, options: CapOptions) => listFonts(document, options)],
    ['listColorants', (document: LoadedDocument, options: CapOptions) => listColorants(document, options)],
  ] as const) {
    it(`caps ${name} over both pages rather than on each, at the limit and one byte under it`, () => {
      const cost = costIn(document => call(document, {}));
      // Reading either page's colorants alone costs less than one byte under the whole call, so with pages this alike a cap that applied to each page would let the call pass there.
      const pageCosts = [[0], [1]].map(pages => costIn(document => listColorants(document, { pages })));
      expect([
        pageCosts.every(pageCost => pageCost < cost - 1),
        outcomeOf(() => call(loadTwo(), { maxProcessedBytes: cost })),
        outcomeOf(() => call(loadTwo(), { maxProcessedBytes: cost - 1 })),
      ]).toStrictEqual([true, 'done', 'max-processed-bytes']);
    });
  }
});

describe('a processed-bytes cap and clip tests', () => {
  // A page that shows text after `end` on a path of four Bézier curves approximating a circle of radius 300, which flattening turns into many edges: `W n` clips to the path and `n` discards it.
  const k = 0.5523 * 300;
  const circle = [
    '306 96 m',
    `${String(306 + k)} 96 606 ${String(396 - k)} 606 396 c`,
    `606 ${String(396 + k)} ${String(306 + k)} 696 306 696 c`,
    `${String(306 - k)} 696 6 ${String(396 + k)} 6 396 c`,
    `6 ${String(396 - k)} ${String(306 - k)} 96 306 96 c h`,
  ].join(' ');
  const clipped = (end: string): LoadedDocument =>
    loadDocument(
      buildPdf([
        {
          xref: 'classic',
          objects: [
            { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
            { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
            { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]/Resources<</Font<</F1 5 0 R>>>>/Contents 4 0 R>>' },
            { number: 4, body: streamBody('', `${circle} ${end} BT /F1 10 Tf 250 396 Td (Budget clip) Tj ET`) },
            { number: 5, body: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>' },
          ],
          trailer: '/Root 1 0 R',
        },
      ]).bytes,
      { parsedObjectCacheBytes: 0 },
    );
  const costIn = (end: string): number => {
    const document = clipped(end);
    return createBudget([document], {}).run(() => {
      extractText(document, 0);
      return currentMeter().used;
    });
  };

  it('counts the clip tests of extractText against its cap, at the limit and one byte under it', () => {
    const cost = costIn('W n');
    // The clip tests cost more than the rest of the call, which reads the same path unclipped, so a cap that left them out would let the call pass one byte under its cost.
    expect([
      2 * costIn('n') < cost,
      outcomeOf(() => extractText(clipped('W n'), 0, { maxProcessedBytes: cost })),
      outcomeOf(() => extractText(clipped('W n'), 0, { maxProcessedBytes: cost - 1 })),
    ]).toStrictEqual([true, 'done', 'max-processed-bytes']);
    expect(extractText(clipped('W n'), 0, { maxProcessedBytes: cost })).toStrictEqual(extractText(clipped('W n'), 0));
  });
});
