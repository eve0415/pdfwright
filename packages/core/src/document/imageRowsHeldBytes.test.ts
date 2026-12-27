import type { PdfReference } from '../object/pdfObject.ts';
import type { RenderPageOptions } from '../render/renderPage.ts';
import type { ImageRowsOptions } from './imageRows.ts';
import type { LoadedDocument, LoadOptions } from './loadDocument.ts';

import { describe, expect, it } from 'vitest';

import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { deflateZlib } from '../flate/deflate.ts';
import { pdfInteger, pdfReference } from '../object/pdfObject.ts';
import { HeldBytes } from '../operation/heldBytes.ts';
import { renderPage, renderPageInterpreted } from '../render/renderPage.ts';
import { dcRefinementJpeg } from '../testing/jpegFixture.ts';
import { latin1Text, streamBody } from '../testing/pdfBuilder.ts';
import { textPdfBytes } from '../testing/textPdf.ts';

import { createBudget } from './budget.ts';
import { loadDocument } from './loadDocument.ts';

// Eight PNG predictor rows of 12 bytes, each led by the None tag (ISO 32000-1:2008, 7.4.4.4), which make four image rows of 24 bytes.
const PNG_ROWS = Uint8Array.from({ length: 8 * 13 }, (_, index) => (index % 13 === 0 ? 0 : (index * 7) % 256));
// Two PNG predictor rows of 300 one-byte samples, each led by the None tag, which make two image rows of 300 bytes.
const LONG_PNG_ROWS = Uint8Array.from({ length: 2 * 301 }, (_, index) => (index % 301 === 0 ? 0 : (index * 5) % 256));
// Two TIFF Predictor 2 rows of 300 one-byte samples.
const TIFF_ROWS = Uint8Array.from({ length: 600 }, (_, index) => (index * 11) % 256);
// A progressive grey frame of 16 by 16 samples in two scans, which keeps 128 bytes of coefficients for each of its four data units.
const JPEG = dcRefinementJpeg(2);

const IMAGE = '/Type/XObject/Subtype/Image/BitsPerComponent 8';

// Page 0 shows one glyph of a font with no program, so that a render asks fontProvider for it, and page 1 has no Resources, which leaves one warning at load. Object 101 is a FlateDecode image of 8 by 4 DeviceRGB samples whose PNG predictor rows, of an indirect Columns 104, are half its rows; object 102 the JPEG behind FlateDecode and object 99 behind DCTDecode alone; object 103 an ASCIIHexDecode then FlateDecode image of 300 by 2 DeviceGray samples with TIFF Predictor 2; object 98, numbered below 104 so that the cross-reference index keeps its size, a FlateDecode image of 300 by 2 DeviceGray samples whose PNG predictor rows, longer than the 256 bytes a row grows from, are its rows.
const BYTES = textPdfBytes({
  pages: [{ content: 'BT 1 1 Td /F 1 Tf (A) Tj ET', resources: '/Font<</F 100 0 R>>', entries: '/CropBox[0 0 4 2]' }, {}],
  objects: [
    {
      number: 98,
      body: streamBody(
        `${IMAGE}/Width 300/Height 2/ColorSpace/DeviceGray/Filter/FlateDecode/DecodeParms<</Predictor 12/Columns 300>>`,
        latin1Text(deflateZlib(LONG_PNG_ROWS)),
      ),
    },
    { number: 99, body: streamBody(`${IMAGE}/Width 16/Height 16/ColorSpace/DeviceGray/Filter/DCTDecode`, latin1Text(JPEG)) },
    { number: 100, body: '<</Type/Font/Subtype/TrueType/BaseFont/Missing/Encoding/WinAnsiEncoding/FirstChar 65/LastChar 65/Widths[500]>>' },
    {
      number: 101,
      body: streamBody(
        `${IMAGE}/Width 8/Height 4/ColorSpace/DeviceRGB/Filter/FlateDecode/DecodeParms<</Predictor 12/Colors 3/Columns 104 0 R>>`,
        latin1Text(deflateZlib(PNG_ROWS)),
      ),
    },
    { number: 102, body: streamBody(`${IMAGE}/Width 16/Height 16/ColorSpace/DeviceGray/Filter[/FlateDecode/DCTDecode]`, latin1Text(deflateZlib(JPEG))) },
    {
      number: 103,
      body: streamBody(
        `${IMAGE}/Width 300/Height 2/ColorSpace/DeviceGray/Filter[/ASCIIHexDecode/FlateDecode]/DecodeParms[null<</Predictor 2/Columns 300>>]`,
        deflateZlib(TIFF_ROWS).toHex(),
      ),
    },
    { number: 104, body: '4' },
  ],
});

const FLATE_PNG = pdfReference(101, 0);
const FLATE_LONG_PNG = pdfReference(98, 0);
const FLATE_JPEG = pdfReference(102, 0);
const JPEG_ONLY = pdfReference(99, 0);
const HEX_FLATE_TIFF = pdfReference(103, 0);

// What the document holds that no earlier call changes, as every image below counts it: its cross-reference index of 105 object numbers at 16 bytes, the one warning it kept at load at 1,280 and the integer object `loaded` adds, 128 bytes for its entry and 96 for its value.
const DOCUMENT_BYTES = 105 * 16 + 1280 + 224;

// The document, loaded under `options` with no parsed object kept between reads, so that no cache counts anything, and with one edited object.
const loaded = (options: LoadOptions = {}): LoadedDocument => {
  const document = loadDocument(BYTES, { parsedObjectCacheBytes: 0, maxDecodedBytes: 5000, ...options });
  document.object(pdfInteger(7));
  return document;
};

// What opening the rows of `reference` under `options` gives: its heldBytes, or the class and reason of what it throws, with the object numbers it reports to onIndirectRead and the processed bytes it charges a budget.
const opened = (document: LoadedDocument, reference: PdfReference, options: ImageRowsOptions = {}) => {
  const follows: Array<number> = [];
  const budget = createBudget([document]);
  const onIndirectRead = (followed: Readonly<PdfReference>): void => {
    follows.push(followed.objectNumber);
  };
  let outcome: number | readonly [string, string];
  try {
    outcome = budget.run(() => document.imageRows(reference, { ...options, onIndirectRead }).heldBytes);
  } catch (error: unknown) {
    outcome = [error instanceof ResourceLimitError ? 'ResourceLimitError' : String(error), error instanceof ResourceLimitError ? error.reason : ''];
  }
  return { outcome, follows, spent: budget.processedBytes.spent };
};

const REFUSED = ['ResourceLimitError', 'max-held-bytes'] as const;

// The bytes the parsed-object caches count in `held`.
const cachedIn = (held: HeldBytes): number =>
  held.accounts.filter(({ holder }) => holder === 'The parsed-object caches').reduce((total, account) => total + account.countedBytes, 0);

// Load options that set the document cap to `bound` and leave the load unbounded, so that only the calls on the document can be refused.
const cap = (bound: number): LoadOptions => ({ maxHeldBytes: bound, maxLoadHeldBytes: Number.POSITIVE_INFINITY });

// What opening FLATE_PNG under `options` gives on a document capped at `bound`.
const capped = (bound: number, options: ImageRowsOptions) => opened(loaded(cap(bound)), FLATE_PNG, options).outcome;

describe('imageRows heldBytes', () => {
  it.each([
    // FlateDecode's stage of 288.25 KiB, the predictor's stage of 128 KiB, its tagged row of 13 bytes and the row above of 12, and the image row of 24 being cut.
    ['a FlateDecode image with a PNG predictor whose rows differ from the image rows', FLATE_PNG, {}, 295_168 + 131_072 + 25 + 24],
    // FlateDecode's stage, the predictor's stage, its tagged row of 301 bytes and the row above of 300, kept beside it once it has grown to its whole length, and the image row of 300 being cut.
    ['a FlateDecode image with a PNG predictor whose rows grow past 256 bytes', FLATE_LONG_PNG, {}, 295_168 + 131_072 + 601 + 300],
    // ASCIIHexDecode's stage of 128 KiB and FlateDecode's, the predictor's stage, its row of 300 bytes beside the 256 it grows from, and the image row of 300.
    ['an ASCIIHexDecode then FlateDecode image with TIFF Predictor 2', HEX_FLATE_TIFF, {}, 131_072 + 295_168 + 131_072 + 256 + 300 + 300],
    // The FlateDecode output at maxDecodedBytes, the coefficients of four data units at 128 bytes and the decoder's MCU row of 144 bytes.
    ['a progressive JPEG after FlateDecode', FLATE_JPEG, {}, 5000 + 512 + 144],
    ['the same under a smaller maxFilterOutputBytes, which takes the FlateDecode output at it', FLATE_JPEG, { maxFilterOutputBytes: 3000 }, 3000 + 512 + 144],
    ['the same under a larger maxFilterOutputBytes, which leaves it at maxDecodedBytes', FLATE_JPEG, { maxFilterOutputBytes: 7000 }, 5000 + 512 + 144],
    // No filter before DCTDecode, so no decoded input: the encoded data is the document's.
    ['the same JPEG behind DCTDecode alone', JPEG_ONLY, {}, 512 + 144],
  ])('counts %s, with what the document holds', (_, reference, options, own) => {
    expect(opened(loaded(), reference, options).outcome).toBe(own + DOCUMENT_BYTES);
  });

  it('reads the same rows under a maxHeldBytes it reaches as under none', () => {
    const document = loaded();
    const rows = [...document.imageRows(FLATE_PNG)];
    expect([...document.imageRows(FLATE_PNG, { maxHeldBytes: 429_473 })]).toStrictEqual(rows);
    expect(rows.map(row => row.length)).toStrictEqual([24, 24, 24, 24]);
  });
});

describe('imageRows maxHeldBytes', () => {
  it('refuses one byte below heldBytes before any data is read, having followed and charged what an open at heldBytes does', () => {
    const at = opened(loaded(), FLATE_PNG, { maxHeldBytes: 429_473 });
    const below = opened(loaded(), FLATE_PNG, { maxHeldBytes: 429_472 });
    expect(at).toStrictEqual({ outcome: 429_473, follows: [104], spent: at.spent });
    expect(below).toStrictEqual({ outcome: REFUSED, follows: [104], spent: at.spent });
  });

  it('takes 0 as a bound, which refuses every read', () => {
    expect(opened(loaded(), FLATE_PNG, { maxHeldBytes: 0 }).outcome).toStrictEqual(REFUSED);
  });

  it('refuses a JPEG behind FlateDecode before decoding it when the FlateDecode output at its limit does not fit, and once its headers are read when the coefficients do not', () => {
    const own = 5000 + DOCUMENT_BYTES;
    const before = opened(loaded(), FLATE_JPEG, { maxHeldBytes: own - 1 });
    const after = opened(loaded(), FLATE_JPEG, { maxHeldBytes: own + 512 + 144 - 1 });
    const at = opened(loaded(), FLATE_JPEG, { maxHeldBytes: own + 512 + 144 });
    // The FlateDecode filter's input and output, the JPEG's 142 bytes, and the two items of Filter, 128 each, which the decode reads again, are charged only by the reads that decode it, and neither the coefficients nor a row by any.
    const decode = deflateZlib(JPEG).length + 256 + JPEG.length;
    expect([before.outcome, after.outcome, at.outcome]).toStrictEqual([REFUSED, REFUSED, own + 512 + 144]);
    expect([after.spent - before.spent, at.spent - before.spent]).toStrictEqual([decode, decode]);
  });

  it('takes the smaller of its own bound and the document cap, which bounds a call that sets none', () => {
    expect([capped(429_473, {}), capped(429_472, {})]).toStrictEqual([429_473, REFUSED]);
    expect([capped(429_472, { maxHeldBytes: 429_473 }), capped(429_473, { maxHeldBytes: 429_472 }), capped(429_473, { maxHeldBytes: 429_473 })]).toStrictEqual([
      REFUSED,
      REFUSED,
      429_473,
    ]);
  });

  it.each([
    ['-1', -1],
    ['1.5', 1.5],
    ['null', null],
    ['a string', '429473'],
  ])('refuses %s as maxHeldBytes', (_, value) => {
    const document = loaded();
    const options = Object.defineProperty({} satisfies ImageRowsOptions, 'maxHeldBytes', { value, enumerable: true });
    expect(() => document.imageRows(FLATE_PNG, options)).toThrow(InvalidArgumentError);
    expect(() => document.imageRows(FLATE_PNG, options)).toThrow(expect.objectContaining({ reason: 'stream-options' }));
  });
});

describe('imageRows maxHeldBytes inside a bounded render', () => {
  const OPTIONS: RenderPageOptions = { size: { kind: 'resolution', pixelsPerInch: 72 } };
  // What the image of FLATE_PNG holds of its own, which the render already counts what the document holds beside.
  const OWN = 429_473 - DOCUMENT_BYTES;

  // What a render of page 0 bounded at `maxBytes`, whose ledger the test keeps, holds when fontProvider is asked and the parsed objects its caches count then, with, when `open`, what opening the rows of FLATE_PNG from fontProvider gives and what those caches count after it.
  const heldAtFont = (load: LoadOptions, maxBytes = Number.MAX_SAFE_INTEGER, open = false) => {
    const document = loaded(load);
    const held = new HeldBytes({ maxBytes, reason: 'max-held-bytes', call: 'renderPage' });
    let seen: readonly [number, number, number | readonly [string, string] | undefined, number] = [0, 0, undefined, 0];
    const fontProvider = (): undefined => {
      const before = [held.usedBytes, cachedIn(held)] as const;
      const outcome = open ? opened(document, FLATE_PNG).outcome : undefined;
      seen = [...before, outcome, cachedIn(held)];
      return undefined;
    };
    renderPageInterpreted(document, 0, { ...OPTIONS, fontProvider }, () => undefined, undefined, held);
    return seen;
  };

  // The heldBytes of the rows opened from fontProvider, or the class and reason of what the open throws, in a render of page 0 bounded by `render` and `load`.
  const fromFont = (render: RenderPageOptions, load: LoadOptions): number | readonly [string, string] | undefined => {
    const document = loaded(load);
    let outcome: number | readonly [string, string] | undefined;
    const fontProvider = (): undefined => {
      outcome = opened(document, FLATE_PNG).outcome;
      return undefined;
    };
    renderPage(document, 0, { ...OPTIONS, ...render, fontProvider });
    return outcome;
  };

  it('opens when the room left in the render is what the read holds of its own, and refuses one byte less, whether the render or the document sets the bound', () => {
    const [used, caches] = heldAtFont({});
    // The render's own holders and the document's 3,184, recorded, with no parsed object kept.
    expect([used, caches]).toStrictEqual([11_545, 0]);
    expect([fromFont({ maxHeldBytes: used + OWN }, {}), fromFont({ maxHeldBytes: used + OWN - 1 }, {})]).toStrictEqual([429_473, REFUSED]);
    expect([fromFont({}, cap(used + OWN)), fromFont({}, cap(used + OWN - 1))]).toStrictEqual([429_473, REFUSED]);
  });

  it('makes the parsed objects the render keeps drop to make room, and refuses only when the room after that is less than the read holds of its own', () => {
    const keep = { parsedObjectCacheBytes: 8_388_608 } as const satisfies LoadOptions;
    const [used, caches] = heldAtFont(keep);
    // The same holders and the parsed objects kept, recorded, so that the room left before they drop is less than the read holds of its own.
    expect([used, caches]).toStrictEqual([11_545 + 15_088, 15_088]);
    expect([heldAtFont(keep, used - caches + OWN, true), heldAtFont(keep, used - caches + OWN - 1, true)]).toStrictEqual([
      [used, caches, 429_473, 0],
      [used, caches, REFUSED, 0],
    ]);
  });
});
