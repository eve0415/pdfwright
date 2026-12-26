import type { LoadOptions } from '../document/loadDocument.ts';
import type { TestObject } from '../testing/pdfBuilder.ts';
import type { RenderWarning } from './page/renderWarnings.ts';
import type { RenderPageOptions } from './renderPage.ts';

import { describe, expect, it } from 'vitest';

import { createBudget } from '../document/budget.ts';
import { loadDocument } from '../document/loadDocument.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { deflateZlib } from '../flate/deflate.ts';
import { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import { latin1Bytes, latin1Text, streamBody } from '../testing/pdfBuilder.ts';
import { syntheticTrueType } from '../testing/syntheticTrueType.ts';
import { textPdfBytes } from '../testing/textPdf.ts';

import { renderPage } from './renderPage.ts';

const PPI_72 = { kind: 'resolution', pixelsPerInch: 72 } as const;
// Every page is 2 by 1 points, drawn at one pixel a point.
const CROP = '/CropBox[0 0 2 1]';

interface Charged {
  readonly rgba: Array<number>;
  readonly warnings: ReadonlyArray<RenderWarning>;
  readonly processed: number;
}

// What renderPage draws, warns of and charges a budget for the first page of `bytes`, loaded afresh with `load` so that no object is parsed beforehand.
const charged = (bytes: Uint8Array, options: RenderPageOptions = {}, load: LoadOptions = {}): Charged => {
  const document = loadDocument(bytes, load);
  const budget = createBudget([document]);
  const page = budget.run(() => renderPage(document, 0, { size: PPI_72, ...options }));
  return { rgba: [...page.rgba], warnings: page.warnings, processed: budget.processedBytes.spent };
};

// The pixels and warnings of a render.
const viewOf = ({ rgba, warnings }: Charged): Pick<Charged, 'rgba' | 'warnings'> => ({ rgba, warnings });

// The reason of the ResourceLimitError rendering the first page of `bytes` throws, or 'none' when it returns.
const refusal = (bytes: Uint8Array, options: RenderPageOptions): string => {
  try {
    renderPage(loadDocument(bytes), 0, { size: PPI_72, ...options });
  } catch (error: unknown) {
    if (error instanceof ResourceLimitError) {
      return error.reason;
    }
    throw error;
  }
  return 'none';
};

const DEFAULT = { keptStateScaleBytes: 33_554_432 } as const;

// Lines from x to x + 1 and back, `count` of them, one a unit of y.
const zigzag = (count: number, x: number): string => Array.from({ length: count }, (_, index) => `${String(x + (index % 2))} ${String(index)} l`).join(' ');

describe('the clipping paths a page keeps, under keptStateScaleBytes', () => {
  // A page that keeps `count` clipping paths of a lone move at once, 17 bytes each, then fills.
  const clips = (count: number): Uint8Array => textPdfBytes({ pages: [{ content: `${'0 0 m W n '.repeat(count)}0 g 0 0 2 1 re f`, entries: CROP }] });

  it('draws 1,024 clipping paths at 4,194,304 and ends 1,025 with clip-paths, which the default draws', () => {
    // 8,192 × 4,194,304 / 2^25 = 1,024 paths; their bytes, 1,025 × 17 = 17,425, stay under 4,718,592 × 4,194,304 / 2^25 = 589,824.
    const small = { keptStateScaleBytes: 4_194_304 };
    expect([refusal(clips(1024), small), refusal(clips(1025), small), refusal(clips(1025), DEFAULT)]).toStrictEqual(['none', 'clip-paths', 'none']);
    expect(() => renderPage(loadDocument(clips(1025)), 0, { size: PPI_72, ...small })).toThrow(ResourceLimitError);
  });

  // One clipping path of two closed subpaths of a move and 270 lines each: 542 points of 16 bytes and 544 verbs of one byte, 9,216 bytes.
  const twoSubpaths = textPdfBytes({ pages: [{ content: `q 0 0 m ${zigzag(270, 0)} h 5 0 m ${zigzag(270, 5)} h W n 0 g 0 0 2 1 re f Q`, entries: CROP }] });

  it('draws a clipping path of 9,216 bytes at 65,536 and ends the page with clip-paths at 65,535, which the default draws', () => {
    // 4,718,592 × 65,536 / 2^25 = 9,216 bytes, and 4,718,592 × 65,535 / 2^25 = 9,215.86, rounded down to 9,215; the count bound there, 15 or 16 paths, does not bind one path.
    expect([65_536, 65_535, 33_554_432].map(keptStateScaleBytes => refusal(twoSubpaths, { keptStateScaleBytes }))).toStrictEqual([
      'none',
      'clip-paths',
      'none',
    ]);
  });
});

// A form whose decoded content is `length` bytes, its Filter the ASCIIHexDecode name in object 111, drawn three times: its second decode is kept for the third draw when it fits.
const drawnThrice = (length: number): Uint8Array => {
  const content = '0 g 0 0 1 1 re f'.padEnd(length, ' ');
  return textPdfBytes({
    pages: [{ content: '/Fm Do '.repeat(3), resources: '/XObject<</Fm 110 0 R>>', entries: CROP }],
    objects: [
      {
        number: 110,
        body: streamBody(
          '/Type/XObject/Subtype/Form/BBox[0 0 50 50]/Filter 111 0 R',
          `${Array.from(new TextEncoder().encode(content), byte => byte.toString(16).padStart(2, '0')).join('')}>`,
        ),
      },
      { number: 111, body: '/ASCIIHexDecode' },
    ],
  });
};

describe('form content kept for later draws, under keptStateScaleBytes', () => {
  // A kept draw charges what the decode charged, so only the Filter object read again shows, when the document keeps no parsed object.
  const keepNothing = { parsedObjectCacheBytes: 0 };
  const extra = (length: number): number =>
    charged(drawnThrice(length), { keptStateScaleBytes: 65_536 }, keepNothing).processed - charged(drawnThrice(length), DEFAULT, keepNothing).processed;

  it('keeps 8,192 decoded bytes at 65,536 and decodes 8,193 again at the third draw, reading the Filter object again', () => {
    // 4,194,304 × 65,536 / 2^25 = 8,192 bytes; past it the third draw decodes again and parses object 111 again, which charges 160. No other bound binds: the form's BBox, a clipping path of 69 bytes kept during each draw, is under the 16 paths and 9,216 bytes the clips may count at 65,536, and 0 g paints in DeviceGray by name.
    expect([extra(8192), extra(8193)]).toStrictEqual([0, 160]);
  });
});

// A sampled function of `samples` zero samples from 0 to 1, unfiltered, as object `number`: building it counts its function object at 3,072 bytes, its dictionary of FunctionType, Domain, Range, Size, BitsPerSample and Length at 352 + 6 × 64 + 46 bytes of names + 11 × 160 = 2,542, and its data at its length.
const sampled = (number: number, samples: number): TestObject => ({
  number,
  body: streamBody(`/FunctionType 0/Domain[0 1]/Range[0 1]/Size[${String(samples)}]/BitsPerSample 8`, latin1Text(new Uint8Array(samples))),
});
const SAMPLED_BUILD = 3072 + 2542;

// A fill of the left pixel in a Separation space over DeviceGray whose tint transform is a FlateDecode sampled function of `samples` zeros.
const separation = (samples: number): Uint8Array =>
  textPdfBytes({
    pages: [{ content: '/S cs 0 sc 0 0 1 1 re f', resources: '/ColorSpace<</S[/Separation/S/DeviceGray 100 0 R]>>', entries: CROP }],
    objects: [
      {
        number: 100,
        body: streamBody(
          `/FunctionType 0/Domain[0 1]/Range[0 1]/Size[${String(samples)}]/BitsPerSample 8/Filter/FlateDecode`,
          latin1Text(deflateZlib(new Uint8Array(samples))),
        ),
      },
    ],
  });

describe('a colour space past the scaled bound', () => {
  // The space counts the sampled function's 3,072 + 2,542 bytes, 241 for its Filter, and its samples; 16,777,216 × 524,288 / 2^25 = 262,144. No other bound binds: the page keeps no clip, and the tint transform counts against the colour resolver's bound, not the 65,536 bytes a shading's Functions may count there.
  const atBound = 262_144 - SAMPLED_BUILD - 241;
  const small = { keptStateScaleBytes: 524_288 };

  it('draws a space that counts 262,144 bytes at 524,288 and refuses one that counts a byte more, naming the scaled bound, which the default draws', () => {
    const drawn = { rgba: [0, 0, 0, 255, 255, 255, 255, 255], warnings: [] };
    expect([separation(atBound), separation(atBound + 1)].map(bytes => viewOf(charged(bytes, small)))).toStrictEqual([
      drawn,
      {
        rgba: [255, 255, 255, 255, 255, 255, 255, 255],
        warnings: [
          {
            kind: 'colour-space-unreadable',
            detail: "colour space /S, which has no object number, in the page's content: the colour space counts more than 262144 bytes",
            reason: 'color-space-bytes',
          },
        ],
      },
    ]);
    expect(viewOf(charged(separation(atBound + 1), DEFAULT))).toStrictEqual(drawn);
  });
});

// A red fill of the left pixel, then an axial shading over the page in DeviceGray whose Function is a sampled function of `samples` zeros, drawn flat in black.
const shading = (samples: number): Uint8Array =>
  textPdfBytes({
    pages: [{ content: '1 0 0 rg 0 0 1 1 re f /Sh sh', resources: '/Shading<</Sh 100 0 R>>', entries: CROP }],
    objects: [{ number: 100, body: '<</ShadingType 2/ColorSpace/DeviceGray/Coords[0 0 2 0]/Function 101 0 R>>' }, sampled(101, samples)],
  });

// The pixels and warning of the page whose shading's paint is skipped for passing `bound`.
const skipped = (bound: number): Pick<Charged, 'rgba' | 'warnings'> => ({
  rgba: [255, 0, 0, 255, 255, 255, 255, 255],
  warnings: [
    {
      kind: 'paint-not-drawn',
      detail: `paint 1 is not drawn: the functions of the shading count more than ${String(bound)} bytes while they are built`,
      reason: 'shading-function-bytes',
    },
  ],
});

// The pixels and warning of the page whose shading's paint is skipped as its outputs, with its functions, would pass `bound`.
const skippedOutputs = (bound: number): Pick<Charged, 'rgba' | 'warnings'> => ({
  rgba: [255, 0, 0, 255, 255, 255, 255, 255],
  warnings: [
    {
      kind: 'paint-not-drawn',
      detail: `paint 1 is not drawn: the functions of the shading and their outputs count more than ${String(bound)} bytes`,
      reason: 'shading-function-bytes',
    },
  ],
});

// The pixels and warnings of `shading(samples)` at `keptStateScaleBytes`.
const shadingView = (samples: number, keptStateScaleBytes: number): Pick<Charged, 'rgba' | 'warnings'> =>
  viewOf(charged(shading(samples), { keptStateScaleBytes }));

describe("a shading's Functions past the scaled build bound", () => {
  // 4,194,304 × 524,288 / 2^25 = 65,536 bytes, which the build counts with 57,866 samples beside the 257 outputs it makes, 8 bytes each. No other bound binds: the page keeps no clip, and its colours are device colours by name.
  const atBound = 65_536 - SAMPLED_BUILD - 2056;
  const drawn = { rgba: [0, 0, 0, 255, 0, 0, 0, 255], warnings: [] };

  it('builds Functions that count 65,536 bytes with their outputs at 524,288 and skips the paint of one that counts a byte more, or of the same at 524,287, which the default draws', () => {
    // 4,194,304 × 524,287 / 2^25 = 65,535.875, rounded down to 65,535.
    expect([
      shadingView(atBound, 524_288),
      shadingView(atBound + 1, 524_288),
      shadingView(atBound, 524_287),
      shadingView(atBound + 1, 33_554_432),
    ]).toStrictEqual([drawn, skippedOutputs(65_536), skippedOutputs(65_535), drawn]);
  });
});

// A luminosity mask whose group fills the page white and whose TR, object 13, is a sampled function of `samples` zeros, which maps the white to an alpha of 0, over a red fill.
const masked = (samples: number): Uint8Array =>
  textPdfBytes({
    pages: [{ content: '/A gs 1 0 0 rg 0 0 2 1 re f', resources: '/ExtGState<</A<</SMask 12 0 R>>>>', entries: CROP }],
    objects: [
      { number: 11, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 2 1]/Group<</S/Transparency/CS/DeviceGray>>', '1 g 0 0 2 1 re f') },
      { number: 12, body: '<</S/Luminosity/G 11 0 R/TR 13 0 R>>' },
      sampled(13, samples),
    ],
  });

// The pixels and warnings of `masked(samples)` at `keptStateScaleBytes`.
const maskView = (samples: number, keptStateScaleBytes: number): Pick<Charged, 'rgba' | 'warnings'> =>
  viewOf(charged(masked(samples), { keptStateScaleBytes }));

describe("a soft mask's transfer function past the scaled build bound", () => {
  // 4,194,304 × 524,288 / 2^25 = 65,536 bytes, which the build counts with 59,922 samples. No other bound binds: the mask group's BBox, a clipping path of 69 bytes, is under the 128 paths and 73,728 bytes the clips may count at 524,288, its table of 512 bytes fits the 65,536 the kept tables may count, and its colours are device colours by name.
  const atBound = 65_536 - SAMPLED_BUILD;
  const applied = { rgba: [255, 255, 255, 255, 255, 255, 255, 255], warnings: [] };
  const failed = {
    rgba: [255, 0, 0, 255, 255, 0, 0, 255],
    warnings: [
      {
        kind: 'transparency-approximated',
        detail: 'a soft mask is not applied, and the paints under the mask whose group is 11 0 R are drawn unmasked',
        reason: 'shading-function-bytes',
      },
    ],
  };

  it('applies a TR whose build counts 65,536 bytes at 524,288 and fails the mask for one that counts a byte more, or for the same at 524,287, which the default applies', () => {
    expect([maskView(atBound, 524_288), maskView(atBound + 1, 524_288), maskView(atBound, 524_287), maskView(atBound + 1, 33_554_432)]).toStrictEqual([
      applied,
      failed,
      failed,
      applied,
    ]);
  });
});

// Two-digit names 10, 11, …, so that each item a page adds writes as many bytes as the one before.
const names = (count: number): Array<string> => Array.from({ length: count }, (_, index) => String(10 + index));

interface Parts {
  readonly content: string;
  readonly resources: string;
  readonly objects: ReadonlyArray<TestObject>;
}

// The object number of the descriptor of the font a page names `name`.
const descriptorOf = (name: string): number => 10_000 + Number(name);

// `count` fonts with no program, objects 110 and on, each with a Differences array of 6 entries and a descriptor of its own, each showing A, then the first showing A again.
const fontParts = (count: number): Parts => ({
  content: [...names(count), '10'].map(name => `BT /F${name} 1 Tf (A) Tj ET`).join(' '),
  resources: `/Font<<${names(count)
    .map(name => `/F${name} ${String(100 + Number(name))} 0 R`)
    .join('')}>>`,
  objects: names(count).flatMap(name => [
    {
      number: 100 + Number(name),
      body: `<</Type/Font/Subtype/Type1/BaseFont/X${name}/Encoding<</Differences[65/Aa/Bb/Cc/Dd/Ee]>>/FirstChar 65/LastChar 65/Widths[500]/FontDescriptor ${String(descriptorOf(name))} 0 R>>`,
    },
    { number: descriptorOf(name), body: `<</Type/FontDescriptor/FontName/X${name}/Flags 32/Ascent 800/Descent -200>>` },
  ]),
});

// How often rendering the first page of `bytes` reads the descriptor of each font of `shown`, in a document that keeps no parsed object, so that each entry made for a font reads its descriptor again.
const descriptorReads = (bytes: Uint8Array, shown: ReadonlyArray<string>, options: RenderPageOptions = {}): Array<number> => {
  const reads = new Map<number, number>();
  charged(bytes, options, {
    parsedObjectCacheBytes: 0,
    beforeRead: read => {
      if (read.kind === 'object') {
        reads.set(read.objectNumber, (reads.get(read.objectNumber) ?? 0) + 1);
      }
    },
  });
  return shown.map(name => reads.get(descriptorOf(name)) ?? 0);
};

// `count` images of one grey sample, objects 210 and on, each with one Filter, each drawn, then the first drawn again.
const imageParts = (count: number): Parts => ({
  content: [...names(count), '10'].map(name => `/Im${name} Do`).join(' '),
  resources: `/XObject<<${names(count)
    .map(name => `/Im${name} ${String(200 + Number(name))} 0 R`)
    .join('')}>>`,
  objects: names(count).map(name => ({
    number: 200 + Number(name),
    body: streamBody('/Type/XObject/Subtype/Image/Width 1/Height 1/ColorSpace/DeviceGray/BitsPerComponent 8/Filter/ASCIIHexDecode', '80>'),
  })),
});

interface Fields {
  readonly annots: string;
  readonly objects: ReadonlyArray<TestObject>;
}

// `count` NoView widgets with no appearance, objects 400 and on, each with its own parent field of FT Tx, objects 310 and on, and one more widget whose parent is the last of them.
const fieldObjects = (count: number): Fields => {
  const parents = [...names(count), names(count).at(-1) ?? '10'];
  return {
    annots: `/Annots[${parents.map((_, index) => `${String(400 + index)} 0 R`).join(' ')}]`,
    objects: [
      ...parents.map((parent, index) => ({
        number: 400 + index,
        body: `<</Type/Annot/Subtype/Widget/Rect[0 0 1 1]/F 36/Parent ${String(300 + Number(parent))} 0 R>>`,
      })),
      ...names(count).map(name => ({ number: 300 + Number(name), body: '<</FT/Tx>>' })),
    ],
  };
};

// A page of `count` widgets with their own parent fields and one sharing the last.
const fieldsPage = (count: number): Uint8Array => {
  const { annots, objects } = fieldObjects(count);
  return textPdfBytes({ pages: [{ content: '', entries: `${CROP}${annots}` }], objects });
};

const pageOf = ({ content, resources, objects }: Parts, entries = CROP): Uint8Array => textPdfBytes({ pages: [{ content, resources, entries }], objects });

// 524,288 scales 1,024 to 16; no other scaled bound binds the pages below, which neither clip nor shade, and whose colours are device colours, under the 262,144 bytes the colour resolver keeps there.
const SIXTEEN = { keptStateScaleBytes: 524_288 } as const;
// What a page charges at 524,288 beyond what it charges at the default.
const beyondDefault = (bytes: Uint8Array, options: RenderPageOptions = {}): number =>
  charged(bytes, { ...options, ...SIXTEEN }).processed - charged(bytes, { ...options, ...DEFAULT }).processed;

describe('the entries of fonts, readings of images and field types kept, under keptStateScaleBytes', () => {
  it('keeps the entries of 16 fonts at 524,288, and makes the first again after a 17th', () => {
    // With 16 fonts the first is still kept when shown again; with 17, the 17th is made while 16 are kept and the first is made again in place of the second. Its descriptor is read as its model is loaded, and once for each entry made for it.
    expect([16, 17].map(count => descriptorReads(pageOf(fontParts(count)), ['10'], SIXTEEN))).toStrictEqual([[2], [3]]);
  });

  it('keeps the readings of 16 images at 524,288, and reads the first again past them', () => {
    // The first image read again charges 16 bytes for its one Filter item; the 17th image's first reading is charged at the default too.
    expect([beyondDefault(pageOf(imageParts(16))), beyondDefault(pageOf(imageParts(17)))]).toStrictEqual([0, 16]);
  });

  it('keeps the field types of 16 parent fields at 524,288, and walks to the 17th again for a widget that shares it', () => {
    // The 16th parent's field type is kept, so the widget sharing it walks no step; the 17th's is not, so the widget sharing it walks one step, 16 bytes.
    const printable = { annotations: 'printable' } as const;
    expect([beyondDefault(fieldsPage(16), printable), beyondDefault(fieldsPage(17), printable)]).toStrictEqual([0, 16]);
  });
});

describe('the glyph outline cache, under keptStateScaleBytes', () => {
  // A TrueType program whose glyphs for A and B are boxes of 500 and 400 by 700 units: each outline counts 96 bytes, 2 for each of the 3 characters of its key, 0#1 or 0#2, 512, and 5 verbs and 4 points of 16 bytes, 683 in all, beside the font, which counts 128 and 2 for each of the 4 characters of its key, 10.0, 136 in all.
  const program = syntheticTrueType({
    name: 'Kept',
    glyphs: [{ advance: 500 }, { advance: 500, box: [0, 0, 500, 700] }, { advance: 500, box: [0, 0, 400, 700] }],
    characters: [
      [0x41, 1],
      [0x42, 2],
    ],
  });
  const page = textPdfBytes({
    pages: [{ content: 'BT /F1 1 Tf (ABA) Tj ET', resources: '/Font<</F1 10 0 R>>', entries: CROP }],
    objects: [
      {
        number: 10,
        body: '<</Type/Font/Subtype/TrueType/BaseFont/Kept/Encoding/WinAnsiEncoding/FirstChar 65/LastChar 66/Widths[500 500]/FontDescriptor 11 0 R>>',
      },
      { number: 11, body: '<</Type/FontDescriptor/FontName/Kept/Flags 32/Ascent 800/Descent -200/FontFile2 12 0 R>>' },
      { number: 12, body: streamBody('', latin1Text(program)) },
    ],
  });

  it('keeps two outlines and their font in 1,502 bytes at 12,016, and reads A again at 12,015, drawing the same', () => {
    // No other bound binds: the 1,024 fonts scale to 1 at both values, and the page uses one font.
    // 4,194,304 × 12,016 / 2^25 = 1,502 = 2 × 683 + 136; at 12,015 the bound is 1,501, so B drops A and A, read again, drops B. Reading A again charges 137: its 4 points, which the TrueType reader counts once as it reads them and once as it places them, at 16 bytes each, and 9 steps of the coverage mode test of the outline read again.
    const kept = charged(page, { keptStateScaleBytes: 12_016 });
    const dropped = charged(page, { keptStateScaleBytes: 12_015 });
    const unscaled = charged(page, DEFAULT);
    expect([kept.processed - unscaled.processed, dropped.processed - unscaled.processed]).toStrictEqual([0, 137]);
    expect(viewOf(dropped)).toStrictEqual(viewOf(unscaled));
  });

  // 100 triangle glyphs, GIDs 1 to 100, shown twice in one text object as a clip under Identity-H, then a red fill of the page.
  const TRIANGLES = 100;
  const triangles = syntheticTrueType({
    name: 'Tri',
    glyphs: [
      { advance: 500 },
      ...Array.from({ length: TRIANGLES }, () => ({
        advance: 500,
        box: [0, 0, 500, 700] as const,
        contours: [
          [
            [0, 0, true],
            [500, 0, true],
            [250, 700, true],
          ] as const,
        ],
      })),
    ],
    characters: [[0x41, 1]],
  });
  const codes = `<${Array.from({ length: TRIANGLES }, (_, index) => (index + 1).toString(16).padStart(4, '0')).join('')}>`;
  const clipped = textPdfBytes({
    pages: [{ content: `BT 7 Tr /F1 1 Tf ${codes} Tj 0 0 Td ${codes} Tj ET 1 0 0 rg 0 0 2 1 re f`, resources: '/Font<</F1 10 0 R>>', entries: CROP }],
    objects: [
      { number: 10, body: '<</Type/Font/Subtype/Type0/BaseFont/Tri/Encoding/Identity-H/DescendantFonts[13 0 R]>>' },
      { number: 11, body: '<</Type/FontDescriptor/FontName/Tri/Flags 4/Ascent 800/Descent -200/FontFile2 12 0 R>>' },
      { number: 12, body: streamBody('', latin1Text(triangles)) },
      {
        number: 13,
        body: '<</Type/Font/Subtype/CIDFontType2/BaseFont/Tri/CIDSystemInfo<</Registry(Adobe)/Ordering(Identity)/Supplement 0>>/FontDescriptor 11 0 R/CIDToGIDMap/Identity/DW 500>>',
      },
    ],
  });

  const view = (keptStateScaleBytes: number, maxRenderBytes: number): Pick<Charged, 'rgba' | 'warnings'> =>
    viewOf(charged(clipped, { keptStateScaleBytes, maxRenderBytes }));

  it('reserves an outline the cache dropped and read again within one text clip once, so that the clip draws from the render bytes the default draws it from', () => {
    // At 262,144 the outline cache keeps 32,768 bytes, less than the 100 outlines of about 680 bytes each, so the second show reads each again; the clip bounds there, 64 paths and 36,864 bytes, hold the 200 glyphs at 164 bytes each, 32,800. The clip draws from 211,054 render bytes at either value, recorded from the implementation.
    const drawn = { rgba: [255, 166, 166, 255, 255, 166, 166, 255], warnings: [] };
    const refused = {
      rgba: [255, 255, 255, 255, 255, 255, 255, 255],
      warnings: [
        { kind: 'paint-not-drawn', detail: 'paint 1 is not drawn: The live render buffers exceed the render byte limit.', reason: 'max-render-bytes' },
      ],
    };
    expect([view(33_554_432, 211_054), view(262_144, 211_054), view(33_554_432, 211_053), view(262_144, 211_053)]).toStrictEqual([
      drawn,
      drawn,
      refused,
      refused,
    ]);
  });
});

// Glyph 1 of two TrueType fonts, a box 700 units high in /One and 200 in /Two, each shown once in one text clip, then a red fill of the page.
const clipFont = (number: number, name: string, box: readonly [number, number, number, number]): Array<TestObject> => [
  {
    number,
    body: `<</Type/Font/Subtype/TrueType/BaseFont/${name}/Encoding/WinAnsiEncoding/FirstChar 65/LastChar 65/Widths[500]/FontDescriptor ${String(number + 1)} 0 R>>`,
  },
  { number: number + 1, body: `<</Type/FontDescriptor/FontName/${name}/Flags 32/Ascent 800/Descent -200/FontFile2 ${String(number + 2)} 0 R>>` },
  {
    number: number + 2,
    body: streamBody('', latin1Text(syntheticTrueType({ name, glyphs: [{ advance: 500 }, { advance: 500, box }], characters: [[0x41, 1]] }))),
  },
];
const twoFonts = textPdfBytes({
  pages: [{ content: 'BT 7 Tr /F1 1 Tf (A) Tj /F2 1 Tf 1 0 Td (A) Tj ET 1 0 0 rg 0 0 2 1 re f', resources: '/Font<</F1 10 0 R/F2 20 0 R>>', entries: CROP }],
  objects: [...clipFont(10, 'One', [0, 0, 500, 700]), ...clipFont(20, 'Two', [0, 0, 500, 200])],
});

describe('the outlines a text clip keeps', () => {
  it('keeps one outline for each font and glyph index, not for each glyph index', () => {
    expect(viewOf(charged(twoFonts))).toStrictEqual({ rgba: [255, 166, 166, 255, 255, 230, 230, 255], warnings: [] });
  });
});

// The outline of a box 500 units wide and `top` high whose bottom edge runs through 300 points, so that the outline cache counts it, with its font, at about 5,900 bytes: more than 4,096, and less than 6,144, which it passes beside a box's outline.
const longBox = (top: number): ReadonlyArray<ReadonlyArray<readonly [number, number, boolean]>> => [
  [...Array.from({ length: 300 }, (_, index) => [Math.round((500 * index) / 300), 0, true] as const), [500, 0, true], [500, top, true], [0, top, true]],
];

// A TrueType program whose A, glyph 1, draws a box `top` units high (`longBox`) and whose B, glyph 2, a box 700 units high.
const program = (top: number): string =>
  latin1Text(
    syntheticTrueType({
      name: 'One',
      glyphs: [{ advance: 500 }, { advance: 500, box: [0, 0, 500, top], contours: longBox(top) }, { advance: 500, box: [0, 0, 500, 700] }],
      characters: [
        [0x41, 1],
        [0x42, 2],
      ],
    }),
  );
// A simple TrueType font over object 11's descriptor, which names object 12, `program(700)`, as its program.
const ONE = '<</Type/Font/Subtype/TrueType/BaseFont/One/Encoding/WinAnsiEncoding/FirstChar 65/LastChar 66/Widths[500 500]/FontDescriptor 11 0 R>>';
const oneObjects: Array<TestObject> = [
  { number: 10, body: ONE },
  { number: 11, body: '<</Type/FontDescriptor/FontName/One/Flags 32/Ascent 800/Descent -200/FontFile2 12 0 R>>' },
  { number: 12, body: streamBody('', program(700)) },
];
// A font with no program, which asks fontProvider for one.
const MISSING: TestObject = {
  number: 20,
  body: '<</Type/Font/Subtype/TrueType/BaseFont/Missing/Encoding/WinAnsiEncoding/FirstChar 65/LastChar 65/Widths[500]>>',
};
// /F1, object 10, shows A; /F2, object 20, asks fontProvider for a program; /F1 shows A again 1 point to the right; all in one text clip, then a red fill of the page. At a keptStateScaleBytes of 32,768 the font entries kept hold one font and the outline cache, 4,096 bytes, no outline of A, so /F2 drops /F1's entry, and /F1's second A reads it and its outline again. The clip counts 4,012 bytes against its bound of 4,608 there: three glyphs, and /F1 and /F2 at 1,950 and 1,570.
const readAgain = textPdfBytes({
  pages: [
    {
      content: 'BT 7 Tr /F1 1 Tf (A) Tj /F2 1 Tf 3 0 Td (A) Tj /F1 1 Tf -2 0 Td (A) Tj ET 1 0 0 rg 0 0 2 1 re f',
      resources: '/Font<</F1 10 0 R/F2 20 0 R>>',
      entries: CROP,
    },
  ],
  objects: [...oneObjects, MISSING],
});
const PPI_720 = { kind: 'resolution', pixelsPerInch: 720 } as const;

// The first page of `bytes` rendered at 720 pixels an inch under `options`, `edits` making fontProvider replace object 12 with `program(200)`, whose A is 200 units high.
const renderedAt720 = (bytes: Uint8Array, options: RenderPageOptions, edits: boolean): ReturnType<typeof renderPage> => {
  const document = loadDocument(bytes);
  return renderPage(document, 0, {
    size: PPI_720,
    ...options,
    fontProvider: () => {
      if (edits) {
        document.set(
          { kind: 'reference', objectNumber: 12, generation: 0 },
          { kind: 'stream', dictionary: new PdfDictionaryEntries(), data: latin1Bytes(program(200)) },
        );
      }
      return undefined;
    },
  });
};

// The green channel at 0.1, 0.3, 0.5, 0.7 and 0.9 points up each column `xs` tenths of a point from the left edge, 0 where the red fill shows through the clip.
const columns = (bytes: Uint8Array, keptStateScaleBytes: number, edits: boolean, xs: ReadonlyArray<number>): Array<string> => {
  const page = renderedAt720(bytes, { keptStateScaleBytes }, edits);
  return xs.map(x => [1, 3, 5, 7, 9].map(tenth => page.rgba[((page.height - 1 - tenth) * page.width + x) * 4 + 1]).join(','));
};

// Whether the clip of `bytes` is drawn, with no paint-not-drawn warning, at `keptStateScaleBytes` and `maxRenderBytes`.
const draws = (bytes: Uint8Array, keptStateScaleBytes: number, maxRenderBytes: number, edits = false): boolean =>
  !renderedAt720(bytes, { keptStateScaleBytes, maxRenderBytes }, edits).warnings.some(({ kind }) => kind === 'paint-not-drawn');

describe('an outline a text clip reads again while it is built', () => {
  // Columns 0.2 points into the first A and 0.2 points into the second.
  it('clips with the outline of the program it is read from', () => {
    expect([
      columns(readAgain, DEFAULT.keptStateScaleBytes, false, [2, 12]),
      columns(readAgain, DEFAULT.keptStateScaleBytes, true, [2, 12]),
      columns(readAgain, 32_768, false, [2, 12]),
      columns(readAgain, 32_768, true, [2, 12]),
    ]).toStrictEqual([
      ['0,0,0,255,255', '0,0,0,255,255'],
      // The outline cache still holds /F1's A, read from the program before the edit.
      ['0,0,0,255,255', '0,0,0,255,255'],
      ['0,0,0,255,255', '0,0,0,255,255'],
      ['0,0,0,255,255', '0,255,255,255,255'],
    ]);
  });

  // The least maxRenderBytes that draws the clip, 111,016 at the default keptStateScaleBytes, recorded there.
  it('reserves an outline read again from the same program once', () => {
    expect([
      draws(readAgain, DEFAULT.keptStateScaleBytes, 111_015),
      draws(readAgain, DEFAULT.keptStateScaleBytes, 111_016),
      draws(readAgain, 32_768, 111_015),
      draws(readAgain, 32_768, 111_016),
    ]).toStrictEqual([false, true, false, true]);
  });

  // At a keptStateScaleBytes of 49,152 the font entries kept hold one font and the outline cache, 6,144 bytes, the outline of A: /F2 drops /F1's entry, and /F1's second A, read through a new entry after fontProvider replaced object 12, is given the path the cache still holds, which the clip reserves once.
  it('reserves the path the outline cache gives again once', () => {
    expect([draws(readAgain, 49_152, 111_015, true), draws(readAgain, 49_152, 111_016, true)]).toStrictEqual([false, true]);
  });

  // The clip's fonts count against the clipping paths' bound, 576 and 1,152 bytes at these keptStateScaleBytes, which the two fonts alone pass.
  it('ends a page whose text clip keeps glyphs of two fonts at a keptStateScaleBytes of 4,096 or 8,192 with clip-paths', () => {
    expect([refusal(readAgain, { keptStateScaleBytes: 4096 }), refusal(readAgain, { keptStateScaleBytes: 8192 })]).toStrictEqual(['clip-paths', 'clip-paths']);
  });
});

describe('the outlines a text clip keeps for two fonts over one program', () => {
  // /F1 and /F4, two font objects over one program, each show A in one text clip, then a red fill: the outline cache gives each font a path of its own, which the clip keeps and reserves once for each. The least maxRenderBytes that draws the clip, 116,078 at the default keptStateScaleBytes, recorded there.
  const page = textPdfBytes({
    pages: [{ content: 'BT 7 Tr /F1 1 Tf (A) Tj /F4 1 Tf (A) Tj ET 1 0 0 rg 0 0 2 1 re f', resources: '/Font<</F1 10 0 R/F4 40 0 R>>', entries: CROP }],
    objects: [...oneObjects, { number: 40, body: ONE }],
  });

  it('reserves the outline once for each font', () => {
    expect([draws(page, DEFAULT.keptStateScaleBytes, 116_077), draws(page, DEFAULT.keptStateScaleBytes, 116_078)]).toStrictEqual([false, true]);
  });
});

describe('an outline a text clip kept for a program after an edit put the program in place', () => {
  // /F1 shows A; /F2 asks fontProvider for a program; /F1 shows A 1 point to the right, B off the page and A 1.5 points to the right, all in one text clip, then a red fill. At a keptStateScaleBytes of 49,152 the font entries kept hold one font and the outline cache, 6,144 bytes, one outline: /F2 drops /F1's entry, /F1's second A is given the 700-unit outline the cache still holds, kept under the program in place after an edit, and B drops that outline from the cache, so that the third A reads the program in place again. Columns 0.2 points into each A.
  const page = textPdfBytes({
    pages: [
      {
        content: 'BT 7 Tr /F1 1 Tf (A) Tj /F2 1 Tf 3 0 Td (A) Tj /F1 1 Tf -2 0 Td (A) Tj 5 0 Td (B) Tj -4.5 0 Td (A) Tj ET 1 0 0 rg 0 0 2 1 re f',
        resources: '/Font<</F1 10 0 R/F2 20 0 R>>',
        entries: CROP,
      },
    ],
    objects: [...oneObjects, MISSING],
  });

  it('clips each glyph that shares the program, font and glyph index with the outline kept first', () => {
    expect([columns(page, 49_152, false, [2, 12, 17]), columns(page, 49_152, true, [2, 12, 17])]).toStrictEqual([
      ['0,0,0,255,255', '0,0,0,255,255', '0,0,0,255,255'],
      ['0,0,0,255,255', '0,0,0,255,255', '0,0,0,255,255'],
    ]);
  });
});

describe('the default keptStateScaleBytes', () => {
  // 20 fonts, 20 images and 20 widgets, each past the 16 kept at 524,288, and one clip.
  const fonts = fontParts(20);
  const images = imageParts(20);
  const fields = fieldObjects(20);
  const page = pageOf(
    {
      content: `q 0 0 1 1 re W n 0 g 0 0 2 1 re f Q ${fonts.content} ${images.content}`,
      resources: `${fonts.resources}${images.resources}`,
      objects: [...fonts.objects, ...images.objects, ...fields.objects],
    },
    `${CROP}${fields.annots}`,
  );
  const printable = { annotations: 'printable' } as const;

  it('draws, warns of and charges a page with keptStateScaleBytes absent as at 33,554,432, and charges more at 524,288 for the same pixels and warnings', () => {
    const absent = charged(page, printable);
    expect(charged(page, { ...printable, ...DEFAULT })).toStrictEqual(absent);
    const small = charged(page, { ...printable, ...SIXTEEN });
    expect(viewOf(small)).toStrictEqual(viewOf(absent));
    // Image 10 read again, 16 for its Filter, and the widget sharing parent 20, one step, 16.
    expect(small.processed - absent.processed).toBe(16 + 16);
  });
});

// A 2 by 1 point page of `content`.
const one = (content: string, resources = '', objects: ReadonlyArray<TestObject> = []): Uint8Array =>
  textPdfBytes({ pages: [{ content, resources, entries: CROP }], objects });

// The kind and reason of each warning.
const kinds = (warnings: ReadonlyArray<RenderWarning>): string => warnings.map(({ kind, reason }) => `${kind} ${reason ?? '-'}`).join(', ');

// What a page comes to at `keptStateScaleBytes` against the default: `same` for the default's warnings, whose pixels it must then draw, the kind and reason of each warning where they differ, or the reason of the ResourceLimitError it throws.
const outcome = (bytes: Uint8Array, keptStateScaleBytes: number, unscaled: Charged): string => {
  let page: Charged;
  try {
    page = charged(bytes, { keptStateScaleBytes });
  } catch (error: unknown) {
    if (error instanceof ResourceLimitError) {
      return `throws ${error.reason}`;
    }
    throw error;
  }
  if (kinds(page.warnings) === kinds(unscaled.warnings)) {
    expect(page.rgba).toStrictEqual(unscaled.rgba);
    return 'same';
  }
  return kinds(page.warnings);
};

describe('pages rendered under falling keptStateScaleBytes', () => {
  // 32,768 joins the steps as the value whose bound on a function build, 4,096 bytes, is under the 3,072 + 2,135 bytes of each exponential function below, while its clip bounds, 4,608 bytes and 8 paths, hold the page's clips.
  const STEPS = [33_554_432, 16_777_216, 8_388_608, 4_194_304, 2_097_152, 1_048_576, 65_536, 32_768, 0] as const;
  const glyphs = syntheticTrueType({ name: 'Mono', glyphs: [{ advance: 500 }, { advance: 500, box: [0, 0, 500, 700] }], characters: [[0x41, 1]] });
  const PAGES = {
    device: one('1 0 0 rg 0 0 1 1 re f 0 0 1 0 k 1 0 1 1 re f 0.5 g 0 0 2 0.5 re f'),
    separation: one('/S cs 0.6 scn 0 0 2 1 re f', '/ColorSpace<</S[/Separation/Spot/DeviceRGB<</FunctionType 2/Domain[0 1]/C0[1 1 1]/C1[1 0 0]/N 1>>]>>'),
    shading: one(
      '/Sh sh',
      '/Shading<</Sh<</ShadingType 2/ColorSpace/DeviceGray/Coords[0 0 2 0]/Function<</FunctionType 2/Domain[0 1]/C0[0.2]/C1[0.2]/N 1>>>>>>',
    ),
    'soft mask with TR': one(
      '/A gs 1 0 0 rg 0 0 2 1 re f',
      '/ExtGState<</A<</SMask<</S/Luminosity/G 11 0 R/TR<</FunctionType 2/Domain[0 1]/C0[1]/C1[0]/N 1>>>>>>>>',
      [{ number: 11, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 2 1]/Group<</S/Transparency/CS/DeviceGray>>', '0.25 g 0 0 2 1 re f') }],
    ),
    text: one('BT /F1 1 Tf 0 0.2 Td (AA) Tj ET', '/Font<</F1 10 0 R>>', [
      { number: 10, body: '<</Type/Font/Subtype/TrueType/BaseFont/Mono/Encoding/WinAnsiEncoding/FirstChar 65/LastChar 65/Widths[500]/FontDescriptor 11 0 R>>' },
      { number: 11, body: '<</Type/FontDescriptor/FontName/Mono/Flags 32/Ascent 800/Descent -200/FontFile2 12 0 R>>' },
      { number: 12, body: streamBody('', latin1Text(glyphs)) },
    ]),
    image: one('q 2 0 0 1 0 0 cm /Im Do Q', '/XObject<</Im 10 0 R>>', [
      { number: 10, body: streamBody('/Type/XObject/Subtype/Image/Width 2/Height 1/ColorSpace/DeviceGray/BitsPerComponent 8/Filter/ASCIIHexDecode', '40c0>') },
    ]),
    'form drawn twice': one('/Fm Do 1 0 0 1 1 0 cm /Fm Do', '/XObject<</Fm 10 0 R>>', [
      { number: 10, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 1 1]', '0 0 1 rg 0 0 1 1 re f') },
    ]),
    clips: one('q 0 0 1.5 1 re W n q 0.5 0 1.5 1 re W n 0 g 0 0 2 1 re f Q Q'),
  };

  it('throws nothing but clip-paths, and draws the default pixels wherever no further warning is reported', () => {
    const table = Object.fromEntries(
      Object.entries(PAGES).map(([name, bytes]) => {
        const unscaled = charged(bytes);
        return [name, [kinds(unscaled.warnings), ...STEPS.map(step => outcome(bytes, step, unscaled))]];
      }),
    );
    // The default's own warnings, then the outcome at each step.
    const same = Array.from({ length: 8 }, () => 'same');
    expect(table).toStrictEqual({
      device: ['', ...same, 'same'],
      // The Separation space counts more than the 0 bytes the colour resolver keeps at 0.
      separation: ['', ...same, 'colour-space-unreadable color-space-bytes'],
      shading: ['', ...same.slice(1), 'paint-not-drawn shading-function-bytes', 'paint-not-drawn shading-function-bytes'],
      // At 0 the mask group's BBox is a clipping path of 69 bytes, past the 0 bytes the clips may count.
      'soft mask with TR': ['', ...same.slice(1), 'transparency-approximated shading-function-bytes', 'throws clip-paths'],
      text: ['', ...same, 'same'],
      image: ['', ...same, 'same'],
      // The form's BBox is a clipping path, which ends the page at 0.
      'form drawn twice': ['', ...same, 'throws clip-paths'],
      clips: ['', ...same, 'throws clip-paths'],
    });
  });
});

// What a page charges at `keptStateScaleBytes` beyond what it charges at the default.
const chargedBeyond = (bytes: Uint8Array, keptStateScaleBytes: number, options: RenderPageOptions = {}): number =>
  charged(bytes, { ...options, keptStateScaleBytes }).processed - charged(bytes, { ...options, ...DEFAULT }).processed;

describe('counts of entries that scale to 0, kept at 1', () => {
  // A page that keeps one clipping path of a lone move, 17 bytes, then fills.
  const LONE_CLIP = one('0 0 m W n 0 g 0 0 2 1 re f');

  it('keeps the one clipping path a page of a lone clip keeps at 4,095, where 8,192 paths scale to 0, drawing as the default does', () => {
    // 8,192 × 4,095 / 2^25 = 0.99, kept at 1; the clip bytes, 4,718,592 × 4,095 / 2^25 = 575.86, rounded down to 575, hold the 17 bytes of the lone move.
    const page = charged(LONE_CLIP, { keptStateScaleBytes: 4095 });
    expect(viewOf(page)).toStrictEqual({ rgba: [255, 255, 255, 255, 255, 255, 255, 255], warnings: [] });
    expect(viewOf(page)).toStrictEqual(viewOf(charged(LONE_CLIP, DEFAULT)));
  });

  it('keeps the entry of one font at 32,767, where 1,024 fonts scale to 0, so that showing it again makes no other', () => {
    // 1,024 × 32,767 / 2^25 = 0.99, kept at 1: the descriptor is read as the model is loaded and for the one entry.
    expect(descriptorReads(pageOf(fontParts(1)), ['10'], { keptStateScaleBytes: 32_767 })).toStrictEqual([2]);
  });

  it('keeps the field type of one parent field at 32,767, where 1,024 field types scale to 0, so that a second widget sharing it walks no step', () => {
    // fieldsPage(1) is two widgets sharing one parent field.
    expect(chargedBeyond(fieldsPage(1), 32_767, { annotations: 'printable' })).toBe(0);
  });

  it('keeps exactly one clipping path at 4,095, ending a page that keeps a second', () => {
    expect([
      refusal(LONE_CLIP, { keptStateScaleBytes: 4095 }),
      refusal(one('0 0 m W n 0 0 m W n 0 g 0 0 2 1 re f'), { keptStateScaleBytes: 4095 }),
    ]).toStrictEqual(['none', 'clip-paths']);
  });

  it('keeps exactly one font entry at 32,767, making the first font again after a second', () => {
    // F10, F11, F10: F11 is made while F10 is kept, dropping it, and F10 is made again.
    expect(descriptorReads(pageOf(fontParts(2)), ['10'], { keptStateScaleBytes: 32_767 })).toStrictEqual([3]);
  });

  it('keeps exactly one field type at 32,767, so that a widget sharing the second parent walks its step again', () => {
    // fieldsPage(2) is widgets under parents 310, 311 and 311; with one kept, the third walks its step, charged 16.
    expect(chargedBeyond(fieldsPage(2), 32_767, { annotations: 'printable' })).toBe(16);
  });

  // Axial shadings in DeviceGray, each of an exponential function of its own, painted by name in turn.
  const shadingsPainted = (painted: ReadonlyArray<string>): Uint8Array =>
    one(
      painted.map(name => `/${name} sh`).join(' '),
      `/Shading<<${['A', 'B']
        .map(
          (name, index) =>
            `/${name}<</ShadingType 2/ColorSpace/DeviceGray/Coords[0 0 2 0]/Function<</FunctionType 2/Domain[0 1]/C0[${String(index / 4)}]/C1[1]/N 1>>>>`,
        )
        .join('')}>>`,
    );

  it('keeps the colours of one shading at 524,287, where 64 shadings scale to 0, and builds it again once another is painted after it', () => {
    // 64 × 524,287 / 2^25 = 0.99, kept at 1; the kept bytes there, 65,535, hold an entry of 257 outputs. A painted again is found kept; after B it is built again, which charges one byte for reading its function, one for each of the 10 values of its function object, and its evaluations at 256 samples more than a kept paint charges, 288 bytes each, and the conversion of its 257 samples, 32 bytes each.
    expect([chargedBeyond(shadingsPainted(['A', 'A']), 524_287), chargedBeyond(shadingsPainted(['A', 'B', 'A']), 524_287)]).toStrictEqual([
      0,
      1 + 10 + 256 * 288 + 257 * 32,
    ]);
  });
});

// `shading`, its Function a FlateDecode sampled function of `samples` zero samples, its data `length` zero bytes compressed, with the DecodeParms `parms`.
const flatedShading = (samples: number, length: number, parms = ''): Uint8Array =>
  textPdfBytes({
    pages: [{ content: '1 0 0 rg 0 0 1 1 re f /Sh sh', resources: '/Shading<</Sh 100 0 R>>', entries: CROP }],
    objects: [
      { number: 100, body: '<</ShadingType 2/ColorSpace/DeviceGray/Coords[0 0 2 0]/Function 101 0 R>>' },
      {
        number: 101,
        body: streamBody(
          `/FunctionType 0/Domain[0 1]/Range[0 1]/Size[${String(samples)}]/BitsPerSample 8/Filter/FlateDecode${parms}`,
          latin1Text(deflateZlib(new Uint8Array(length))),
        ),
      },
    ],
  });

describe("a shading's filtered Functions past the scaled build bound", () => {
  // 4,194,304 × 524,288 / 2^25 = 65,536 bytes.
  const small = { keptStateScaleBytes: 524_288 };

  it('skips the paint of Functions whose filter would write past the scaled bound, naming it', () => {
    // FlateDecode writes 200,000 bytes, past what the build has left of 65,536.
    expect(viewOf(charged(flatedShading(200_000, 200_000), small))).toStrictEqual(skipped(65_536));
  });

  it('skips the paint of Functions whose predictor would write past the scaled bound, naming it', () => {
    // FlateDecode writes 400 rows of a tag byte and 100 columns, 40,400 bytes, which fit what the build has left; the predictor's 40,000 bytes do not.
    expect(viewOf(charged(flatedShading(40_000, 40_400, '/DecodeParms<</Predictor 12/Columns 100>>'), small))).toStrictEqual(skipped(65_536));
  });
});

// What renderPage draws, warns of and charges for the first page of `bytes` under options a caller without type checking may pass.
const chargedUnchecked = (bytes: Uint8Array, options: unknown): Charged => {
  const document = loadDocument(bytes);
  const budget = createBudget([document]);
  // @ts-expect-error -- a caller without type checking can pass any value.
  const page = budget.run(() => renderPage(document, 0, options));
  return { rgba: [...page.rgba], warnings: page.warnings, processed: budget.processedBytes.spent };
};

describe('the default keptStateScaleBytes on a page past a default bound', () => {
  // 1,025 fonts, each showing A, then the first again: the 1,025th is made while the default's 1,024 entries are kept, dropping the first, which is made again.
  const page = pageOf(fontParts(1025));

  it('draws, warns of and charges a page past the 1,024 fonts kept alike with keptStateScaleBytes absent, undefined or 33,554,432, and keeps one entry fewer at 33,554,431', () => {
    const absent = charged(page);
    expect([charged(page, DEFAULT), chargedUnchecked(page, { size: PPI_72, keptStateScaleBytes: undefined })]).toStrictEqual([absent, absent]);
    // The default drops font 10 for the 1,025th and font 11 for font 10 made again. 1,024 × 33,554,431 / 2^25 = 1,023.99, rounded down to 1,023: font 11 is dropped for the 1,025th, and font 10, then dropped for the 1,024th, is made again, so that the same two entries are made again; 1,024 fonts and the first again show the difference.
    expect(viewOf(charged(page, { keptStateScaleBytes: 33_554_431 }))).toStrictEqual(viewOf(absent));
    const full = pageOf(fontParts(1024));
    expect([DEFAULT, { keptStateScaleBytes: 33_554_431 }].map(options => descriptorReads(full, ['10'], options))).toStrictEqual([[2], [3]]);
  });
});
