import type { LoadedDocument } from '../document/loadDocument.ts';
import type { LoadedPage } from '../document/loadedPage.ts';
import type { CMapProvider } from '../font/cmap/cmapProvider.ts';
import type { PdfDictionaryEntries } from '../object/pdfObject.ts';
import type { PdfObject } from '../object/publicObject.ts';
import type { SavedPdf, StreamedSavedPdf } from '../write/savedPdf.ts';
import type { OperationLimits } from './operation.ts';

import { describe, expect, it } from 'vitest';

import fograBytes from '../../../../tests/fixtures/icc/fogra28l.icc?icc-bytes';
import srgbBytes from '../../../../tests/fixtures/icc/sRGB.icm?icc-bytes';
import { compareDocuments } from '../compare/compareDocuments.ts';
import { pdfDate } from '../date/pdfDate.ts';
import { createBudget } from '../document/budget.ts';
import { loadDocument } from '../document/loadDocument.ts';
import { createDocument } from '../document/pdfDocument.ts';
import { rect } from '../document/rect.ts';
import { AllocationLengthError } from '../error/allocation.ts';
import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { ParseError } from '../error/parseError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { structureBytesBudget, VALUE_WEIGHT } from '../error/workBudget.ts';
import { deflateZlib } from '../flate/deflate.ts';
import { inflateZlib } from '../flate/inflate.ts';
import { parseOpenTypeFont } from '../font/fontFile/parseOpenTypeFont.ts';
import { listColorants } from '../inspect/colorants/listColorants.ts';
import { walkPaints } from '../inspect/paints/walkPaints.ts';
import { extractText } from '../inspect/text/extractText.ts';
import { pt } from '../length/length.ts';
import { pdfDictionary, pdfInteger, pdfName, pdfReference } from '../object/pdfObject.ts';
import { contiguousStreamBytes } from '../object/streamBytes.ts';
import { serializeObject } from '../serialize/serializeObject.ts';
import { comparison } from '../testing/byteComparison.ts';
import { buildPdf, latin1Bytes, latin1Text, streamBody } from '../testing/pdfBuilder.ts';
import { syntheticTrueType } from '../testing/syntheticTrueType.ts';
import { textPdfBytes } from '../testing/textPdf.ts';

import {
  chargeImage,
  currentMeter,
  defaultMaxImageBytes,
  defaultMaxProcessedBytes,
  mustPropagate,
  observeCalls,
  operationBudgets,
  OperationScopeError,
  readInSteps,
  stopCheck,
  withBudgets,
  withCap,
  withinBudget,
  withOperation,
  withRead,
  withScope,
  WorkCountError,
} from './operation.ts';

const exhausted: unknown = expect.objectContaining({ name: 'ResourceLimitError', reason: 'max-processed-bytes' });

const catalog = { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' };
const pages = { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' };
const page = { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]/Resources<<>>>>' };

// Limits of an operation that bound the processed bytes only.
const budget = (maxProcessedBytes: number): OperationLimits => ({ maxProcessedBytes, maxImageBytes: Number.MAX_SAFE_INTEGER });

describe('operation scope', () => {
  it('refuses to read the meter outside an operation', () => {
    expect(() => currentMeter()).toThrow(OperationScopeError);
  });

  // Two documents, as the operations of a document name it.
  const first = {};
  const second = {};

  it('gives each outermost call a fresh budget and lets a nested call on the same document share it under the outer limit', () => {
    const outer = withOperation([first], budget(10), () => {
      currentMeter().charge(6);
      withOperation([first], budget(1000), () => {
        currentMeter().charge(4);
      });
      return currentMeter().used;
    });
    expect(outer).toBe(10);
    expect(() => {
      withOperation([first], budget(10), () => {
        currentMeter().charge(6);
        withOperation([first], budget(1000), () => {
          currentMeter().charge(5);
        });
      });
    }).toThrow(exhausted);
    // The slot is empty again after a call that threw, and the next call starts from nothing.
    expect(() => currentMeter()).toThrow(OperationScopeError);
    expect(
      withOperation([first], budget(10), () => {
        currentMeter().charge(10);
        return currentMeter().used;
      }),
    ).toBe(10);
  });

  it('runs a nested call on another document under its own budget and resumes the outer one after it', () => {
    const used = withOperation([first], budget(10), () => {
      currentMeter().charge(6);
      const inner = withOperation([second], budget(1000), () => {
        currentMeter().charge(500);
        return currentMeter().used;
      });
      expect(() => {
        withOperation([second], budget(4), () => {
          currentMeter().charge(5);
        });
      }).toThrow(exhausted);
      return [inner, currentMeter().used];
    });
    expect(used).toStrictEqual([500, 6]);
  });

  it('shares an operation on two documents with a nested call on either, but not with one on a third', () => {
    const used = withOperation([first, second], budget(10), () => {
      withOperation([second], budget(1000), () => {
        currentMeter().charge(4);
      });
      withOperation([{}], budget(1000), () => {
        currentMeter().charge(400);
      });
      return currentMeter().used;
    });
    expect(used).toBe(4);
  });

  it('defaults image work to 4 GiB until 64 times the source exceeds it', () => {
    expect([0, 67_108_863, 67_108_864, 67_108_865].map(defaultMaxImageBytes)).toStrictEqual([4_294_967_296, 4_294_967_296, 4_294_967_296, 4_294_967_360]);
  });

  it('counts every charge inside a budget against both it and the operation, and restores the operation meter after it', () => {
    const counted = structureBytesBudget(10);
    const used = withOperation([first], budget(100), () => {
      currentMeter().charge(3);
      withinBudget(counted, () => {
        currentMeter().charge(4);
        withOperation([first], budget(1000), () => {
          currentMeter().charge(6);
        });
      });
      currentMeter().charge(20);
      return currentMeter().used;
    });
    expect([counted.used, used]).toStrictEqual([10, 33]);
  });

  it('throws the inner budget reason one step past its limit while the operation has room', () => {
    const counted = structureBytesBudget(10);
    const charge = (steps: number) => () => {
      withOperation([first], budget(100), () => {
        withinBudget(counted, () => {
          currentMeter().charge(steps);
        });
      });
    };
    expect(charge(10)).not.toThrow();
    expect(charge(1)).toThrow(ResourceLimitError);
    expect(charge(1)).toThrow(expect.objectContaining({ reason: 'max-structure-bytes' }));
  });

  it('throws the operation reason when the operation has no more room than the inner budget', () => {
    expect(() => {
      withOperation([first], budget(10), () => {
        withinBudget(structureBytesBudget(10), () => {
          currentMeter().charge(11);
        });
      });
    }).toThrow(exhausted);
    expect(() => {
      withOperation([first], budget(10), () => {
        currentMeter().charge(5);
        withinBudget(structureBytesBudget(8), () => {
          currentMeter().charge(6);
        });
      });
    }).toThrow(exhausted);
  });

  it('installs caller-held budgets around one step and restores the running operation after it', () => {
    const held = operationBudgets(budget(100));
    const used = withOperation([first], budget(10), () => {
      withBudgets(held, () => {
        currentMeter().charge(50);
      });
      return currentMeter().used;
    });
    expect([held.meter.used, used]).toStrictEqual([50, 0]);
  });
});

// A document whose single page fills 20,000 small rectangles, so that decoding its content for text extraction costs over 200,000 bytes while loading it costs a few thousand.
const filledBytes = (() => {
  const document = createDocument();
  document.addPage({ mediaBox: rect(pt(0), pt(0), pt(100), pt(100)) }).draw(content => {
    for (let index = 0; index < 20_000; index++) {
      content.path(path => path.rect(1, 1, 2, 2));
    }
    content.fill('nonzero');
  });
  return document.save().toBytes();
})();

// A one-page document with nothing drawn, whose content can be appended to cheaply.
const blankBytes = (() => {
  const document = createDocument();
  document.addPage({ mediaBox: rect(pt(0), pt(0), pt(100), pt(100)) });
  return document.save().toBytes();
})();

// A page showing one code of a Type 0 font whose CMap is Identity-H, so that extracting its text asks a CMap provider for the Japan1 CMap.
const providerBytes = textPdfBytes({
  pages: [{ content: 'BT /T 10 Tf <0843> Tj ET', resources: '/Font<</T 105 0 R>>' }],
  objects: [
    { number: 105, body: '<</Type/Font/Subtype/Type0/BaseFont/Test/Encoding/Identity-H/DescendantFonts[106 0 R]>>' },
    {
      number: 106,
      body: '<</Type/Font/Subtype/CIDFontType2/BaseFont/Test/CIDSystemInfo<</Registry(Adobe)/Ordering(Japan1)/Supplement 0>>/DW 1000/FontDescriptor 111 0 R>>',
    },
    {
      number: 111,
      body: '<</Type/FontDescriptor/FontName/Test/Flags 4/FontBBox[0 0 1000 1000]/ItalicAngle 0/Ascent 800/Descent -200/CapHeight 700/StemV 80>>',
    },
  ],
});

const outcomeOf = (run: () => void): string => {
  try {
    run();
    return 'done';
  } catch (error: unknown) {
    return error instanceof ResourceLimitError ? error.reason : String(error);
  }
};

// An owner that records, in `events`, every call that begins on it and how it ended: the error's message, or 'returned'.
const observedOwner = (name: string, events: Array<string>): object => {
  const owner = {};
  observeCalls(owner, () => {
    events.push(`${name} begins`);
    return ended => {
      events.push(`${name} ends ${ended === undefined ? 'returned' : ended.error instanceof Error ? ended.error.message : 'thrown'}`);
    };
  });
  return owner;
};

describe('call observers', () => {
  it('tells each document a call names, once however often named, that it begins and how it ended, the document named last first', () => {
    const events: Array<string> = [];
    const a = observedOwner('a', events);
    const b = observedOwner('b', events);
    expect(withOperation([a, b, a], budget(10), () => 7)).toBe(7);
    expect(() =>
      withOperation([b], budget(10), () => {
        throw new RangeError('refused');
      }),
    ).toThrow(RangeError);
    expect(events).toStrictEqual(['a begins', 'b begins', 'b ends returned', 'a ends returned', 'b begins', 'b ends refused']);
  });

  it('tells a document of a call nested in a call on it only when the nested call is not part of the running one', () => {
    const events: Array<string> = [];
    const a = observedOwner('a', events);
    const b = observedOwner('b', events);
    withOperation([a], budget(10), () => {
      withOperation([a], budget(10), () => undefined);
      withOperation([a, b], budget(10), () => undefined);
    });
    expect(events).toStrictEqual(['a begins', 'a begins', 'b begins', 'b ends returned', 'a ends returned', 'a ends returned']);
  });

  it('tells a document of each read of deferred work, and of no call refused before it begins', () => {
    const events: Array<string> = [];
    const a = observedOwner('a', events);
    withRead([a], budget(10), () => undefined);
    const stopping = { ...budget(10), stops: [stopCheck(() => true)] } satisfies OperationLimits;
    expect(() => {
      withOperation([a], stopping, () => undefined);
    }).toThrow(ResourceLimitError);
    expect(() => {
      withOperation([a], stopping, () => undefined);
    }).toThrow(expect.objectContaining({ reason: 'stopped' }));
    expect(events).toStrictEqual(['a begins', 'a ends returned']);
  });

  it('tells a document of each step of a read in steps as a call of its own, the step a failed read refuses ending with its error', () => {
    const events: Array<string> = [];
    const a = observedOwner('a', events);
    const produce = function* (): Generator<number> {
      events.push('first row');
      yield 1;
      events.push('second row');
      yield 2;
      throw new ResourceLimitError('source-read-failed', 'the third row');
    };
    const rows: Array<number> = [];
    const refusal = (() => {
      try {
        for (const row of readInSteps(produce, [a], budget(10))) {
          rows.push(row);
        }
      } catch (error: unknown) {
        return error;
      }
      return undefined;
    })();
    expect(refusal).toBeInstanceOf(ResourceLimitError);
    expect(refusal).toStrictEqual(expect.objectContaining({ reason: 'source-read-failed' }));
    expect(rows).toStrictEqual([1, 2]);
    expect(events).toStrictEqual([
      'a begins',
      'a ends returned',
      'a begins',
      'first row',
      'a ends returned',
      'a begins',
      'second row',
      'a ends returned',
      'a begins',
      'a ends the third row',
      'a begins',
      'a ends returned',
    ]);
  });
});

describe('a call on another document made inside an operation', () => {
  const tight = 100_000;

  it('runs under the other document limit, inside a content callback and inside a CMap provider', () => {
    const outcomes: Array<string> = [];
    const inner = loadDocument(filledBytes, { maxProcessedBytes: tight });
    outcomes.push(
      outcomeOf(() => extractText(inner, 0)),
      outcomeOf(() => loadDocument(filledBytes, { maxProcessedBytes: 2000 })),
    );
    loadDocument(blankBytes)
      .page(0)
      .appendContent(() => {
        outcomes.push(
          outcomeOf(() => extractText(inner, 0)),
          outcomeOf(() => loadDocument(filledBytes, { maxProcessedBytes: 2000 })),
        );
      });
    const provider: CMapProvider = {
      cmap: () => {
        outcomes.push(outcomeOf(() => extractText(inner, 0)));
        return undefined;
      },
    };
    extractText(loadDocument(providerBytes), 0, { cmapProvider: provider });
    expect(outcomes).toStrictEqual(['max-processed-bytes', 'max-processed-bytes', 'max-processed-bytes', 'max-processed-bytes', 'max-processed-bytes']);
  });

  it('charges nothing to the running operation, which goes on with its own budget afterwards', () => {
    // Appending to the blank page fits in the tight budget; reading the filled page, which a default document allows, would not.
    const outer = loadDocument(blankBytes, { maxProcessedBytes: tight });
    const other = loadDocument(filledBytes);
    let inner = '';
    const result = outcomeOf(() => {
      outer.page(0).appendContent(content => {
        inner = outcomeOf(() => extractText(other, 0));
        content.path(path => path.rect(0, 0, 1, 1));
        content.fill('nonzero');
      });
    });
    expect([inner, result]).toStrictEqual(['done', 'done']);
  });
});

describe('mustPropagate', () => {
  it('passes the internal errors of a library defect and those the exported predicate passes through tolerant readers, and not an ordinary error or a tolerated limit', () => {
    expect(
      [
        new AllocationLengthError(-1, 'a test array'),
        new OperationScopeError(),
        new WorkCountError(-1, 'a test count'),
        new ResourceLimitError('stopped', 'a test stop'),
        new InvalidArgumentError('a test read', 'source-read-result'),
        new ResourceLimitError('max-decoded-bytes', 'a test limit'),
        new Error('a test array'),
      ].map(mustPropagate),
    ).toStrictEqual([true, true, true, true, true, false, false]);
  });
});

describe('defaultMaxProcessedBytes', () => {
  it('is 1 GiB up to a 16 MiB source and 64 times the source past it', () => {
    const sixteenMiB = 16 * 1024 * 1024;
    expect([defaultMaxProcessedBytes(0), defaultMaxProcessedBytes(sixteenMiB), defaultMaxProcessedBytes(sixteenMiB + 1)]).toStrictEqual([
      1024 * 1024 * 1024,
      1024 * 1024 * 1024,
      64 * (sixteenMiB + 1),
    ]);
  });
});

describe('maxProcessedBytes', () => {
  it('refuses a value that is not a non-negative integer', () => {
    const { bytes } = buildPdf([{ xref: 'classic', objects: [catalog, pages, page], trailer: '/Root 1 0 R' }]);
    for (const maxProcessedBytes of [-1, 1.5, Number.NaN]) {
      expect(() => loadDocument(bytes, { maxProcessedBytes })).toThrow(InvalidArgumentError);
    }
  });

  // An object whose parse costs far more than loading the file: an array of 2,000 integers.
  const array = `[${Array.from({ length: 2000 }, (_, index) => String(index % 97)).join(' ')}]`;
  const big = { number: 4, body: array };
  const pdf = buildPdf([{ xref: 'classic', objects: [catalog, pages, page, big], trailer: '/Root 1 0 R' }]);
  const headerStart = pdf.offsets.get(4) ?? 0;
  const endobjEnd = pdf.text.indexOf('endobj', headerStart) + 'endobj'.length;
  // The array and its 2,000 items, and every byte from the object header through endobj.
  const cost = VALUE_WEIGHT * 2001 + (endobjEnd - headerStart);

  it('lets a call parse exactly its budget and refuses it one byte less, each call starting afresh', () => {
    // With no parsed-object cache, every get parses the object again.
    const fits = loadDocument(pdf.bytes, { maxProcessedBytes: cost, parsedObjectCacheBytes: 0 });
    expect(fits.get(pdfReference(4, 0))).toMatchObject({ kind: 'array' });
    expect(fits.get(pdfReference(4, 0))).toMatchObject({ kind: 'array' });
    const short = loadDocument(pdf.bytes, { maxProcessedBytes: cost - 1, parsedObjectCacheBytes: 0 });
    expect(() => short.get(pdfReference(4, 0))).toThrow(exhausted);
    // The refusal ended that call only: a cheap call after it has the whole budget again.
    expect(short.get(pdfReference(3, 0))).toMatchObject({ kind: 'dictionary' });
  });

  it('charges a recovery scan that lexes each unclosed string to the end of the file', () => {
    const repeated = '1 0 obj ('.repeat(60);
    const bytes = latin1Bytes(`%PDF-1.7\n${repeated}`);
    const starts = Array.from({ length: 60 }, (_, index) => 9 + index * 9);
    // Each candidate lexes from its header to the end of the file.
    const scanned = starts.reduce((sum, start) => sum + bytes.length - start, 0);
    expect(() => loadDocument(bytes, { maxProcessedBytes: scanned - 1 })).toThrow(exhausted);
    expect(() => loadDocument(bytes, { maxProcessedBytes: 2 * scanned })).toThrow(ParseError);
  });
});

const segments64KiB = (bytes: Uint8Array): Array<Uint8Array> =>
  Array.from({ length: Math.ceil(bytes.length / 65_536) }, (_, index) => bytes.subarray(index * 65_536, (index + 1) * 65_536));

describe('repeated draws of a split form', () => {
  const form = `%${'x'.repeat(1_048_536)}\n0 0 1 rg 0 0 1 1 re f\n`;
  const pageNumbers = [10, 11, 12, 13, 14];
  const formDescriptors = 128 + 256 * 17;
  const fixture = (draws: number): Uint8Array =>
    buildPdf([
      {
        xref: 'classic',
        trailer: '/Root 1 0 R',
        objects: [
          catalog,
          { number: 2, body: '<</Type/Pages/Kids[10 0 R 11 0 R 12 0 R 13 0 R 14 0 R]/Count 5>>' },
          { number: 4, body: streamBody('', Array.from({ length: draws }, () => 'q /Fa Do Q').join('\n')) },
          { number: 5, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 100 100]', form) },
          ...pageNumbers.map(number => ({
            number,
            body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]/Contents 4 0 R/Resources<</XObject<</Fa 5 0 R>>>>>>',
          })),
        ],
      },
    ]).bytes;
  const charge = (document: LoadedDocument): number =>
    withOperation([document], budget(Number.MAX_SAFE_INTEGER), () => {
      expect(listColorants(document)).toStrictEqual(pageNumbers.map((_, page) => ({ page, colorants: [], complete: true, warnings: [] })));
      return currentMeter().used;
    });

  it.each([
    [10, 52_431_995],
    [100, 524_288_946],
    [150, 786_431_696],
  ])('charges only the span descriptors in addition to contiguous work for %i draws per page', (draws, contiguousCharge) => {
    const bytes = fixture(draws);
    expect(charge(loadDocument(bytes))).toBe(contiguousCharge);
    expect(charge(loadDocument(segments64KiB(bytes)))).toBe(contiguousCharge + formDescriptors);
  });

  it('spends the default budgets on colorants, text and paints across five pages', { timeout: 20_000 }, () => {
    const bytes = fixture(150);
    const document = loadDocument(segments64KiB(bytes));
    const contiguous = loadDocument(bytes);
    expect(listColorants(document)).toStrictEqual(listColorants(contiguous));
    for (const [page] of pageNumbers.entries()) {
      expect(extractText(document, page)).toStrictEqual(extractText(contiguous, page));
      expect(walkPaints(document, page, () => undefined)).toStrictEqual(walkPaints(contiguous, page, () => undefined));
    }
  });

  it('charges the descriptors of every reparse when the cache budget is zero', () => {
    const bytes = fixture(10);
    const input = segments64KiB(bytes);
    expect(charge(loadDocument(input))).toBe(52_431_995 + formDescriptors);
    const contiguousCharge = 52_499_120;
    expect(charge(loadDocument(bytes, { parsedObjectCacheBytes: 0 }))).toBe(contiguousCharge);
    expect(charge(loadDocument(input, { parsedObjectCacheBytes: 0 }))).toBe(contiguousCharge + 10 * formDescriptors);
  });
});

const documentWith = (content: Uint8Array): Uint8Array => {
  const deflated = deflateZlib(content);
  return buildPdf([
    {
      xref: 'classic',
      objects: [
        catalog,
        pages,
        { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]/Resources<<>>/Contents 4 0 R>>' },
        { number: 4, body: streamBody('/Filter/FlateDecode', latin1Text(deflated)) },
      ],
      trailer: '/Root 1 0 R',
    },
  ]).bytes;
};

const limited = (content: Uint8Array, maxProcessedBytes: number): LoadedDocument => loadDocument(documentWith(content), { maxProcessedBytes });

describe('compareDocuments', () => {
  // Pages whose contents differ in their last operator and inflate to about 64 KiB of path operators, so that comparing them costs far more than loading them.
  const lines = 3600;
  const contentOf = (last: string): Uint8Array => latin1Bytes(`${'q 0 0 m 1 1 l S Q\n'.repeat(lines)}${last}\n`);
  const first = contentOf('n');
  const second = contentOf('W n');
  // One side's comparison decodes its content (raw plus inflated bytes) and lexes it (each byte once, and four numbers on every line).
  const side = (content: Uint8Array): number => deflateZlib(content).length + 2 * content.length + VALUE_WEIGHT * 4 * lines;
  const oneSide = Math.max(side(first), side(second));

  it('reads both documents under one budget, the smaller of their two limits', () => {
    const unlimited = Number.MAX_SAFE_INTEGER;
    expect(compareDocuments(limited(first, unlimited), limited(second, unlimited), { include: ['content'] }).differences).toMatchObject([
      { kind: 'page-content' },
    ]);
    // Half again one side's work: enough for either document alone, not for both.
    const tight = Math.round(1.5 * oneSide);
    expect(() => compareDocuments(limited(first, tight), limited(second, tight), { include: ['content'] })).toThrow(exhausted);
    expect(() => compareDocuments(limited(first, unlimited), limited(second, tight), { include: ['content'] })).toThrow(exhausted);
    expect(() => compareDocuments(limited(first, tight), limited(second, unlimited), { include: ['content'] })).toThrow(exhausted);
    expect(compareDocuments(limited(first, 3 * oneSide), limited(second, 3 * oneSide), { include: ['content'] }).differences).toHaveLength(1);
  });
});

// The main, inspect and print entries as one value, so that their function exports can be listed.
const core = { ...(await import('../index.ts')), ...(await import('../inspect.ts')), ...(await import('../print.ts')) };
const codec = await import('../codec.ts');

// What a row of the entry-point table claims: the call can process more than any budget that loading fitted in, or it cannot, and why.
type Row<Target> =
  | { readonly exhausts: (target: Target) => void }
  | { readonly exempt: string; readonly rereads?: { readonly read: (target: Target) => PdfObject | PdfDictionaryEntries | undefined; readonly gives: string } };

type Core = typeof core;
// The exports whose first parameter accepts a loaded document; a function without parameters infers unknown, which accepts anything and takes no document.
type TakesDocument = {
  [Name in keyof Core]: Core[Name] extends (document: infer First, ...rest: never) => void
    ? [LoadedDocument] extends [First]
      ? unknown extends First
        ? never
        : Name
      : never
    : never;
}[keyof Core];

const exhaustible = <Target>(rows: Readonly<Record<string, Row<Target>>>): Array<readonly [string, (target: Target) => void]> =>
  Object.entries(rows).flatMap(([name, row]) => ('exhausts' in row ? [[name, row.exhausts] as const] : []));

const rereading = <Target>(
  rows: Readonly<Record<string, Row<Target>>>,
): Array<readonly [string, { readonly read: (target: Target) => PdfObject | PdfDictionaryEntries | undefined; readonly gives: string }]> =>
  Object.entries(rows).flatMap(([name, row]) => ('rereads' in row ? [[name, row.rereads] as const] : []));

// A value read back, as PDF syntax, so that it compares with a value written out in the test.
const written = (value: PdfObject | PdfDictionaryEntries | undefined): string => {
  if (value === undefined) {
    return 'undefined';
  }
  return latin1Text(serializeObject('kind' in value ? value : pdfDictionary(value), { fractionDigits: 5 }));
};

const flated = (text: string): string => latin1Text(deflateZlib(latin1Bytes(text)));

// About 1 MiB of path operators, which costs more than the entry-point budget to decode.
const pathContent = (last: string): string => `${'q 0 0 m 1 1 l S Q\n'.repeat(58_255)}${last}\n`;

describe('every public entry point that takes a document', () => {
  const budget = 512 * 1024;
  // A comment longer than the budget. Every byte of it is lexed, so reading an object that holds one costs more than the budget, while loading, which never reads such an object, costs a few KiB.
  const padding = `%${'x'.repeat(600 * 1024)}\n`;
  // An XMP packet whose padding takes it to about 1 MiB.
  const xmp = `<?xpacket begin="" id="W5M0MpCehiHzreSzNTczkc9d"?><x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"></rdf:RDF></x:xmpmeta>${' '.repeat(1024 * 1024)}<?xpacket end="w"?>`;
  // Loading reads the cross-reference table, the trailer, objects 1 to 4 and nothing else; every other object costs more than the budget to read. The two variants differ in their last content operator, so that comparing them decodes both.
  const fixture = (last: string): Uint8Array =>
    buildPdf([
      {
        xref: 'classic',
        objects: [
          { number: 1, body: '<</Type/Catalog/Pages 2 0 R/Metadata 8 0 R/OutputIntents[9 0 R]/Version 21 0 R/OCProperties 22 0 R>>' },
          { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1/MediaBox 12 0 R>>' },
          { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox 11 0 R/Resources 4 0 R/Contents 5 0 R/LastModified 13 0 R/PieceInfo 14 0 R>>' },
          { number: 4, body: '<</Font 15 0 R/ColorSpace 16 0 R>>' },
          // An indirect Contents array, which appending content reads through.
          { number: 5, body: `[${padding}6 0 R]` },
          { number: 6, body: streamBody('/Filter/FlateDecode', flated(pathContent(last))) },
          { number: 7, body: `<<${padding}/Title(Title)>>` },
          { number: 8, body: streamBody('/Type/Metadata/Subtype/XML/Filter/FlateDecode', flated(xmp)) },
          { number: 9, body: '<</Type/OutputIntent/S/GTS_PDFX/OutputConditionIdentifier(Custom)/Info(Custom)/DestOutputProfile 10 0 R>>' },
          // An output profile that inflates to 1 MiB, which replacing the intent decodes before it finds that the profile differs.
          { number: 10, body: streamBody('/N 4/Filter/FlateDecode', flated('\0'.repeat(1024 * 1024))) },
          { number: 11, body: `[0 0 612 ${padding}792]` },
          // The parent's MediaBox, which removing the page's own reads to check that one is still inherited.
          { number: 12, body: `[0 0 612 ${padding}792]` },
          { number: 13, body: `${padding}(D:20240101000000Z)` },
          { number: 14, body: `<<${padding}>>` },
          { number: 15, body: '<</F1 17 0 R>>' },
          // The ColorSpace category, which adding a colour space resource reads to find a free name.
          { number: 16, body: `<<${padding}>>` },
          { number: 17, body: `<<${padding}/Type/Font/Subtype/Type1/BaseFont/Helvetica>>` },
          { number: 18, body: `[${padding}0]` },
          { number: 19, body: streamBody(padding, 'abc') },
          // An object no call reads, so that reading it afterwards charges its parse.
          { number: 20, body: '<</Unread true>>' },
          // The catalog Version, which decoding a text string marked as UTF-8 reads for the document's version.
          { number: 21, body: `${padding}/1.7` },
          // The optional content properties, which listing the optional content groups reads.
          { number: 22, body: `<<${padding}/OCGs[]/D<<>>>>` },
        ],
        trailer: '/Root 1 0 R/Info 7 0 R/ID[<00112233445566778899AABBCCDDEEFF><00112233445566778899AABBCCDDEEFF>]',
      },
    ]).bytes;
  const pdf = fixture('n');
  const variant = fixture('W n');
  const date = pdfDate({ year: 2025, month: 6, day: 30, hour: 12, minute: 0, second: 0, offset: 'Z' });
  const font = parseOpenTypeFont(syntheticTrueType({ name: 'Budget', glyphs: [{ advance: 500 }, { advance: 600 }], characters: [[0x41, 1]] }));

  const documentRows = {
    structure: { exempt: 'a copy of the structure loading read' },
    warnings: { exempt: 'a copy of the warnings so far' },
    limits: { exempt: 'the limits fixed when the document was loaded' },
    loadSpent: { exempt: 'what loading charged, fixed when the document was loaded' },
    pageCount: { exempt: 'the number of pages loading enumerated' },
    page: { exempt: 'a handle on a page loading enumerated, which reads nothing until one of its methods is called' },
    get: { exhausts: document => document.get(pdfReference(18, 0)) },
    read: { exhausts: document => document.read(pdfReference(18, 0)) },
    objectLocation: { exempt: 'queries only the loaded cross-reference index, reading no object' },
    decodeStream: { exhausts: document => document.decodeStream(pdfReference(10, 0)) },
    encodedStream: { exhausts: document => document.encodedStream(pdfReference(19, 0)) },
    imageRows: { exhausts: document => document.imageRows(pdfReference(19, 0)) },
    set: { exempt: 'checks the reference against the cross-reference index and keeps a copy of the value, parsing no object' },
    replaceStreamData: {
      exhausts: document => {
        document.replaceStreamData(pdfReference(19, 0), latin1Bytes('new'), { filter: 'FlateDecode' });
      },
    },
    delete: { exempt: 'checks the reference against the cross-reference index, parsing no object' },
    object: { exempt: 'numbers a new object above the cross-reference index, parsing no object' },
    separation: { exempt: 'a handle for appended content, made from its options alone' },
    iccBased: { exempt: 'adds the profile it is given as a new object, parsing none' },
    shading: { exempt: 'adds a gradient made from its options as a new object, parsing none' },
    image: { exempt: 'a handle for appended content, made from its options alone' },
    group: { exempt: 'a handle for appended content, made from its options and drawing alone' },
    optionalContentGroup: { exhausts: document => document.optionalContentGroup('Layer') },
    optionalContentOrder: {
      exhausts: document => {
        document.optionalContentOrder([]);
      },
    },
    save: { exhausts: document => document.save() },
    catalog: {
      exempt: 'reads only the catalog, which loading read',
      rereads: {
        read: document => document.catalog(),
        gives: '<</Type/Catalog/Pages 2 0 R/Metadata 8 0 R/OutputIntents[9 0 R]/Version 21 0 R/OCProperties 22 0 R>>',
      },
    },
  } as const satisfies Record<keyof LoadedDocument, Row<LoadedDocument>>;

  const pageRows = {
    index: { exempt: 'a number fixed when the handle is made' },
    reference: { exempt: 'a reference fixed when the handle is made' },
    boxes: { exhausts: page => page.boxes() },
    box: { exhausts: page => page.box('TrimBox') },
    userUnit: { exempt: 'reads only the page, which loading read' },
    geometry: { exhausts: page => page.geometry() },
    resources: {
      exempt: 'reads the page and its Resources, which loading read',
      rereads: { read: page => page.resources(), gives: '<</Font 15 0 R/ColorSpace 16 0 R>>' },
    },
    resourcesEntry: {
      exempt: 'reads the page and its Resources, which loading read',
      rereads: {
        read: page => {
          const { value } = page.resourcesEntry();
          return value?.kind === 'reference' ? pdfReference(value.objectNumber, value.generation) : undefined;
        },
        gives: '4 0 R',
      },
    },
    contentStreams: { exhausts: page => page.contentStreams() },
    setBox: {
      exhausts: page => {
        page.setBox('MediaBox', undefined);
      },
    },
    addResource: { exhausts: page => page.addResource('ColorSpace', pdfName('DeviceCMYK')) },
    appendContent: {
      exhausts: page => {
        page.appendContent(latin1Bytes('q Q\n'));
      },
    },
    lastModified: { exhausts: page => page.lastModified() },
    setLastModified: {
      exempt: 'reads only the page, which loading read',
      rereads: {
        read: page => {
          page.setLastModified(date);
          return page.lastModified();
        },
        gives: '(D:20250630120000Z)',
      },
    },
    pieceInfo: { exhausts: page => page.pieceInfo() },
  } as const satisfies Record<keyof LoadedPage, Row<LoadedPage>>;

  const functionRows = {
    convertToCmyk: document =>
      core.convertToCmyk(document, {
        sourceRgbProfile: srgbBytes,
        outputProfile: fograBytes,
        outputIntent: { outputConditionIdentifier: 'FOGRA28', existing: 'replace' },
        pdfx: false,
      }),
    writeGtsPdfxOutputIntent: document =>
      core.writeGtsPdfxOutputIntent(document, { outputProfile: fograBytes, outputConditionIdentifier: 'FOGRA28', existing: 'replace' }),
    writePdfX4Metadata: document => core.writePdfX4Metadata(document, { metadataDate: date, trapped: 'False' }),
    preparePdfX4Pages: document => core.preparePdfX4Pages(document),
    checkPdfX4: document => core.checkPdfX4(document),
    listFonts: document => core.listFonts(document),
    // The first embedding in a loaded document lists the file's fonts.
    embedFont: document => core.embedFont(document, font),
    listColorants: document => core.listColorants(document),
    listOptionalContent: document => core.listOptionalContent(document),
    placePage: document => core.placePage(core.createDocument(), document, 0),
    extractText: document => core.extractText(document, 0),
    walkPaints: document => core.walkPaints(document, 0, () => undefined),
    walkGeometry: document => core.walkGeometry(document, 0, () => undefined),
    // The padded font 17 parsed for its model.
    createGlyphOutlineReader: document => core.createGlyphOutlineReader(document)(pdfReference(17, 0), [65]),
    readMetadata: document => core.readMetadata(document),
    readTextString: document => core.readTextString(document, Uint8Array.of(0xef, 0xbb, 0xbf, 0x41)),
    setMetadata: document => core.setMetadata(document, { title: 'New', modificationDate: date }),
    compareDocuments: document => core.compareDocuments(document, loadDocument(variant, { maxProcessedBytes: budget })),
  } as const satisfies Record<TakesDocument, (document: LoadedDocument) => void>;

  // The function exports that take no loaded document: values, bytes, profiles, created documents, text already extracted, or a caught error. loadDocument is an operation of its own, tested above.
  const takesNoDocument = [
    'EncryptedDocumentError',
    'InvalidArgumentError',
    'InvalidProfileError',
    'MissingGlyphError',
    'ParseError',
    'PdfDictionaryEntries',
    'PdfwrightError',
    'ResourceLimitError',
    'UnsupportedFeatureError',
    'ValidationError',
    'VerticalTextError',
    'add',
    'AllocationLengthError',
    'adler32',
    'allocateBytes',
    'isUint8Array',
    'cmyk',
    'compare',
    'contiguousStreamBytes',
    'createColorTransform',
    'createDeflateStream',
    'createDocument',
    'createFlateRunEncoder',
    'createImagePlaneEncoder',
    'createMd5',
    'createPdfFunction',
    'createPdfFunctionReader',
    'decodeJpeg',
    'decodePng',
    'deflateRaw',
    'deflateZlib',
    'deterministicAtanDegrees',
    'equals',
    'formatInteger',
    'formatLength',
    'formatNumber',
    'glyphClustersFromShaping',
    'gray',
    'groupGlyphs',
    'imagePlaneFromFlate',
    'inch',
    'inflateChunks',
    'inflateRaw',
    'inflateZlib',
    'isImagePlane',
    'joinFlateRuns',
    'lineBreaks',
    'listFontFaces',
    'loadDocument',
    'matchText',
    'md5',
    'mm',
    'multiply',
    'mustPropagate',
    'negate',
    'orderGlyphs',
    'ownedCopy',
    'parseIccProfile',
    'parsePdfDate',
    'parseOpenTypeFont',
    'pdfArray',
    'pdfDate',
    'pdfDateFromDate',
    'pdfDateString',
    'pdfDictionary',
    'pdfInteger',
    'pdfLiteralString',
    'pdfName',
    'pdfNameFromBytes',
    'pdfReal',
    'pdfReference',
    'pdfString',
    'pngToRgba8',
    'prepareFlateImage',
    'prepareImage',
    'prepareImagePlanes',
    'prepareJpegImage',
    'pt',
    'readColorantName',
    'readContentOperations',
    'readXmp',
    'rect',
    'rgb',
    'sampleAt',
    'serializeObject',
    'splitByFont',
    'srgbColorSource',
    'srgbProfileBytes',
    'subtract',
    'uniformImagePlane',
    'wrapText',
    'writeContentOperations',
    // Takes a list of documents and makes a budget that the calls on them made inside its entries are charged to; tested in budget.test.ts.
    'createBudget',
  ];

  const unread = pdfReference(20, 0);
  const load = (): LoadedDocument => loadDocument(pdf, { maxProcessedBytes: budget });
  // With no parsed-object cache every read parses again, and a parse outside an operation throws OperationScopeError.
  const uncached = (): LoadedDocument => loadDocument(pdf, { maxProcessedBytes: budget, parsedObjectCacheBytes: 0 });

  it('classifies every function the main, inspect, print and codec entries export', () => {
    const exported = [...Object.entries(core), ...Object.entries(codec)].flatMap(([name, value]) => (typeof value === 'function' ? [name] : []));
    expect([...Object.keys(functionRows), ...takesNoDocument].toSorted()).toStrictEqual(exported.toSorted());
  });

  const calls = [
    ...exhaustible(documentRows).map(([name, call]) => [`LoadedDocument.${name}`, call] as const),
    ...exhaustible(pageRows).map(
      ([name, call]) =>
        [
          `LoadedPage.${name}`,
          (document: LoadedDocument) => {
            call(document.page(0));
          },
        ] as const,
    ),
    ...Object.entries(functionRows),
  ];

  for (const [name, call] of calls) {
    it(`refuses ${name} past the budget and gives the next call the whole budget`, () => {
      const document = load();
      expect(() => {
        call(document);
      }).toThrow(exhausted);
      // A budget kept across calls, or shared with the refused call, would refuse this parse of an object no call has read; a cached object would charge nothing and pass either way.
      expect(document.get(unread)).toMatchObject({ kind: 'dictionary' });
    });
  }

  const rereads = [
    ...rereading(documentRows).map(([name, read]) => [`LoadedDocument.${name}`, read] as const),
    ...rereading(pageRows).map(
      ([name, { read, gives }]) => [`LoadedPage.${name}`, { read: (document: LoadedDocument) => read(document.page(0)), gives }] as const,
    ),
  ];

  for (const [name, { read, gives }] of rereads) {
    it(`runs ${name} inside its own operation, with no parsed-object cache`, () => {
      expect(written(read(uncached()))).toBe(gives);
    });
  }
});

const imageData = (document: LoadedDocument): Uint8Array => {
  const resources = document.page(0).resources().get(pdfName('XObject').bytes);
  const reference = resources?.kind === 'dictionary' ? resources.entries.get(pdfName('Im1').bytes) : undefined;
  const stream = reference?.kind === 'reference' ? document.get(reference) : undefined;
  if (stream?.kind !== 'stream') {
    throw new Error('the fixture has no image Im1');
  }
  return contiguousStreamBytes(stream.data);
};

const streamed = (saved: SavedPdf): StreamedSavedPdf => {
  if (saved.kind !== 'streamed') {
    throw new Error('expected a streamed save');
  }
  return saved;
};

const joined = (chunks: ReadonlyArray<Uint8Array>): Uint8Array => {
  const bytes = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.length, 0));
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return bytes;
};

const streamRead = async (saved: StreamedSavedPdf): Promise<Uint8Array> => {
  const chunks: Array<Uint8Array> = [];
  for await (const chunk of saved.toStream()) {
    chunks.push(chunk);
  }
  return joined(chunks);
};

// The samples of the image a saved file's first page draws.
const samplesOf = (bytes: Uint8Array): Uint8Array => inflateZlib(imageData(loadDocument(bytes))).data;

const thrice = async <T>(read: () => T | Promise<T>): Promise<Array<T>> => [await read(), await read(), await read()];

// The CMYK colour that the FOGRA28 profile gives sRGB 128 128 128, as converted samples, and the length of the saved file that holds it.
const CMYK_GREY = [36, 29, 34, 132];
const SAVED_LENGTH = 182_504;

describe('streamed saves', () => {
  // A flat RGB image, which converts to one CMYK colour; its conversion is generated again on every read of the save.
  const side = 256;
  const created = createDocument();
  const image = created.image({ width: side, height: side, colorSpace: 'DeviceRGB', bitsPerComponent: 8, samples: new Uint8Array(side * side * 3).fill(0x80) });
  created.addPage({ mediaBox: rect(pt(0), pt(0), pt(side), pt(side)) }).draw(content => {
    content.image(image, [side, 0, 0, side, 0, 0]);
  });
  const source = created.save().toBytes();
  const options = { sourceRgbProfile: srgbBytes, outputProfile: fograBytes, outputIntent: { outputConditionIdentifier: 'FOGRA28' }, pdfx: false } as const;
  // The CMYK samples of the converted image.
  const converted = new Uint8Array(side * side * 4).map((_, index) => CMYK_GREY[index % 4] ?? 0);
  const compareSamples = (bytes: Uint8Array) => comparison(samplesOf(bytes), converted);

  it('generates the same converted image on every read of one save', async () => {
    const document = loadDocument(source);
    core.convertToCmyk(document, options);
    const saved = streamed(document.save());
    const equalSamples = Array.from({ length: 3 }, () => [converted.byteLength, -1]);
    expect({
      chunks: (await thrice(() => joined(saved.chunks))).map(compareSamples),
      toBytes: (await thrice(() => saved.toBytes())).map(compareSamples),
      toStream: (await thrice(() => streamRead(saved))).map(compareSamples),
      byteLength: await thrice(() => saved.byteLength),
      measureByteLength: await thrice(() => saved.measureByteLength()),
    }).toStrictEqual({
      chunks: equalSamples,
      toBytes: equalSamples,
      toStream: equalSamples,
      byteLength: [SAVED_LENGTH, SAVED_LENGTH, SAVED_LENGTH],
      measureByteLength: [SAVED_LENGTH, SAVED_LENGTH, SAVED_LENGTH],
    });
  });
});

// Limits of an operation that bound the image bytes only.
const imageLimit = (maxImageBytes: number): OperationLimits => ({ maxProcessedBytes: Number.MAX_SAFE_INTEGER, maxImageBytes });

// Charges `steps` to the running operation's meter.
const charging = (steps: number) => (): void => {
  currentMeter().charge(steps);
};

describe('budget scopes', () => {
  const first = {};
  const second = {};

  it('charges a scope from a call on its document made inside a call on another document, which a call outside any scope does not share', () => {
    const nested = (): Array<number> =>
      withOperation([first], budget(10), () => {
        currentMeter().charge(6);
        const inner = withOperation([second], budget(1000), () =>
          withOperation([first], budget(1000), () => {
            currentMeter().charge(7);
            return currentMeter().used;
          }),
        );
        return [inner, currentMeter().used];
      });
    // Outside a scope the innermost call decides: the call on first inside second's call has budgets of its own.
    expect(nested()).toStrictEqual([7, 6]);
    expect(outcomeOf(() => withScope([first], operationBudgets(budget(12)), nested))).toBe('max-processed-bytes');
    expect(withScope([first], operationBudgets(budget(13)), () => [...nested(), currentMeter().used])).toStrictEqual([13, 13, 13]);
  });

  it('bounds a scope inside another by the smaller of its own limit and what the outer has left, charging the outer as it goes', () => {
    const outcomes = withScope([first], operationBudgets(budget(10)), () => {
      const outer = currentMeter();
      outer.charge(2);
      // The inner limit binds: 4 of the outer's 8.
      const own = withScope([first], operationBudgets(budget(4)), () => {
        const remaining = currentMeter().remaining;
        currentMeter().charge(4);
        return [remaining, outcomeOf(charging(1))];
      });
      const afterOwn = outer.used;
      // The outer binds: 3 left of the 1,000 the inner asks for.
      const left = withScope([first], operationBudgets(budget(1000)), () => {
        const remaining = currentMeter().remaining;
        currentMeter().charge(3);
        return [remaining, outcomeOf(charging(1))];
      });
      return [own, afterOwn, left, outer.used];
    });
    // Each refused charge counts one step past the tightest limit against every budget, as refuse does.
    expect(outcomes).toStrictEqual([[4, 'max-processed-bytes'], 7, [3, 'max-processed-bytes'], 11]);
  });

  it('counts the whole of a charge past the inner limit against the outer, since it stands for work done, and a refusal one step past', () => {
    const used = withScope([first], operationBudgets(budget(100)), () => {
      const outer = currentMeter();
      const charged = outcomeOf(() => {
        withScope([first], operationBudgets(budget(4)), charging(50));
      });
      const afterCharge = outer.used;
      const refused = outcomeOf(() => {
        withScope([first], operationBudgets(budget(4)), () => currentMeter().refuse());
      });
      return [charged, afterCharge, refused, outer.used];
    });
    expect(used).toStrictEqual(['max-processed-bytes', 50, 'max-processed-bytes', 55]);
  });

  it('keeps the outer total equal to the work done when each of several small inner scopes runs out and is caught', () => {
    const outcomes = withScope([first], operationBudgets(budget(30)), () => {
      const outer = currentMeter();
      const attempts = [0, 1, 2].map(() =>
        outcomeOf(() => {
          withScope([first], operationBudgets(budget(1)), charging(10));
        }),
      );
      const totals = outer.used;
      return [attempts, totals, outcomeOf(charging(1))];
    });
    expect(outcomes).toStrictEqual([['max-processed-bytes', 'max-processed-bytes', 'max-processed-bytes'], 30, 'max-processed-bytes']);
  });

  it('keeps an inner scope within an outer that a call on a document the inner does not list charges meanwhile', () => {
    const outcomes = withScope([first, second], operationBudgets(budget(10)), () =>
      withScope([first], operationBudgets(budget(100)), () => {
        withOperation([second], budget(1000), () => {
          currentMeter().charge(8);
        });
        const remaining = currentMeter().remaining;
        return [
          remaining,
          outcomeOf(() => {
            withOperation([first], budget(1000), charging(3));
          }),
        ];
      }),
    );
    expect(outcomes).toStrictEqual([2, 'max-processed-bytes']);
  });

  it('gives a call that works on a scope document and an unlisted one a budget of its own limit inside the scope', () => {
    const outcomes = withScope([first], operationBudgets(budget(10)), () => {
      const scope = currentMeter();
      withOperation([first, second], budget(1000), () => {
        currentMeter().charge(6);
      });
      const tight = outcomeOf(() => {
        withOperation([first, second], budget(3), charging(4));
      });
      // A call on the unlisted document alone does not touch the scope.
      withOperation([second], budget(1000), () => {
        currentMeter().charge(500);
      });
      return [scope.used, tight];
    });
    expect(outcomes).toStrictEqual([10, 'max-processed-bytes']);
  });

  it('charges a scope from a call whose documents the scope and another running call share between them', () => {
    const used = withScope([first], operationBudgets(budget(10)), () => {
      withOperation([second], budget(1000), () => {
        withOperation([first, second], budget(1000), () => {
          currentMeter().charge(6);
        });
      });
      return currentMeter().used;
    });
    expect(used).toBe(6);
  });

  it('charges an image once within one call and again in each later call of the scope', () => {
    const image = {};
    const outcomes = withScope([first], operationBudgets(imageLimit(10)), () => {
      const once = outcomeOf(() => {
        withOperation([first], imageLimit(1000), () => {
          chargeImage(image, 6);
          chargeImage(image, 6);
        });
      });
      const again = outcomeOf(() => {
        withOperation([first], imageLimit(1000), () => {
          chargeImage(image, 6);
        });
      });
      return [once, again];
    });
    expect(outcomes).toStrictEqual(['done', 'max-image-bytes']);
  });

  it('bounds a scope opened inside a call on its document by what the call has left, charging the call', () => {
    const outcomes = withOperation([first], budget(10), () => {
      currentMeter().charge(4);
      const inner = withScope([first], operationBudgets(budget(1000)), () => {
        const remaining = currentMeter().remaining;
        currentMeter().charge(5);
        return [remaining, outcomeOf(charging(2))];
      });
      return [inner, currentMeter().used];
    });
    expect(outcomes).toStrictEqual([[6, 'max-processed-bytes'], 11]);
  });

  it('charges a scope once from a call whose budget lies inside it both directly and through an inner scope', () => {
    const used = withScope([first, second], operationBudgets(budget(100)), () => {
      const outer = currentMeter();
      withScope([first], operationBudgets(budget(100)), () => {
        withOperation([second], budget(1000), () => {
          withOperation([first, second], budget(1000), charging(6));
        });
      });
      return outer.used;
    });
    expect(used).toBe(6);
  });

  it('refuses a declared image size past an inner room as work that never started, counting one byte past it against the outer', () => {
    const outcomes = withScope([first], operationBudgets(imageLimit(300)), () => {
      const inner = outcomeOf(() => {
        withScope([first], operationBudgets(imageLimit(100)), () => {
          withOperation([first], imageLimit(1000), () => {
            chargeImage({}, 192);
          });
        });
      });
      // The outer holds 101, so 199 more fit and one byte past them does not.
      const fits = outcomeOf(() => {
        withOperation([first], imageLimit(1000), () => {
          chargeImage({}, 199);
        });
      });
      const past = outcomeOf(() => {
        withOperation([first], imageLimit(1000), () => {
          chargeImage({}, 1);
        });
      });
      return [inner, fits, past];
    });
    expect(outcomes).toStrictEqual(['max-image-bytes', 'done', 'max-image-bytes']);
  });

  it('refuses a call or scope inside a scope that has run out before it does any work', () => {
    const outcomes = withScope([first], operationBudgets(budget(10)), () => {
      const inner = outcomeOf(() => {
        withScope([first], operationBudgets(budget(1000)), charging(11));
      });
      const started: Array<string> = [];
      const scope = outcomeOf(() => {
        withScope([first], operationBudgets(budget(1000)), () => {
          started.push('scope');
        });
      });
      const call = outcomeOf(() => {
        withOperation([first], budget(1000), () => {
          started.push('call');
        });
      });
      return [inner, scope, call, started];
    });
    expect(outcomes).toStrictEqual(['max-processed-bytes', 'max-processed-bytes', 'max-processed-bytes', []]);
  });

  it('refuses only image work in a scope whose image budget has run out, and not a later call that charges processed bytes only', () => {
    const outcomes = withScope([first], operationBudgets(imageLimit(100)), () => {
      const refused = outcomeOf(() => {
        withOperation([first], imageLimit(1000), () => {
          chargeImage({}, 192);
        });
      });
      const bytes = outcomeOf(() => {
        withOperation([first], imageLimit(1000), charging(5));
      });
      const scope = outcomeOf(() => {
        withScope([first], operationBudgets(imageLimit(1000)), charging(5));
      });
      const image = outcomeOf(() => {
        withOperation([first], imageLimit(1000), () => {
          chargeImage({}, 1);
        });
      });
      return [refused, bytes, scope, image];
    });
    expect(outcomes).toStrictEqual(['max-image-bytes', 'done', 'done', 'max-image-bytes']);
  });

  it('leaves an image whose declared size was refused uncharged, so that reading it again in the same call is refused again', () => {
    const image = {};
    const outcomes = withOperation([first], imageLimit(100), () => [
      outcomeOf(() => {
        chargeImage(image, 192);
      }),
      outcomeOf(() => {
        chargeImage(image, 192);
      }),
    ]);
    expect(outcomes).toStrictEqual(['max-image-bytes', 'max-image-bytes']);
  });

  it('restores the running operation after a scope that threw', () => {
    const used = withOperation([first], budget(100), () => {
      expect(
        outcomeOf(() => {
          withScope([second], operationBudgets(budget(1)), charging(2));
        }),
      ).toBe('max-processed-bytes');
      currentMeter().charge(3);
      return currentMeter().used;
    });
    expect(used).toBe(3);
    expect(() => currentMeter()).toThrow(OperationScopeError);
  });
});

// A document an operation works on, named for the test.
interface Owner {
  readonly name: string;
}

// In a call on a document that `around` runs, with a budget of 1,000 of its own, charges `steps`, catching a refusal, then makes a call on the same document from inside it: how the charge ended, how the nested call ended, and whether the nested call started.
const nestedAfter = (around: (owner: Owner, run: () => Array<unknown>) => Array<unknown>, steps: number): Array<unknown> => {
  const owner: Owner = { name: 'document' };
  let started = false;
  return around(owner, () =>
    withOperation([owner], budget(1000), () => {
      const charged = outcomeOf(charging(steps));
      const nested = outcomeOf(() => {
        withOperation([owner], budget(1000), () => {
          started = true;
        });
      });
      return [charged, nested, started];
    }),
  );
};

// What `run` returns under a cap of `limit` on `owners`, and how the capped call ended: once the cap has run out, even when `run` caught its refusal, the capped call throws it on return.
const capThen = <T>(owners: ReadonlyArray<Owner>, limit: number, run: () => T): [T | undefined, string] => {
  let value: T | undefined;
  const ended = outcomeOf(() => {
    withCap(owners, limit, () => {
      value = run();
    });
  });
  return [value, ended];
};

// The outer call alone, under a cap of 10 on its document, and inside a budget scope of 10 on it, at the limit that binds or one step past it.
const nestedOutcomes = (past: number) => ({
  call: nestedAfter((_, run) => run(), 1000 + past),
  cap: nestedAfter((owner, run) => capThen([owner], 10, run), 10 + past),
  scope: nestedAfter((owner, run) => withScope([owner], operationBudgets(budget(10)), run), 10 + past),
});

// A page with one stroke, and an array whose parse charges far more than the walk of the page.
const strokedPage = textPdfBytes({
  pages: [{ content: '0 0 m 10 10 l S' }],
  objects: [{ number: 100, body: `[${Array.from({ length: 3000 }, (_, index) => String(index % 97)).join(' ')}]` }],
});
const largeArray = pdfReference(100, 0);

// What `run` charges on a fresh copy of the stroked page, in a budget of its own.
const strokedSpent = (run: (document: LoadedDocument) => void): number => {
  const document = loadDocument(strokedPage);
  const held = operationBudgets(budget(Number.MAX_SAFE_INTEGER));
  withScope([document], held, () => {
    run(document);
  });
  return held.meter.used;
};

// What a walk of the stroked page charges, and what reading the array does.
const strokedCosts = {
  walk: strokedSpent(document => walkPaints(document, 0, () => 'stop')),
  array: strokedSpent(document => document.get(largeArray)),
};

// A walk whose visitor reads the array, which runs the limit out, catches the refusal and then reads the page, which the walk has cached, adds an object and sets one made before: how the walk and each of the four ended.
const visitAfterRefusal = (document: LoadedDocument, walk: (visit: () => 'stop') => void): Array<string> => {
  const made = document.object(pdfInteger(0));
  const outcomes: Array<string> = [];
  const visit = (): 'stop' => {
    outcomes.push(
      outcomeOf(() => document.get(largeArray)),
      outcomeOf(() => document.get(document.page(0).reference)),
      outcomeOf(() => document.object(pdfInteger(1))),
      outcomeOf(() => {
        document.set(made, pdfInteger(2));
      }),
    );
    return 'stop';
  };
  return [
    outcomeOf(() => {
      walk(visit);
    }),
    ...outcomes,
  ];
};

// A capped walk of the stroked page whose visitor reads the array once and catches a refusal: how the read and the walk ended.
const walked = (maxProcessedBytes: number): Array<string> => {
  const document = loadDocument(strokedPage);
  let read = '';
  const walk = outcomeOf(() => {
    walkPaints(
      document,
      0,
      () => {
        read = outcomeOf(() => document.get(largeArray));
        return 'stop';
      },
      { maxProcessedBytes },
    );
  });
  return [read, walk];
};

// Under a cap of 10, a call on the capped document charges 10 or 11 against its cap of 10, catching a refusal, then reaches the document again through a call on another one.
const hop = (steps: number): Array<unknown> => {
  const capped: Owner = { name: 'capped' };
  const other: Owner = { name: 'other' };
  const started: Array<string> = [];
  const [inner] = capThen([capped], 10, () =>
    withOperation([capped], budget(1000), () => [
      outcomeOf(charging(steps)),
      outcomeOf(() => {
        withOperation([other], budget(1000), () => {
          withOperation([capped], budget(1000), () => {
            started.push('capped');
          });
        });
      }),
    ]),
  );
  return [inner, started];
};

// A capped walk of the stroked page whose visitor reads the array in an entry of a budget of 1,000, which refuses the parse after counting it in full, and catches that refusal.
const walkedInBudget = (maxProcessedBytes: number): Array<string> => {
  const document = loadDocument(strokedPage);
  let read = '';
  const walk = outcomeOf(() => {
    walkPaints(
      document,
      0,
      () => {
        read = outcomeOf(() => createBudget([document], { maxProcessedBytes: 1000 }).run(() => document.get(largeArray)));
        return 'stop';
      },
      { maxProcessedBytes },
    );
  });
  return [read, walk];
};

describe('a call nested in a call on the same document', () => {
  it('is refused before it starts once a budget entry or a cap the outer call charges has run out, and runs while that budget is at its limit', () => {
    expect([nestedOutcomes(0), nestedOutcomes(1)]).toStrictEqual([
      { call: ['done', 'done', true], cap: [['done', 'done', true], 'done'], scope: ['done', 'done', true] },
      {
        // Outside any budget or cap, a call that shares a budget which has run out starts, and is refused at its first charge.
        call: ['max-processed-bytes', 'done', true],
        cap: [['max-processed-bytes', 'max-processed-bytes', false], 'max-processed-bytes'],
        scope: ['max-processed-bytes', 'max-processed-bytes', false],
      },
    ]);
  });

  it('refuses a capped walk whose callback caught the refusal of its cap, at the cap and one byte under it', () => {
    const cost = strokedCosts.walk + strokedCosts.array;
    expect([walked(cost), walked(cost - 1)]).toStrictEqual([
      ['done', 'done'],
      ['max-processed-bytes', 'max-processed-bytes'],
    ]);
  });

  it('refuses a call on the capped document made through a call on another document before it starts once the cap has run out', () => {
    expect([hop(10), hop(11)]).toStrictEqual([
      [['done', 'done'], ['capped']],
      [['max-processed-bytes', 'max-processed-bytes'], []],
    ]);
  });

  it('throws the cap refusal from a capped walk whose visitor caught another budget refusal for work past the cap, and returns at the cap', () => {
    const cost = strokedCosts.walk + strokedCosts.array;
    expect([walkedInBudget(cost), walkedInBudget(cost - 1)]).toStrictEqual([
      ['max-processed-bytes', 'done'],
      ['max-processed-bytes', 'max-processed-bytes'],
    ]);
  });

  it('lets an error of the visitor itself through a capped walk whose cap ran out, rather than the cap refusal', () => {
    const document = loadDocument(strokedPage);
    const thrown = (() => {
      try {
        walkPaints(
          document,
          0,
          () => {
            outcomeOf(() => document.get(largeArray));
            throw new TypeError('the visitor failed');
          },
          { maxProcessedBytes: strokedCosts.walk + 10 },
        );
      } catch (error: unknown) {
        return error;
      }
      return undefined;
    })();
    expect(thrown).toBeInstanceOf(TypeError);
  });

  it('after a callback catches a refusal, still reads cached objects and edits outside any budget, and refuses them inside a budget or under a cap', () => {
    const limit = strokedCosts.walk + strokedCosts.array - 1;
    const own = loadDocument(strokedPage, { maxProcessedBytes: limit });
    const budgeted = loadDocument(strokedPage);
    const capped = loadDocument(strokedPage);
    expect([
      visitAfterRefusal(own, visit => walkPaints(own, 0, visit)),
      visitAfterRefusal(budgeted, visit => createBudget([budgeted], { maxProcessedBytes: limit }).run(() => walkPaints(budgeted, 0, visit))),
      visitAfterRefusal(capped, visit => walkPaints(capped, 0, visit, { maxProcessedBytes: limit })),
    ]).toStrictEqual([
      ['done', 'max-processed-bytes', 'done', 'done', 'done'],
      ['done', 'max-processed-bytes', 'max-processed-bytes', 'max-processed-bytes', 'max-processed-bytes'],
      // The capped walk itself throws the cap's error after its visitor caught it.
      ['max-processed-bytes', 'max-processed-bytes', 'max-processed-bytes', 'max-processed-bytes', 'max-processed-bytes'],
    ]);
  });

  it('after a callback catches a refusal, still reads cached objects and edits on a document with no budget or cap of its own while one runs on another document', () => {
    const limit = strokedCosts.walk + strokedCosts.array - 1;
    const inBudget = loadDocument(strokedPage, { maxProcessedBytes: limit });
    const underCap = loadDocument(strokedPage, { maxProcessedBytes: limit });
    const other = loadDocument(strokedPage);
    expect([
      visitAfterRefusal(inBudget, visit => createBudget([other]).run(() => walkPaints(inBudget, 0, visit))),
      visitAfterRefusal(underCap, visit =>
        walkPaints(
          other,
          0,
          () => {
            walkPaints(underCap, 0, visit);
            return 'stop';
          },
          { maxProcessedBytes: Number.MAX_SAFE_INTEGER },
        ),
      ),
    ]).toStrictEqual([
      ['done', 'max-processed-bytes', 'done', 'done', 'done'],
      ['done', 'max-processed-bytes', 'done', 'done', 'done'],
    ]);
  });
});

describe('a cap inside a call on two documents', () => {
  it('counts the reads of its own document and not those of the other, which still charge the shared call', () => {
    const capped: Owner = { name: 'capped' };
    const other: Owner = { name: 'other' };
    // The cap's 10 allow 4 and 6 on its document and not one step more, whatever the other document reads meanwhile.
    const outcomes = withOperation([capped, other], budget(1000), () => {
      const shared = currentMeter();
      const inner = capThen([capped], 10, () =>
        withOperation([capped], budget(1000), () => {
          currentMeter().charge(4);
          return [
            outcomeOf(() => {
              withOperation([other], budget(1000), charging(20));
            }),
            outcomeOf(() => {
              withOperation([capped], budget(1000), charging(6));
            }),
            outcomeOf(() => {
              withOperation([capped], budget(1000), charging(1));
            }),
          ];
        }),
      );
      return [inner, shared.used];
    });
    expect(outcomes).toStrictEqual([[['done', 'done', 'max-processed-bytes'], 'max-processed-bytes'], 31]);
  });

  it('keeps the cap off a budget entry or a structure budget on the other document, and on a cap opened before the call keeps it on every read of the call', () => {
    const capped: Owner = { name: 'capped' };
    const other: Owner = { name: 'other' };
    // Inside a call on both documents, with a cap of 10 on one opened inside it: work on the other document in an entry or under a structure budget.
    const otherWork = withOperation([capped, other], budget(1000), () =>
      capThen([capped], 10, () =>
        withOperation([capped], budget(1000), () => [
          outcomeOf(() => {
            withScope([other], operationBudgets(budget(1000)), () => {
              withOperation([other], budget(1000), charging(20));
            });
          }),
          outcomeOf(() => {
            withinBudget(structureBytesBudget(1000), () => {
              withOperation([other], budget(1000), charging(20));
            });
          }),
        ]),
      ),
    );
    // A cap of 10 on one document opened before a call on both: the call charges 4, and a call on the other document nested in it 6 or 7 more.
    const before = (steps: number): Array<unknown> =>
      capThen([other], 10, () =>
        withOperation([capped, other], budget(1000), () => {
          currentMeter().charge(4);
          return outcomeOf(() => {
            withOperation([capped], budget(1000), charging(steps));
          });
        }),
      );
    expect([otherWork, before(6), before(7)]).toStrictEqual([
      [['done', 'done'], 'done'],
      ['done', 'done'],
      ['max-processed-bytes', 'max-processed-bytes'],
    ]);
  });

  it('lets a read of the other document run once the cap has run out, and refuses a read of its own document made from it before it starts', () => {
    const capped: Owner = { name: 'capped' };
    const other: Owner = { name: 'other' };
    const outcomes = withOperation([capped, other], budget(1000), () => {
      const shared = currentMeter();
      const started: Array<string> = [];
      const inner = capThen([capped], 10, () =>
        withOperation([capped], budget(1000), () => {
          const ranOut = outcomeOf(charging(11));
          const read = outcomeOf(() => {
            withOperation([other], budget(1000), () => {
              started.push('other');
              currentMeter().charge(5);
              withOperation([capped], budget(1000), () => {
                started.push('capped');
              });
            });
          });
          return [ranOut, read];
        }),
      );
      return [inner, started, shared.used];
    });
    expect(outcomes).toStrictEqual([[['max-processed-bytes', 'max-processed-bytes'], 'max-processed-bytes'], ['other'], 16]);
  });

  it('runs a budget entry on the other document once the cap has run out, as it runs a call there, and refuses one on the capped document before it starts', () => {
    const capped: Owner = { name: 'capped' };
    const other: Owner = { name: 'other' };
    // The capped document's read charges 10 or 11 against the cap of 10; then an entry and a call on the other document each charge 5, and an entry on the capped document charges nothing.
    const afterCharging = (steps: number): Array<unknown> =>
      withOperation([capped, other], budget(1000), () =>
        capThen([capped], 10, () =>
          withOperation([capped], budget(1000), () => [
            outcomeOf(charging(steps)),
            outcomeOf(() => {
              withScope([other], operationBudgets(budget(1000)), charging(5));
            }),
            outcomeOf(() => {
              withOperation([other], budget(1000), charging(5));
            }),
            outcomeOf(() => {
              withScope([capped], operationBudgets(budget(1000)), charging(0));
            }),
          ]),
        ),
      );
    expect([afterCharging(10), afterCharging(11)]).toStrictEqual([
      [['done', 'done', 'done', 'done'], 'done'],
      [['max-processed-bytes', 'done', 'done', 'max-processed-bytes'], 'max-processed-bytes'],
    ]);
  });

  it('keeps the cap off a structure budget opened under a read of the other document', () => {
    const capped: Owner = { name: 'capped' };
    const other: Owner = { name: 'other' };
    // Under a read of the other document, 20 under a structure budget, which the cap of 10 on the capped document does not count.
    const underOther = withOperation([capped, other], budget(1000), () =>
      capThen([capped], 10, () =>
        outcomeOf(() => {
          withOperation([other], budget(1000), () => {
            withinBudget(structureBytesBudget(1000), charging(20));
          });
        }),
      ),
    );
    // Under a read of the capped document, with a cap of 10 on the other one: its own cap of 1,000 binds, at its limit and one step past it.
    const underCapped = (steps: number): Array<unknown> =>
      withOperation([capped, other], budget(1000), () =>
        withCap([other], 10, () =>
          capThen([capped], 1000, () =>
            outcomeOf(() => {
              withOperation([capped], budget(10_000), () => {
                withinBudget(structureBytesBudget(10_000), charging(steps));
              });
            }),
          ),
        ),
      );
    expect([underOther, underCapped(1000), underCapped(1001)]).toStrictEqual([
      ['done', 'done'],
      ['done', 'done'],
      ['max-processed-bytes', 'max-processed-bytes'],
    ]);
  });

  it('counts a read of the other document made under a structure budget against that budget, at its limit and one step past it', () => {
    const capped: Owner = { name: 'capped' };
    const other: Owner = { name: 'other' };
    const read = (limit: number): Array<unknown> => {
      const structure = structureBytesBudget(limit);
      const outcome = withOperation([capped, other], budget(1000), () =>
        withCap([capped], 10, () =>
          withOperation([capped], budget(1000), () =>
            withinBudget(structure, () =>
              outcomeOf(() => {
                withOperation([other], budget(1000), charging(20));
              }),
            ),
          ),
        ),
      );
      return [outcome, structure.used];
    };
    expect([read(20), read(19)]).toStrictEqual([
      ['done', 20],
      ['max-structure-bytes', 20],
    ]);
  });
});
