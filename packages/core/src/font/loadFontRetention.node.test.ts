import type { PdfDictionaryEntries, PdfDirectObject, PdfObject } from '../object/pdfObject.ts';
import type { TestObject } from '../testing/pdfBuilder.ts';
import type { CMapProvider } from './cmap/cmapProvider.ts';
import type { FontGlyph, FontModel, VerticalMetrics } from './fontModel.ts';

import { describe, expect, it } from 'vitest';

import { interpretPage } from '../content/interpreter.ts';
import { internalsOf } from '../document/documentInternals.ts';
import { loadDocument } from '../document/loadDocument.ts';
import { extractText } from '../inspect/text/extractText.ts';
import { pdfDictionary, pdfInteger, pdfName, pdfReference } from '../object/pdfObject.ts';
import { currentMeter } from '../operation/operation.ts';
import { inOperation } from '../testing/inOperation.ts';
import { latin1Bytes, latin1Text, streamBody } from '../testing/pdfBuilder.ts';
import { syntheticTrueType } from '../testing/syntheticTrueType.ts';
import { textPdfBytes } from '../testing/textPdf.ts';

import { MAX_FONT_CACHE_BYTES } from './boundedFonts.ts';
import { MAX_DROPPED_RECORD_BYTES } from './droppedFontRecords.ts';
import { FontCache } from './fontCache.ts';
import { fontDictionaryForm } from './fontValueComparison.ts';
import { fontKey, MAX_CACHED_CODES } from './loadFont.ts';
import { fontDocument } from './testing/fontDocument.ts';

const isCollector = (value: unknown): value is () => void => typeof value === 'function';

// The node project starts its workers with --expose-gc.
const collect = async (): Promise<void> => {
  const gc: unknown = Object.getOwnPropertyDescriptor(globalThis, 'gc')?.value;
  if (!isCollector(gc)) {
    throw new Error('the node project must expose gc');
  }
  // A WeakRef keeps its target until the job that made or read it has ended, so each collection runs in a later task.
  for (let pass = 0; pass < 5; pass += 1) {
    await new Promise(resolve => {
      setTimeout(resolve, 0);
    });
    gc();
  }
};

// Node's process.memoryUsage takes no arguments and returns an object.
const isMemoryUsage = (value: unknown): value is () => object => typeof value === 'function';

// The bytes of the heap and of ArrayBuffers in use after two collections, which only the node project can count.
const heldBytes = (): number => {
  const gc: unknown = Object.getOwnPropertyDescriptor(globalThis, 'gc')?.value;
  if (!isCollector(gc)) {
    throw new Error('the node project must expose gc');
  }
  gc();
  gc();
  // Node defines globalThis.process with a getter.
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'process');
  const node: unknown = descriptor?.get === undefined ? descriptor?.value : descriptor.get.call(globalThis);
  if (typeof node !== 'object' || node === null || !('memoryUsage' in node) || !isMemoryUsage(node.memoryUsage)) {
    throw new Error('process.memoryUsage is not available');
  }
  const usage = node.memoryUsage();
  if (!('heapUsed' in usage) || typeof usage.heapUsed !== 'number' || !('arrayBuffers' in usage) || typeof usage.arrayBuffers !== 'number') {
    throw new Error('process.memoryUsage gives no heapUsed or arrayBuffers');
  }
  return usage.heapUsed + usage.arrayBuffers;
};

// heldBytes after collections that each run in a later task, as in `collect`: in the task that ran the work, two collections sometimes still counted the 3.4 MB of W entries a call had just released, or about 25 MB that a test before had released.
const settledBytes = async (): Promise<number> => {
  await collect();
  return heldBytes();
};

// A FontCache that keeps a weak reference to each model it returns, in the order it returns them.
class WatchedFontCache extends FontCache {
  readonly models: Array<WeakRef<FontModel>> = [];

  override font(...args: Parameters<FontCache['font']>): FontModel {
    const model = super.font(...args);
    this.models.push(new WeakRef(model));
    return model;
  }
}

const FORMS = 3150;
const FONTS_PER_FORM = 10;
const GROUP = 20;

// The XObject subdictionary and the content of a form or page that draws `kids`.
interface Calls {
  readonly names: string;
  readonly content: string;
}

const calls = (kids: ReadonlyArray<number>): Calls => ({
  names: kids.map((kid, index) => `/${index.toString(36)} ${String(kid)} 0 R`).join(''),
  content: kids.map((_, index) => `/${index.toString(36)} Do`).join(' '),
});

// A page drawing FORMS forms through levels of forms of at most GROUP forms each; each form's Font subdictionary, an indirect object, holds FONTS_PER_FORM direct simple fonts with no program, and its content selects each once with Tf, so the page selects FORMS × FONTS_PER_FORM distinct fonts.
const manyFontsPage = (): Uint8Array => {
  const objects: Array<{ number: number; body: string }> = [];
  const names = Array.from({ length: FONTS_PER_FORM }, (_, index) => index.toString(36));
  let level: Array<number> = [];
  for (let form = 0; form < FORMS; form++) {
    const number = 1000 + form * 2;
    objects.push(
      { number: number + 1, body: `<<${names.map(name => `/${name}<</Subtype/Type1/BaseFont/Helvetica>>`).join('')}>>` },
      {
        number,
        body: streamBody(`/Type/XObject/Subtype/Form/BBox[0 0 1 1]/Resources<</Font ${String(number + 1)} 0 R>>`, names.map(name => `/${name} 1 Tf`).join(' ')),
      },
    );
    level.push(number);
  }
  let next = 20_000;
  while (level.length > GROUP) {
    const up: Array<number> = [];
    for (let start = 0; start < level.length; start += GROUP) {
      const { names: kids, content } = calls(level.slice(start, start + GROUP));
      objects.push({ number: next, body: streamBody(`/Type/XObject/Subtype/Form/BBox[0 0 1 1]/Resources<</XObject<<${kids}>>>>`, content) });
      up.push(next++);
    }
    level = up;
  }
  const page = calls(level);
  return textPdfBytes({ pages: [{ content: page.content, resources: `/XObject<<${page.names}>>`, mediaBox: '0 0 10 10' }], objects });
};

const COMPOSITE_FONTS = 24;
const SENTINEL = 9999;

// A page whose content saves the graphics state with q COMPOSITE_FONTS times, each time selecting its own Type 0 font and showing MAX_CACHED_CODES distinct codes in it, and then draws image SENTINEL, so that every font is held by a saved state while the image is read.
const compositeFontsPage = (): Uint8Array => {
  let codes = '';
  for (let code = 0; code < MAX_CACHED_CODES; code++) {
    codes += code.toString(16).padStart(4, '0');
  }
  const objects = [
    { number: SENTINEL, body: streamBody('/Type/XObject/Subtype/Image/Width 1/Height 1/BitsPerComponent 8/ColorSpace/DeviceGray', '\u0080') },
    { number: 101, body: '<</Type/Font/Subtype/CIDFontType0/BaseFont/X/CIDSystemInfo<</Registry(Adobe)/Ordering(Identity)/Supplement 0>>/DW 500>>' },
  ];
  let fonts = '';
  let content = '';
  for (let font = 0; font < COMPOSITE_FONTS; font++) {
    objects.push({ number: 200 + font, body: '<</Type/Font/Subtype/Type0/BaseFont/X/Encoding/Identity-H/DescendantFonts[101 0 R]>>' });
    fonts += `/F${String(font)} ${String(200 + font)} 0 R`;
    content += `q BT /F${String(font)} 1 Tf <${codes}> Tj ET\n`;
  }
  content += `/S Do\n${'Q\n'.repeat(COMPOSITE_FONTS)}`;
  return textPdfBytes({ pages: [{ content, resources: `/Font<<${fonts}>>/XObject<</S ${String(SENTINEL)} 0 R>>`, mediaBox: '0 0 10 10' }], objects });
};

const DESCENDANT = '<</Type/Font/Subtype/CIDFontType0/BaseFont/X/CIDSystemInfo<</Registry(Adobe)/Ordering(Identity)/Supplement 0>>/DW 500>>';
const TYPE0 = '<</Type/Font/Subtype/Type0/BaseFont/X/Encoding/Identity-H/DescendantFonts[101 0 R]>>';

// The bytes of MAX_CACHED_CODES distinct 2-byte codes, high byte first.
const distinctCodes = (): Uint8Array =>
  Uint8Array.from({ length: 2 * MAX_CACHED_CODES }, (_, index) => (index % 2 === 0 ? Math.floor(index / 512) : (index / 2) % 256));

// A weak reference to the first glyph `font` makes for `string`.
const glyphOf = (font: FontModel, string: Uint8Array): WeakRef<object> | undefined => {
  const shown = inOperation(() => font.glyphs(string, Number.POSITIVE_INFINITY, { checks: 0 }));
  const [glyph] = shown.kind === 'glyphs' ? shown.glyphs : [];
  return glyph === undefined ? undefined : new WeakRef(glyph);
};

// Font `number` of `cache`, read inside an operation.
const readFont = (cache: FontCache, number: number): FontModel => inOperation(() => cache.font(pdfReference(number, 0), `${String(number)}.0`));

// The processed bytes `run` charges.
const charged = (run: () => void): number =>
  inOperation(() => {
    const before = currentMeter().used;
    run();
    return currentMeter().used - before;
  });

// The bytes held for each of `count` copies of the font `body`, read through one cache that keeps them all and used by `use`, with the parsed-object cache off so that each font holds its own dictionaries; and the bytes the cache counts for one copy, as a least-recently-used cache charges them when it reads the font again after another font, counting MAX_FONT_CACHE_BYTES, dropped it.
const heldAndCounted = async (body: string, count: number, use: (font: FontModel) => void): Promise<readonly [number, number]> => {
  const pad = { number: 999, body: `<</Type/Font/Subtype/Type1/BaseFont/Helvetica/Pad[${'0 '.repeat(Math.ceil(MAX_FONT_CACHE_BYTES / 72))}]>>` };
  const objects = [...Array.from({ length: count }, (_, index) => ({ number: 1000 + index, body })), pad];
  const source = internalsOf(loadDocument(textPdfBytes({ pages: [{ content: '' }], objects }), { parsedObjectCacheBytes: 0, maxObjectValues: 1_000_000 }));
  if (source === undefined) {
    throw new Error('the document has no internals');
  }
  const dropping = new FontCache(source, undefined, 'least-recently-used');
  use(readFont(dropping, 1000));
  readFont(dropping, 999);
  const reread = charged(() => readFont(dropping, 1000));
  const fresh = new FontCache(source, undefined, 'whole-call');
  readFont(fresh, 999);
  const counted = reread - charged(() => readFont(fresh, 1000));
  const before = await settledBytes();
  const cache = new FontCache(source, undefined, 'whole-call');
  const models = Array.from({ length: count }, (_, index) => readFont(cache, 1000 + index));
  for (const model of models) {
    use(model);
  }
  const held = ((await settledBytes()) - before) / count;
  return [models.length === count ? held : 0, counted];
};

// Shows the glyph of `code` alone in a font.
const showing =
  (code: number) =>
  (font: FontModel): void => {
    inOperation(() => font.glyphs(Uint8Array.of(code), 1, { checks: 0 }));
  };

const WIDE_FONTS = 4;

// A page that selects WIDE_FONTS Type 0 fonts, each showing CID 1, whose descendants name one W of 66 groups, 1,000 CIDs apart, over one array of 1,000 widths, so that each font builds 65,536 entries of its own; then draws image SENTINEL.
const wideFontsPage = (): Uint8Array => {
  const widths = Array.from({ length: 1000 }, (_, index) => String(500 + (index % 400))).join(' ');
  const objects = [
    { number: SENTINEL, body: streamBody('/Type/XObject/Subtype/Image/Width 1/Height 1/BitsPerComponent 8/ColorSpace/DeviceGray', '\u0080') },
    { number: 301, body: `[${widths}]` },
    { number: 300, body: `[${Array.from({ length: 66 }, (_, group) => `${String(group * 1000)} 301 0 R`).join(' ')}]` },
    {
      number: 102,
      body: '<</Type/Font/Subtype/CIDFontType0/BaseFont/X/CIDSystemInfo<</Registry(Adobe)/Ordering(Identity)/Supplement 0>>/DW 1000/W 300 0 R>>',
    },
  ];
  let fonts = '';
  let content = 'BT ';
  for (let font = 0; font < WIDE_FONTS; font++) {
    objects.push({ number: 200 + font, body: '<</Type/Font/Subtype/Type0/BaseFont/X/Encoding/Identity-H/DescendantFonts[102 0 R]>>' });
    fonts += `/F${String(font)} ${String(200 + font)} 0 R`;
    content += `/F${String(font)} 1 Tf <0001> Tj `;
  }
  return textPdfBytes({
    pages: [{ content: `${content}ET /S Do`, resources: `/Font<<${fonts}>>/XObject<</S ${String(SENTINEL)} 0 R>>`, mediaBox: '0 0 10 10' }],
    objects,
  });
};

describe('the fonts the content interpreter keeps', () => {
  it('lets the glyphs a dropped font kept be collected while the font is still held', async () => {
    // A Type 3 font (20), a simple font (21) and a Type 0 font (22), shown first, then Type 0 fonts 30 and 31, whose glyphs of MAX_CACHED_CODES codes each take the cache past its bound.
    const objects = [
      {
        number: 20,
        body: '<</Type/Font/Subtype/Type3/FontBBox[0 0 1 1]/FontMatrix[0.001 0 0 0.001 0 0]/CharProcs<</a 40 0 R>>/Encoding<</Differences[97/a]>>/FirstChar 97/LastChar 97/Widths[500]>>',
      },
      { number: 40, body: streamBody('', '500 0 d0') },
      { number: 21, body: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>' },
      { number: 101, body: DESCENDANT },
      ...[22, 30, 31].map(number => ({ number, body: TYPE0 })),
    ];
    const source = internalsOf(loadDocument(textPdfBytes({ pages: [{ content: '' }], objects })));
    if (source === undefined) {
      throw new Error('the document has no internals');
    }
    const cache = new FontCache(source, undefined, 'least-recently-used');
    const read = (number: number): FontModel => inOperation(() => cache.font(pdfReference(number, 0), `${String(number)}.0`));
    const type3 = read(20);
    const simple = read(21);
    const composite = read(22);
    const dropped = [glyphOf(type3, latin1Bytes('a')), glyphOf(simple, latin1Bytes('A')), glyphOf(composite, Uint8Array.of(0, 65))];
    const kept = read(31);
    glyphOf(read(30), distinctCodes());
    const keptGlyph = glyphOf(kept, distinctCodes());
    await collect();
    // The test still holds the three dropped fonts, as a saved graphics state would.
    expect([
      [type3.subtype, simple.subtype, composite.subtype],
      dropped.map(glyph => glyph?.deref() === undefined),
      keptGlyph?.deref() === undefined,
    ]).toStrictEqual([['Type3', 'Type1', 'Type0'], [true, true, true], false]);
  });

  it('keeps no glyphs of the fonts it dropped while graphics states saved by q still hold them', async () => {
    let held: number | undefined;
    const loaded = loadDocument(compositeFontsPage(), {
      beforeRead: read => {
        if (read.kind === 'object' && read.objectNumber === SENTINEL) {
          held ??= heldBytes();
        }
      },
    });
    const source = internalsOf(loaded);
    if (source === undefined) {
      throw new Error('the document has no internals');
    }
    const before = await settledBytes();
    const complete = inOperation(() => interpretPage(source, 0, { fonts: new FontCache(source, undefined, 'least-recently-used') }).complete);
    if (held === undefined) {
      throw new Error('the page did not draw image SENTINEL');
    }
    expect(complete).toBe(true);
    // The cache keeps at most MAX_FONT_CACHE_BYTES counted beside the font that grows past it, about 8 MiB with its glyphs, where the glyphs of all the fonts take about 190 MiB.
    expect(held - before).toBeLessThan(2 * MAX_FONT_CACHE_BYTES);
  });

  it('keeps the fonts of a page that selects many only up to the counted bytes of its cache, the most recently selected', async () => {
    const source = internalsOf(loadDocument(manyFontsPage(), { parsedObjectCacheBytes: 0 }));
    if (source === undefined) {
      throw new Error('the document has no internals');
    }
    const fonts = new WatchedFontCache(source, undefined, 'least-recently-used');
    const complete = inOperation(() => interpretPage(source, 0, { fonts }).complete);
    await collect();
    const live = fonts.models.map(model => model.deref() !== undefined);
    const kept = live.lastIndexOf(false) + 1;
    // Each font counts 4,703 bytes, 4,096 for a simple font and 607 for its dictionary of two names, so MAX_FONT_CACHE_BYTES keeps the last 3,567 of them.
    expect([complete, live.length, live.length - kept, live.slice(kept).every(Boolean)]).toStrictEqual([true, FORMS * FONTS_PER_FORM, 3567, true]);
  });

  it('keeps nothing more for each ToUnicode text a dropped font reads again', async () => {
    const objects = [
      { number: 20, body: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica/ToUnicode 22 0 R>>' },
      { number: 22, body: streamBody('', '1 begincodespacerange <00> <FF> endcodespacerange 1 beginbfchar <41> <00660069> endbfchar') },
      // 240,000 values count more than MAX_FONT_CACHE_BYTES, so that reading this font drops font 20.
      { number: 21, body: `<</Type/Font/Subtype/Type1/BaseFont/Helvetica/Pad[${'0 '.repeat(240_000)}]>>` },
    ];
    const source = internalsOf(loadDocument(textPdfBytes({ pages: [{ content: '' }], objects }), { maxObjectValues: 1_000_000 }));
    if (source === undefined) {
      throw new Error('the document has no internals');
    }
    const cache = new FontCache(source, undefined, 'least-recently-used');
    const font = inOperation(() => cache.font(pdfReference(20, 0), '20.0'));
    inOperation(() => cache.font(pdfReference(21, 0), '21.0'));
    const shown = inOperation(() => font.glyphs(latin1Bytes('A'), 1, { checks: 0 }));
    const [glyph] = shown.kind === 'glyphs' ? shown.glyphs : [];
    if (glyph === undefined) {
      throw new Error('the font shows no glyph for A');
    }
    const readTexts = (count: number): Set<string | undefined> => inOperation(() => new Set(Array.from({ length: count }, () => font.toUnicodeText(glyph))));
    readTexts(1000);
    const before = await settledBytes();
    const texts = readTexts(200_000);
    const grown = (await settledBytes()) - before;
    // Reading the font after the sample keeps it, and so whatever it holds, alive through the sample.
    expect([texts, font.subtype]).toStrictEqual([new Set(['fi']), 'Type1']);
    // Each read builds a text of 2 code units, kept only while it is read; 200,000 reads that each kept even a pointer more would hold 1.6 MB.
    expect(grown).toBeLessThan(1_000_000);
  });

  it('holds less than 1.1 times its count, and less than 1,024 bytes more than one that keeps the glyph of code 0 alone, for a simple font that keeps the glyph of code 255 alone', async () => {
    const [first, firstCounted] = await heldAndCounted('<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>', 4000, showing(0));
    const [last, lastCounted] = await heldAndCounted('<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>', 4000, showing(255));
    expect([firstCounted, lastCounted]).toStrictEqual([5595, 5595]);
    // Each font held 0.98 to 1.00 of its count, the two within 80 bytes of each other; a store indexed by code, whose storage follows the highest code shown, held 1.50 of the count, about 2,700 bytes more for code 255.
    expect(last).toBeLessThan(1.1 * lastCounted);
    expect(last - first).toBeLessThan(1024);
  });

  it.each([
    ['shown alone', false],
    ['shown and their text read', true],
  ])('holds less than it counts for each glyph it keeps of a composite font whose collection map a provider supplies, the glyphs %s', async (_, read) => {
    // Codes 0 to 16,383 map to U+4E00 on, so that each glyph's text is a string of its own (ISO 32000-1:2008, 9.10.2, 9.10.3).
    const provider: CMapProvider = {
      cmap: name =>
        name === 'Adobe-Japan1-UCS2'
          ? latin1Bytes('1 begincodespacerange <0000> <FFFF> endcodespacerange 1 beginbfrange <0000> <FFFF> <4E00> endbfrange')
          : undefined,
    };
    const objects = [
      { number: 10, body: '<</Type/Font/Subtype/Type0/BaseFont/X/Encoding/Identity-H/DescendantFonts[11 0 R]>>' },
      { number: 11, body: '<</Type/Font/Subtype/CIDFontType0/BaseFont/X/CIDSystemInfo<</Registry(Adobe)/Ordering(Japan1)/Supplement 6>>/DW 1000>>' },
      { number: 999, body: `<</Type/Font/Subtype/Type1/BaseFont/Helvetica/Pad[${'0 '.repeat(Math.ceil(MAX_FONT_CACHE_BYTES / 72))}]>>` },
    ];
    const source = internalsOf(loadDocument(textPdfBytes({ pages: [{ content: '' }], objects }), { parsedObjectCacheBytes: 0, maxObjectValues: 1_000_000 }));
    if (source === undefined) {
      throw new Error('the document has no internals');
    }
    // The bytes font 10 counts when the pad font drops it, after `show` ran on it.
    const countedAfter = (cache: FontCache, show: (font: FontModel) => void): number => {
      let counted = 0;
      const stop = cache.onDrop((model, bytes) => {
        counted += model.key === '10.0' ? bytes : 0;
      });
      show(readFont(cache, 10));
      readFont(cache, 999);
      stop();
      return counted;
    };
    const unshown = countedAfter(new FontCache(source, provider, 'least-recently-used'), () => undefined);
    const cache = new FontCache(source, provider, 'least-recently-used');
    const font = readFont(cache, 10);
    const before = await settledBytes();
    const texts = inOperation(() => {
      const shown = font.glyphs(distinctCodes(), Number.POSITIVE_INFINITY, { checks: 0 });
      return shown.kind === 'glyphs' && read ? new Set(shown.glyphs.map(glyph => glyph.encodingText)).size : 0;
    });
    const held = ((await settledBytes()) - before) / MAX_CACHED_CODES;
    const counted = (countedAfter(cache, () => undefined) - unshown) / MAX_CACHED_CODES;
    expect([texts, font.collectionMap]).toStrictEqual([read ? MAX_CACHED_CODES : 0, { name: 'Adobe-Japan1-UCS2', available: true }]);
    // Each glyph counted 624 bytes and held 508 to 525, 534 to 552 once its text was read, with its fields in the object, and 532 to 533, 583 to 587 once its text was read, with its fields in a property array apart from it, the layout V8 chose after this file's tests of copied font dictionaries and of what a model keeps of its dictionaries had run first; when each held an accessor of its own for its text, it held about 1,370, and 1,420 once its text was read.
    expect(held).toBeLessThan(counted);
  });

  it('holds no more than it counts for a font whose Encoding names 256 glyphs of 127 bytes each, none of them shown', async () => {
    const names = Array.from({ length: 256 }, (_, index) => `/u${index.toString(16).padStart(126, '0')}`).join('');
    const [held, counted] = await heldAndCounted(`<</Type/Font/Subtype/Type1/BaseFont/Helvetica/Encoding<</Differences[0${names}]>>>>`, 1000, () => undefined);
    expect(counted).toBe(64_934);
    expect(held).toBeLessThan(counted);
  });

  it('keeps nothing for the codes that the ToUnicode CMap of a dropped font does not map', async () => {
    const objects = [
      { number: 20, body: '<</Type/Font/Subtype/Type0/BaseFont/X/Encoding/Identity-H/DescendantFonts[101 0 R]/ToUnicode 22 0 R>>' },
      { number: 101, body: DESCENDANT },
      { number: 22, body: streamBody('', '1 begincodespacerange <0000> <FFFF> endcodespacerange 1 beginbfchar <0041> <0042> endbfchar') },
      // 240,000 values count more than MAX_FONT_CACHE_BYTES, so that reading this font drops font 20.
      { number: 21, body: `<</Type/Font/Subtype/Type1/BaseFont/Helvetica/Pad[${'0 '.repeat(240_000)}]>>` },
    ];
    const source = internalsOf(loadDocument(textPdfBytes({ pages: [{ content: '' }], objects }), { maxObjectValues: 1_000_000 }));
    if (source === undefined) {
      throw new Error('the document has no internals');
    }
    const cache = new FontCache(source, undefined, 'least-recently-used');
    const font = readFont(cache, 20);
    readFont(cache, 21);
    const codes = Uint8Array.from({ length: 2 * 65_536 }, (_, index) => (index % 2 === 0 ? Math.floor(index / 512) : (index / 2) % 256));
    const shown = inOperation(() => font.glyphs(codes, Number.POSITIVE_INFINITY, { checks: 0 }));
    const glyphs = shown.kind === 'glyphs' ? shown.glyphs : [];
    const before = await settledBytes();
    const mapped = inOperation(() => glyphs.filter(glyph => font.toUnicodeText(glyph) !== undefined).length);
    const grown = (await settledBytes()) - before;
    // Reading the font after the sample keeps it, and so whatever it holds, alive through the sample.
    expect([glyphs.length, mapped, font.subtype]).toStrictEqual([65_536, 1, 'Type0']);
    // 65,536 entries of at least 28 bytes each would hold 1.8 MB.
    expect(grown).toBeLessThan(500_000);
  });

  it('keeps the W entries it builds for the call and lets them be collected once the call returns', async () => {
    let during: number | undefined;
    const loaded = loadDocument(wideFontsPage(), {
      parsedObjectCacheBytes: 0,
      beforeRead: read => {
        if (read.kind === 'object' && read.objectNumber === SENTINEL) {
          during ??= heldBytes();
        }
      },
    });
    const source = internalsOf(loaded);
    if (source === undefined) {
      throw new Error('the document has no internals');
    }
    const before = await settledBytes();
    const complete = inOperation(() => interpretPage(source, 0, { fonts: new FontCache(source, undefined, 'least-recently-used') }).complete);
    const after = (await settledBytes()) - before;
    if (during === undefined) {
      throw new Error('the page did not draw image SENTINEL');
    }
    // Reading the document after the sample keeps it, and so whatever it holds, alive through the sample.
    expect([complete, internalsOf(loaded) === source]).toStrictEqual([true, true]);
    // The four fonts' 262,144 entries held about 3.6 MB while the page was interpreted, and about 0.3 MB stayed held after.
    expect(during - before).toBeGreaterThan(2_000_000);
    expect(after).toBeLessThan(1_000_000);
  });
  it('holds the records of the fonts it dropped within the bytes it counts for them, however many fonts it drops', async () => {
    const source = internalsOf(
      loadDocument(textPdfBytes({ pages: [{ content: '' }], objects: [{ number: 20, body: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>' }] }), {
        parsedObjectCacheBytes: 0,
      }),
    );
    if (source === undefined) {
      throw new Error('the document has no internals');
    }
    const cache = new FontCache(source, undefined, 'least-recently-used');
    let read = 0;
    // Reads font 20 under the keys of direct fonts of 1 to 4 byte resource names until `count` keys have been read; each font counts 4,891 bytes, so the cache keeps the last 3,430 and records each font it drops.
    const readUpTo = (count: number): void => {
      inOperation(() => {
        for (; read < count; read++) {
          cache.font(pdfReference(20, 0), fontKey(pdfDictionary(), '1000.0', latin1Bytes(read.toString(36))));
        }
      });
    };
    readUpTo(3430);
    const kept = await settledBytes();
    readUpTo(60_000);
    const half = (await settledBytes()) - kept;
    readUpTo(120_000);
    const full = (await settledBytes()) - kept;
    // Using the cache after the sample keeps it, and so its records, alive through the sample.
    expect(cache).toBeInstanceOf(FontCache);
    // 56,570 and 116,570 records of these keys would count more than MAX_DROPPED_RECORD_BYTES many times over; a record of a key of 20 characters counts 612 bytes, so the cache keeps about 6,850 of them while it adds and forgets others.
    expect(half).toBeLessThanOrEqual(MAX_DROPPED_RECORD_BYTES);
    expect(full).toBeLessThanOrEqual(MAX_DROPPED_RECORD_BYTES);
  });
});

const CID_FONT_TYPE0 = '/Type/Font/Subtype/CIDFontType0/BaseFont/X/CIDSystemInfo<</Registry(Adobe)/Ordering(Identity)/Supplement 0>>/DW 500';
const DESCENDANT_FONTS = pdfName('DescendantFonts').bytes;
const CID_SYSTEM_INFO = pdfName('CIDSystemInfo').bytes;
const FONT_DESCRIPTOR = pdfName('FontDescriptor').bytes;

const entriesOf = (value: PdfObject | undefined): PdfDictionaryEntries => {
  if (value?.kind !== 'dictionary') {
    throw new Error(`the value is ${value?.kind ?? 'absent'}, not a dictionary`);
  }
  return value.entries;
};

// The dictionary that is the first item of the array `value`.
const firstEntries = (value: PdfObject | undefined): PdfDictionaryEntries => {
  if (value?.kind !== 'array') {
    throw new Error(`the value is ${value?.kind ?? 'absent'}, not an array`);
  }
  return entriesOf(value.items[0]);
};

// The bytes of 2-byte codes, high byte first.
const twoByteCodes = (...values: ReadonlyArray<number>): Uint8Array => Uint8Array.from(values.flatMap(value => [Math.floor(value / 256), value % 256]));

const shownGlyphs = (font: FontModel, string: Uint8Array): ReadonlyArray<FontGlyph> => {
  const shown = inOperation(() => font.glyphs(string, Number.POSITIVE_INFINITY, { checks: 0 }));
  if (shown.kind !== 'glyphs') {
    throw new Error(`the string does not split: ${shown.kind}`);
  }
  return shown.glyphs;
};

// A Type 0 font, object 10, whose descendant holds the metrics array `metric` directly, written in the font or as object 101.
interface MetricFont {
  readonly font: string;
  readonly objects: ReadonlyArray<TestObject>;
  readonly descendant: number | undefined;
  readonly metric: 'W' | 'W2';
}

// The metrics a font gives the glyphs of a string: their widths, or their vertical metrics.
type Metrics = ReadonlyArray<number | VerticalMetrics | undefined>;

const METRIC_FONTS: ReadonlyArray<readonly [string, MetricFont, (font: FontModel) => Metrics, Metrics]> = [
  [
    'a W array in a descendant written in the font dictionary',
    {
      font: `<</Type/Font/Subtype/Type0/BaseFont/X/Encoding/Identity-H/DescendantFonts[<<${CID_FONT_TYPE0}/W[1[600 700]3 4 800]>>]>>`,
      objects: [],
      descendant: undefined,
      metric: 'W',
    },
    font => shownGlyphs(font, twoByteCodes(1, 2, 3, 4, 5)).map(glyph => glyph.width),
    [0.6, 0.7, 0.8, 0.8, 0.5],
  ],
  [
    'a W2 array in a descendant written in the font dictionary',
    {
      font: `<</Type/Font/Subtype/Type0/BaseFont/X/Encoding/Identity-V/DescendantFonts[<<${CID_FONT_TYPE0}/W2[1[-900 300 880]2 3 -800 400 900]>>]>>`,
      objects: [],
      descendant: undefined,
      metric: 'W2',
    },
    font => shownGlyphs(font, twoByteCodes(1, 2, 3, 4)).map(glyph => glyph.vertical),
    [
      { w1: -0.9, vx: 0.3, vy: 0.88 },
      { w1: -0.8, vx: 0.4, vy: 0.9 },
      { w1: -0.8, vx: 0.4, vy: 0.9 },
      { w1: -1, vx: 0.25, vy: 0.88 },
    ],
  ],
  [
    'a W array in a descendant written as an object of its own',
    {
      font: '<</Type/Font/Subtype/Type0/BaseFont/X/Encoding/Identity-H/DescendantFonts[101 0 R]>>',
      objects: [{ number: 101, body: `<<${CID_FONT_TYPE0}/W[1[600 700]3 4 800]>>` }],
      descendant: 101,
      metric: 'W',
    },
    font => shownGlyphs(font, twoByteCodes(1, 2, 3, 4, 5)).map(glyph => glyph.width),
    [0.6, 0.7, 0.8, 0.8, 0.5],
  ],
];

// Reads font 10 of `font`, given as the direct dictionary a parse of object 10 gives, through a least-recently-used cache, in a document that holds only the object parsed last in an operation and none between operations; the descendant is parsed last before the read, so that the font reads that copy, and object 13 is parsed after it, so that the document drops both. Only a weak reference to the metrics array leaves this function, with the cache and its model, and whether the model's descendant holds the CIDSystemInfo value of the descendant parsed here.
const readWithWeakMetrics = ({ font, objects, descendant, metric }: MetricFont) => {
  const source = fontDocument([{ number: 10, body: font }, ...objects, { number: 13, body: '<</Filler 1>>' }], { parsedObjectCacheBytes: 0 });
  return inOperation(() => {
    const value = source.objects.deref(pdfReference(10, 0));
    if (value?.kind !== 'dictionary') {
      throw new Error('object 10 is not a dictionary');
    }
    const written = descendant === undefined ? firstEntries(value.entries.get(DESCENDANT_FONTS)) : entriesOf(source.objects.deref(pdfReference(descendant, 0)));
    const array = written.get(pdfName(metric).bytes);
    if (array === undefined) {
      throw new Error(`the descendant has no ${metric}`);
    }
    const weak = new WeakRef(array);
    const cache = new FontCache(source, undefined, 'least-recently-used');
    const model = cache.font(value, 'direct font');
    const same = model.descendant?.dictionary.get(CID_SYSTEM_INFO) === written.get(CID_SYSTEM_INFO);
    source.objects.deref(pdfReference(13, 0));
    return { weak, cache, model, same };
  });
};

const METRIC_ITEMS = 20_000;
// An image drawn before SENTINEL, so that the document, which holds only the object parsed last in an operation and none between operations, holds it rather than a font when SENTINEL is read.
const PARSED_LAST = 9998;

// Reads WIDE_FONTS Type 0 fonts, objects 200 on, each given as the direct dictionary a parse of its object gives, whose descendant, written in it, holds a W of -1 followed by METRIC_ITEMS empty dictionaries, which builds no W entry, through one least-recently-used cache; object 13 is parsed last, so that the document keeps none of them. Only a weak reference to the items of each W array leaves this function, with the cache.
const readWideFonts = () => {
  const fonts = Array.from({ length: WIDE_FONTS }, (_, index) => ({
    number: 200 + index,
    body: `<</Type/Font/Subtype/Type0/BaseFont/X/Encoding/Identity-H/DescendantFonts[<<${CID_FONT_TYPE0}/W[-1 ${'<<>>'.repeat(METRIC_ITEMS)}]>>]>>`,
  }));
  const source = fontDocument([...fonts, { number: 13, body: '<</Filler 1>>' }], { parsedObjectCacheBytes: 0, maxObjectValues: 1_000_000 });
  return inOperation(() => {
    const cache = new WatchedFontCache(source, undefined, 'least-recently-used');
    const weak = fonts.map(({ number }): [number, WeakRef<object>] => {
      const value = source.objects.deref(pdfReference(number, 0));
      if (value?.kind !== 'dictionary') {
        throw new Error(`object ${String(number)} is not a dictionary`);
      }
      const array = firstEntries(value.entries.get(DESCENDANT_FONTS)).get(pdfName('W').bytes);
      if (array?.kind !== 'array') {
        throw new Error('the descendant has no W array');
      }
      cache.font(value, `${String(number)}.0`);
      return [number, new WeakRef(array.items)];
    });
    source.objects.deref(pdfReference(13, 0));
    return { weak, cache };
  });
};

// Reads a Type 0 font given as the direct dictionary a parse of object 31 gives, whose descendant, written in it, holds a direct W, through a least-recently-used cache, then, after an edit of object 30, which no font reads, selects it with the equal value a parse of object 32 gives; object 13 is parsed last, so that the document keeps neither value. Only weak references to each value and to the items of its W array leave this function, with the cache, its model, whether the equal value gave the same model, and the comparisons the cache made.
const readCopiedFont = () => {
  const body = `<</Type/Font/Subtype/Type0/BaseFont/X/Encoding/Identity-H/DescendantFonts[<<${CID_FONT_TYPE0}/W[1[600 700]3 4 800]>>]>>`;
  const source = fontDocument(
    [
      { number: 30, body: '1' },
      { number: 31, body },
      { number: 32, body },
      { number: 13, body: '<</Filler 1>>' },
    ],
    { parsedObjectCacheBytes: 0 },
  );
  return inOperation(() => {
    const parsed = (number: number): [PdfDirectObject, WeakRef<object>, WeakRef<object>] => {
      const value = source.objects.deref(pdfReference(number, 0));
      if (value?.kind !== 'dictionary') {
        throw new Error(`object ${String(number)} is not a dictionary`);
      }
      const array = firstEntries(value.entries.get(DESCENDANT_FONTS)).get(pdfName('W').bytes);
      if (array?.kind !== 'array') {
        throw new Error('the descendant has no W array');
      }
      return [value, new WeakRef(value), new WeakRef(array.items)];
    };
    const cache = new FontCache(source, undefined, 'least-recently-used');
    const [original, ...originalWeak] = parsed(31);
    const model = cache.font(original, 'direct font');
    source.objects.set(pdfReference(30, 0), pdfInteger(2));
    const [equal, ...equalWeak] = parsed(32);
    const same = cache.font(equal, 'direct font') === model;
    source.objects.deref(pdfReference(13, 0));
    return { weak: [...originalWeak, ...equalWeak], cache, model, same, compared: { ...cache.compared } };
  });
};

// A TrueType program whose cmap maps U+0041 to glyph 1 and U+3042 to glyph 2.
const CMAP_PROGRAM = syntheticTrueType({
  name: 'Mapped',
  glyphs: [{ advance: 500 }, { advance: 600 }, { advance: 700 }],
  characters: [
    [0x41, 1],
    [0x30_42, 2],
  ],
});

// A Type 0 font with a CIDFontType2 descendant written in it, whose descriptor, written in the descendant, embeds program 12 and holds `pad` more.
const cidFontType2 = (pad: string): string =>
  `<</Type/Font/Subtype/Type0/BaseFont/X/Encoding/Identity-H/DescendantFonts[<</Type/Font/Subtype/CIDFontType2/BaseFont/X/CIDSystemInfo<</Registry(Adobe)/Ordering(Identity)/Supplement 0>>/FontDescriptor<</Type/FontDescriptor/FontName/X/Flags 4/FontFile2 12 0 R${pad}>>>>]>>`;

// Reads font 10, a CIDFontType2 font, given as the direct dictionary a parse of object 10 gives, through a whole-call cache, in a document that holds only the object parsed last in an operation and none between operations, and then parses object 13 so that the document drops the font. Only the model's embeddedCmap and a weak reference to its descriptor dictionary leave this function.
const readEmbeddedCmapAlone = () => {
  const source = fontDocument(
    [
      { number: 10, body: cidFontType2('') },
      { number: 12, body: streamBody('', latin1Text(CMAP_PROGRAM)) },
      { number: 13, body: '<</Filler 1>>' },
    ],
    { parsedObjectCacheBytes: 0 },
  );
  return inOperation(() => {
    const value = source.objects.deref(pdfReference(10, 0));
    if (value?.kind !== 'dictionary') {
      throw new Error('object 10 is not a dictionary');
    }
    const weak = new WeakRef(entriesOf(firstEntries(value.entries.get(DESCENDANT_FONTS)).get(FONT_DESCRIPTOR)));
    const { embeddedCmap } = new FontCache(source, undefined, 'whole-call').font(value, 'direct font');
    source.objects.deref(pdfReference(13, 0));
    return { weak, embeddedCmap };
  });
};

const CMAP_FONTS = 40;
const DESCRIPTOR_ITEMS = 5000;

// A page that selects CMAP_FONTS Type 0 fonts, objects 200 on, each a CIDFontType2 font whose descriptor holds an array of DESCRIPTOR_ITEMS empty dictionaries, and shows one code in each; then draws images PARSED_LAST and SENTINEL.
const paddedDescriptorsPage = (): Uint8Array => {
  const objects: Array<TestObject> = [
    { number: SENTINEL, body: streamBody('/Type/XObject/Subtype/Image/Width 1/Height 1/BitsPerComponent 8/ColorSpace/DeviceGray', '\u0080') },
    { number: PARSED_LAST, body: streamBody('/Type/XObject/Subtype/Image/Width 1/Height 1/BitsPerComponent 8/ColorSpace/DeviceGray', '\u0080') },
    { number: 12, body: streamBody('', latin1Text(CMAP_PROGRAM)) },
  ];
  let fonts = '';
  let content = 'BT ';
  for (let font = 0; font < CMAP_FONTS; font++) {
    objects.push({ number: 200 + font, body: cidFontType2(`/Pad[${'<<>>'.repeat(DESCRIPTOR_ITEMS)}]`) });
    fonts += `/F${String(font)} ${String(200 + font)} 0 R`;
    content += `/F${String(font)} 1 Tf <0001> Tj `;
  }
  return textPdfBytes({
    pages: [
      {
        content: `${content}ET /P Do /S Do`,
        resources: `/Font<<${fonts}>>/XObject<</P ${String(PARSED_LAST)} 0 R/S ${String(SENTINEL)} 0 R>>`,
        mediaBox: '0 0 10 10',
      },
    ],
    objects,
  });
};

describe('what a font model keeps of the dictionaries it was read from', () => {
  it.each(METRIC_FONTS)('lets %s be collected while the cache keeps the model, which gives the metrics the array lists', async (_, font, read, expected) => {
    const { weak, cache, model, same } = readWithWeakMetrics(font);
    await collect();
    expect([same, weak.deref() === undefined, read(model)]).toStrictEqual([true, true, expected]);
    expect(cache).toBeInstanceOf(FontCache);
  });

  it('lets each direct W array be collected while the font cache keeps the fonts read from the dictionaries that hold them', async () => {
    const { weak, cache } = readWideFonts();
    await collect();
    expect(weak.map(([number, array]) => [number, array.deref() === undefined])).toStrictEqual([
      [200, true],
      [201, true],
      [202, true],
      [203, true],
    ]);
    expect(cache.models.map(font => font.deref()?.key)).toStrictEqual(['200.0', '201.0', '202.0', '203.0']);
  });

  it('holds neither the value a direct Type 0 font whose descendant holds a direct W was read from nor the equal value it was last selected with, while the cache keeps the model, which gives the widths the W lists', async () => {
    const { weak, cache, model, same, compared } = readCopiedFont();
    await collect();
    expect([
      same,
      compared.comparisons,
      weak.map(value => value.deref() === undefined),
      shownGlyphs(model, twoByteCodes(1, 2, 3, 4, 5)).map(glyph => glyph.width),
    ]).toStrictEqual([true, 1, [true, true, true, true], [0.6, 0.7, 0.8, 0.8, 0.5]]);
    expect(cache).toBeInstanceOf(FontCache);
  });

  it("lets a CIDFontType2 font's descriptor written in its descendant be collected while its embeddedCmap is kept, which still reads the program's cmap", async () => {
    const { weak, embeddedCmap } = readEmbeddedCmapAlone();
    await collect();
    const reading = inOperation(() => embeddedCmap());
    expect([
      weak.deref() === undefined,
      reading?.kind === 'cmap'
        ? [reading.cmap.platform, reading.cmap.encoding, reading.cmap.format, [0x41, 0x30_42, 0x42].map(reading.cmap.glyph), reading.cmap.characters(2)]
        : reading?.kind,
    ]).toStrictEqual([true, [3, 1, 4, [1, 2, undefined], [0x30_42]]]);
  });

  it('holds the descriptors of the CIDFontType2 fonts extractText shows only while its font cache keeps them', async () => {
    let held: number | undefined;
    const loaded = loadDocument(paddedDescriptorsPage(), {
      parsedObjectCacheBytes: 0,
      maxObjectValues: 1_000_000,
      beforeRead: read => {
        if (read.kind === 'object' && read.objectNumber === SENTINEL) {
          held ??= heldBytes();
        }
      },
    });
    const before = await settledBytes();
    const text = extractText(loaded, 0);
    if (held === undefined) {
      throw new Error('the page did not draw image SENTINEL');
    }
    expect(text.glyphs).toHaveLength(CMAP_FONTS);
    // Each descriptor counts about 1.5 MB, so the font cache keeps about 11 of the fonts, which held about 16.4 MB while the page was interpreted; the 40 descriptors that the embeddedCmap of each shown font kept held about 54.3 MB.
    expect(held - before).toBeLessThan(30_000_000);
  });
});

describe('the lifetime of a copied font dictionary', () => {
  it('lets the copy and form of a dropped font be collected while its original is still reachable', async () => {
    const { cache, original, copy, form } = inOperation(() => {
      const font = '<</Type/Font/Subtype/Type0/BaseFont/X/Encoding/Identity-H/DescendantFonts[<<' + CID_FONT_TYPE0 + '/W[1[600]]>>]>>';
      const pad = '<</Type/Font/Subtype/Type1/BaseFont/Helvetica/Pad[' + '0 '.repeat(Math.ceil(MAX_FONT_CACHE_BYTES / 72)) + ']>>';
      const source = fontDocument(
        [
          { number: 10, body: font },
          { number: 13, body: pad },
        ],
        { parsedObjectCacheBytes: 0, maxObjectValues: 1_000_000 },
      );
      const original = source.objects.deref(pdfReference(10, 0));
      if (original?.kind !== 'dictionary') {
        throw new Error('font 10 is not a dictionary');
      }
      const cache = new FontCache(source, undefined, 'least-recently-used');
      const model = cache.font(original, 'direct font');
      const bytes = fontDictionaryForm(model.dictionary).bytes;
      if (bytes === undefined) {
        throw new Error('font 10 has no canonical form');
      }
      readFont(cache, 13);
      return { cache, original, copy: new WeakRef(model.dictionary), form: new WeakRef(bytes) };
    });
    await collect();
    const released = [copy.deref(), form.deref()];
    const loaded = inOperation(() => cache.font(original, 'direct font'));
    expect([released, shownGlyphs(loaded, twoByteCodes(1)).map(glyph => glyph.width)]).toStrictEqual([[undefined, undefined], [0.6]]);
  });
});

const SIMPLE_FONT = '<</Type/Font/Subtype/Type1/BaseFont/Helvetica/FirstChar 65/LastChar 65/Widths[600]>>';

// Reads a simple font given as the direct dictionary a parse of object 31 gives through a least-recently-used cache, which keeps that value since the model holds its entries, then, after an edit of object 30, which no font reads, selects it with the equal values parses of objects 32 and 33 give, in that order; object 14 is parsed last, so that the document keeps none of them. Only weak references to the model and the three values leave this function, with the cache, whether each selection gave the model, and the comparisons the cache made.
const selectWithEqualValues = () => {
  const source = fontDocument(
    [
      { number: 30, body: '1' },
      ...[31, 32, 33].map(number => ({ number, body: SIMPLE_FONT })),
      { number: 13, body: `<</Type/Font/Subtype/Type1/BaseFont/Helvetica/Pad[${'0 '.repeat(Math.ceil(MAX_FONT_CACHE_BYTES / 72))}]>>` },
      { number: 14, body: '<</Filler 1>>' },
    ],
    { parsedObjectCacheBytes: 0, maxObjectValues: 1_000_000 },
  );
  return inOperation(() => {
    const parsed = (number: number): PdfDirectObject => {
      const value = source.objects.deref(pdfReference(number, 0));
      if (value?.kind !== 'dictionary') {
        throw new Error(`object ${String(number)} is not a dictionary`);
      }
      return value;
    };
    const cache = new FontCache(source, undefined, 'least-recently-used');
    const original = parsed(31);
    const model = cache.font(original, 'direct font');
    source.objects.set(pdfReference(30, 0), pdfInteger(2));
    const equal = parsed(32);
    const latest = parsed(33);
    const same = [cache.font(equal, 'direct font') === model, cache.font(latest, 'direct font') === model];
    source.objects.deref(pdfReference(14, 0));
    return { cache, same, comparisons: cache.compared.comparisons, weak: [model, original, equal, latest].map(value => new WeakRef<object>(value)) };
  });
};

describe('the values a direct font is selected with', () => {
  it('holds the value the font was read from while the cache keeps the font, holds neither equal value it was selected with after an edit, and holds none of them once the font is dropped', async () => {
    const { cache, same, comparisons, weak } = selectWithEqualValues();
    await collect();
    const kept = weak.map(value => value.deref() !== undefined);
    readFont(cache, 13);
    await collect();
    // The model, the value it was read from, and the two equal values.
    expect([same, comparisons, kept, weak.map(value => value.deref() !== undefined)]).toStrictEqual([
      [true, true],
      2,
      [true, true, false, false],
      [false, false, false, false],
    ]);
  });
});

describe('an invalid direct font', () => {
  it('lets a non-dictionary value be collected while its font model stays in the cache', async () => {
    const { weakValue, weakItems, cache, model } = inOperation(() => {
      const source = fontDocument(
        [
          { number: 10, body: '[1 2 3]' },
          { number: 13, body: '4' },
        ],
        { parsedObjectCacheBytes: 0 },
      );
      const value = source.objects.deref(pdfReference(10, 0));
      if (value?.kind !== 'array') {
        throw new Error('object 10 is not an array');
      }
      const cache = new FontCache(source, undefined, 'least-recently-used');
      const model = cache.font(value, 'direct font');
      source.objects.deref(pdfReference(13, 0));
      return { weakValue: new WeakRef(value), weakItems: new WeakRef(value.items), cache, model };
    });
    await collect();
    expect([weakValue.deref(), weakItems.deref(), model.subtype]).toStrictEqual([undefined, undefined, 'other']);
    expect(cache).toBeInstanceOf(FontCache);
  });
});
