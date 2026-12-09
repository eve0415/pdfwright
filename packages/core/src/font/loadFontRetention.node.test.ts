import type { FontModel } from './fontModel.ts';

import { describe, expect, it } from 'vitest';

import { interpretPage } from '../content/interpreter.ts';
import { internalsOf } from '../document/documentInternals.ts';
import { loadDocument } from '../document/loadDocument.ts';
import { currentMeter } from '../document/operation.ts';
import { pdfDictionary, pdfReference } from '../object/pdfObject.ts';
import { inOperation } from '../testing/inOperation.ts';
import { latin1Bytes, streamBody } from '../testing/pdfBuilder.ts';
import { textPdfBytes } from '../testing/textPdf.ts';

import { FontCache, fontKey, MAX_CACHED_CODES, MAX_DROPPED_RECORD_BYTES, MAX_FONT_CACHE_BYTES } from './loadFont.ts';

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
const heldAndCounted = (body: string, count: number, use: (font: FontModel) => void): readonly [number, number] => {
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
  const before = heldBytes();
  const cache = new FontCache(source, undefined, 'whole-call');
  const models = Array.from({ length: count }, (_, index) => readFont(cache, 1000 + index));
  for (const model of models) {
    use(model);
  }
  const held = (heldBytes() - before) / count;
  return [models.length === count ? held : 0, counted];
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

  it('keeps no glyphs of the fonts it dropped while graphics states saved by q still hold them', () => {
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
    const before = heldBytes();
    const complete = inOperation(() => interpretPage(source, 0, { fonts: new FontCache(source, undefined, 'least-recently-used') }).complete);
    // The cache keeps at most MAX_FONT_CACHE_BYTES counted beside the font that grows past it, about 8 MiB with its glyphs, where the glyphs of all the fonts take about 190 MiB.
    expect([complete, held === undefined ? undefined : held - before < 2 * MAX_FONT_CACHE_BYTES]).toStrictEqual([true, true]);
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

  it('keeps nothing more for each ToUnicode text a dropped font reads again', () => {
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
    const before = heldBytes();
    const texts = readTexts(200_000);
    // Each read builds a text of 2 code units, kept only while it is read; 200,000 reads that each kept even a pointer more would hold 1.6 MB.
    expect([texts, heldBytes() - before < 1_000_000]).toStrictEqual([new Set(['fi']), true]);
  });

  it('holds no more than it counts for a simple font that keeps the glyph of code 255 alone', () => {
    const [held, counted] = heldAndCounted('<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>', 4000, font => {
      inOperation(() => font.glyphs(Uint8Array.of(255), 1, { checks: 0 }));
    });
    expect([counted, held < counted]).toStrictEqual([5595, true]);
  });

  it('holds no more than it counts for a font whose Encoding names 256 glyphs of 127 bytes each, none of them shown', () => {
    const names = Array.from({ length: 256 }, (_, index) => `/u${index.toString(16).padStart(126, '0')}`).join('');
    const [held, counted] = heldAndCounted(`<</Type/Font/Subtype/Type1/BaseFont/Helvetica/Encoding<</Differences[0${names}]>>>>`, 1000, () => undefined);
    expect([counted, held < counted]).toStrictEqual([64_934, true]);
  });

  it('keeps nothing for the codes that the ToUnicode CMap of a dropped font does not map', () => {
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
    const before = heldBytes();
    const mapped = inOperation(() => glyphs.filter(glyph => font.toUnicodeText(glyph) !== undefined).length);
    // 65,536 entries of at least 28 bytes each would hold 1.8 MB.
    expect([glyphs.length, mapped, heldBytes() - before < 500_000]).toStrictEqual([65_536, 1, true]);
  });

  it('keeps the W entries it builds for the call and lets them be collected once the call returns', () => {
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
    const before = heldBytes();
    const complete = inOperation(() => interpretPage(source, 0, { fonts: new FontCache(source, undefined, 'least-recently-used') }).complete);
    const after = heldBytes() - before;
    // The four fonts' 262,144 entries held about 3.6 MB while the page was interpreted, and about 0.3 MB stayed held after.
    expect([complete, during === undefined ? undefined : during - before > 2_000_000, after < 1_000_000]).toStrictEqual([true, true, true]);
  });
  it('holds the records of the fonts it dropped within the bytes it counts for them, however many fonts it drops', () => {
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
    const kept = heldBytes();
    readUpTo(60_000);
    const half = heldBytes() - kept;
    readUpTo(120_000);
    // 56,570 and 116,570 records of these keys would count more than MAX_DROPPED_RECORD_BYTES many times over, and hold about 11 MB and 22 MB; a record of a key of 20 characters whose font reads two objects, the font and the key's holder, counts 428 bytes, so the cache keeps about 9,800 of them while it adds and forgets others.
    expect([half <= MAX_DROPPED_RECORD_BYTES, heldBytes() - kept <= MAX_DROPPED_RECORD_BYTES]).toStrictEqual([true, true]);
  });
});
