import type { TestObject } from '../../testing/pdfBuilder.ts';
import type { TextPdf } from '../../testing/textPdf.ts';
import type { PageColorants } from './listColorants.ts';

import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { env } from 'node:process';

import { describe, expect, it } from 'vitest';

import { parsePam, readPlate, renderPagePlates, renderPlates, renderRgbPixel } from '../../../../../scripts/plateOracle.ts';
import { runChecked } from '../../../../../scripts/readerOracle.ts';
import { loadDocument } from '../../document/loadDocument.ts';
import { latin1Bytes, latin1Text, streamBody } from '../../testing/pdfBuilder.ts';
import { textPdfBytes } from '../../testing/textPdf.ts';

import { listColorants } from './listColorants.ts';

const CORPUS = path.join(import.meta.dirname, '../../../test/corpus');

const tint = (c1 = '0 1 0 0'): string => `<</FunctionType 2/Domain[0 1]/C0[0 0 0 0]/C1[${c1}]/N 1>>`;
const separation = (name: string, c1?: string): string => `[/Separation/${name}/DeviceCMYK ${tint(c1)}]`;
const form = (resources: string, content: string, box = '[0 0 200 200]'): string =>
  streamBody(`/Type/XObject/Subtype/Form/BBox${box}/Resources<<${resources}>>`, content);
const HELVETICA = '/Font<</F1<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>>>';

/** A one-page fixture, and the differences from Ghostscript's plates recorded for it. */
interface PlateCase {
  readonly name: string;
  readonly pdf: TextPdf;
  /** Spot colorants pdfwright reports as painted for which Ghostscript makes no plate. */
  readonly unplated?: ReadonlyArray<string>;
  /** Plates Ghostscript makes for colorants pdfwright reports as neither painted nor selected. */
  readonly plated?: ReadonlyArray<string>;
}

const page = (content: string, resources: string, entries = ''): TextPdf['pages'] => [{ content, resources, entries }];

// A page with a painted spot, spots only in resources, All and None, a form, an NChannel image, a shading and an annotation appearance.
const SPOT_OBJECTS: ReadonlyArray<TestObject> = [
  { number: 100, body: form(`/ColorSpace<</CSf ${separation('InForm', '1 0 0 0')}>>`, '/CSf cs 0.5 scn 70 10 30 30 re f') },
  { number: 101, body: form(`/ColorSpace<</CSa ${separation('InAnnot')}>>`, '/CSa cs 1 scn 0 0 20 20 re f', '[0 0 20 20]') },
  {
    number: 102,
    body: streamBody(
      `/Type/XObject/Subtype/Image/Width 1/Height 1/BitsPerComponent 8/ColorSpace[/DeviceN[/ImgA/ImgB]/DeviceCMYK 103 0 R<</Subtype/NChannel/Colorants<</ImgA ${separation('ImgA')}/ImgB ${separation('ImgB', '1 0 0 0')}>>>>]`,
      '\u0080@',
    ),
  },
  { number: 103, body: streamBody('/FunctionType 4/Domain[0 1 0 1]/Range[0 1 0 1 0 1 0 1]', '{ 0 0 }') },
  { number: 104, body: `<</ShadingType 2/ColorSpace ${separation('InShading')}/Coords[0 0 100 0]/Function<</FunctionType 2/Domain[0 1]/C0[0]/C1[1]/N 1>>>>` },
];
const SPOT_RESOURCES = `/ColorSpace<</CSused ${separation('Used')}/CSunused ${separation('DeclaredOnly')}/CSall ${separation('All')}/CSnone ${separation('None')}/CSproc ${separation('Cyan')}>>/XObject<</Fm1 100 0 R/Im1 102 0 R>>/Shading<</Sh1 104 0 R>>`;
const annotation = (flags: string): string => `/Annots[<</Type/Annot/Subtype/Square${flags}/Rect[150 150 170 170]/AP<</N 101 0 R>>>>]`;

const type3Font = (procedure: string): ReadonlyArray<TestObject> => [
  {
    number: 110,
    body: '<</Type/Font/Subtype/Type3/FontBBox[0 0 1000 1000]/FontMatrix[0.001 0 0 0.001 0 0]/CharProcs<</a 111 0 R>>/Encoding<</Differences[97/a]>>/FirstChar 97/LastChar 97/Widths[1000]/Resources<</ColorSpace<</CSg 112 0 R>>>>>>',
  },
  { number: 111, body: streamBody('', `${procedure} /CSg cs 1 scn 0 0 1000 1000 re f`) },
];

const CASES: ReadonlyArray<PlateCase> = [
  { name: 'spots', pdf: { pages: page('/CSused cs 1 scn 10 10 50 50 re f /Fm1 Do /Im1 Do /Sh1 sh', SPOT_RESOURCES, annotation('')), objects: SPOT_OBJECTS } },
  {
    name: 'spots-print',
    pdf: { pages: page('/CSused cs 1 scn 10 10 50 50 re f /Fm1 Do /Im1 Do /Sh1 sh', SPOT_RESOURCES, annotation('/F 4')), objects: SPOT_OBJECTS },
  },
  {
    name: 'all-none',
    pdf: {
      pages: page(
        '/CSall cs 1 scn 10 10 50 50 re f /CSnone cs 1 scn 100 100 50 50 re f /CSproc cs 1 scn 60 120 20 20 re f',
        SPOT_RESOURCES,
        annotation('/F 4'),
      ),
      objects: SPOT_OBJECTS,
    },
  },
  {
    name: 'form-unused',
    pdf: {
      pages: page('0.4 g 10 10 50 50 re f /Fm1 Do', '/XObject<</Fm1 100 0 R>>'),
      objects: [{ number: 100, body: form(`/ColorSpace<</CS0 ${separation('FormUnused')}>>`, '0.6 g 70 10 30 30 re f') }],
    },
  },
  { name: 'cs-no-paint', pdf: { pages: page('/CS1 cs 1 scn 0 g 10 10 50 50 re f', `/ColorSpace<</CS1 ${separation('CsNoPaint')}>>`) } },
  { name: 'clip-only', pdf: { pages: page('/CS1 cs 1 scn 0 0 10 10 re W n', `/ColorSpace<</CS1 ${separation('CsThenClipOnly')}>>`) } },
  {
    name: 'separation-info',
    pdf: { pages: page('0.2 g 10 10 30 30 re f', '', `/SeparationInfo<</Pages[3 0 R]/DeviceColorant/SepInfoOnly/ColorSpace ${separation('SepInfoOnly')}>>`) },
  },
  {
    name: 'soft-mask',
    pdf: {
      pages: page(
        'q /GS1 gs 1 g 0 0 200 200 re f Q',
        '/ExtGState<</GS1<</Type/ExtGState/SMask<</S/Luminosity/G 100 0 R>>>>>>',
        '/Group<</S/Transparency/CS/DeviceGray>>',
      ),
      objects: [
        {
          number: 100,
          body: streamBody(
            `/Type/XObject/Subtype/Form/BBox[0 0 200 200]/Group<</S/Transparency/CS/DeviceGray/I true>>/Resources<</ColorSpace<</CSs ${separation('SMaskOnly')}>>>>`,
            '/CSs cs 1 scn 0 0 200 200 re f',
          ),
        },
      ],
    },
  },
  {
    name: 'd1-glyph',
    pdf: {
      pages: page('0.3 g BT /T1 24 Tf 50 50 Td (a) Tj ET', '/Font<</T1 110 0 R>>'),
      objects: [...type3Font('1000 0 0 0 1000 1000 d1'), { number: 112, body: separation('D1Glyph') }],
    },
  },
  {
    name: 'd0-glyph',
    pdf: {
      pages: page('0.3 g BT /T1 24 Tf 50 50 Td (a) Tj ET', '/Font<</T1 110 0 R>>'),
      objects: [...type3Font('1000 0 d0'), { number: 112, body: separation('D0Glyph') }],
    },
  },
  {
    name: 'uncoloured-pattern',
    pdf: {
      pages: page('/CS1 cs 0.5 /P0 scn 10 10 100 100 re f', '/ColorSpace<</CS1[/Pattern/DeviceGray]>>/Pattern<</P0 100 0 R>>'),
      objects: [
        {
          number: 100,
          body: streamBody(
            `/Type/Pattern/PatternType 1/PaintType 2/TilingType 1/BBox[0 0 10 10]/XStep 10/YStep 10/Resources<</ColorSpace<</CSp ${separation('UncolPattern')}>>>>`,
            '/CSp cs 1 scn 0 0 10 10 re f',
          ),
        },
      ],
    },
    // 8.6.8 makes colour operators in an uncoloured tiling pattern an error, and pdfwright declares the colorant; Ghostscript executes the selection and makes the plate.
    plated: ['UncolPattern'],
  },
  {
    name: 'uncoloured-pattern-base',
    pdf: {
      pages: page('/CS2 cs 0.7 /P0b scn 10 10 100 100 re f', `/ColorSpace<</CS2[/Pattern ${separation('UncolBase')}]>>/Pattern<</P0b 100 0 R>>`),
      objects: [
        {
          number: 100,
          body: streamBody('/Type/Pattern/PatternType 1/PaintType 2/TilingType 1/BBox[0 0 10 10]/XStep 10/YStep 10/Resources<<>>', '0 0 10 10 re f'),
        },
      ],
    },
  },
  {
    name: 'nchannel',
    pdf: {
      pages: page(
        '/CScn cs 1 1 scn 20 20 40 40 re f',
        `/ColorSpace<</CScn[/DeviceN[/Cyan/NChanComp]/DeviceCMYK 100 0 R<</Subtype/NChannel/Colorants<</NChanComp ${separation('NChanComp')}/NChanExtra ${separation('NChanExtra')}>>>>]>>`,
      ),
      objects: [{ number: 100, body: streamBody('/FunctionType 4/Domain[0 1 0 1]/Range[0 1 0 1 0 1 0 1]', '{ pop pop 0 0 0 0 }') }],
    },
  },
  { name: 'zero-tint', pdf: { pages: page('/CSz cs 0 scn 10 10 50 50 re f', `/ColorSpace<</CSz ${separation('ZeroTint')}>>`) } },
  { name: 'outside-crop', pdf: { pages: page('/CSo cs 1 scn 10000 10000 50 50 re f', `/ColorSpace<</CSo ${separation('OutsideCrop')}>>`) } },
  { name: 'fully-clipped', pdf: { pages: page('0 0 1 1 re W n /CSc cs 1 scn 50 50 40 40 re f', `/ColorSpace<</CSc ${separation('FullyClipped')}>>`) } },
  {
    name: 'invisible-text',
    pdf: { pages: page('/CSt cs 1 scn BT /F1 24 Tf 3 Tr 50 50 Td (A) Tj ET', `/ColorSpace<</CSt ${separation('TextInvisible')}>>${HELVETICA}`) },
  },
  {
    name: 'hidden-annotation',
    pdf: {
      pages: page('0.9 g 0 0 200 200 re f', '', '/Annots[<</Type/Annot/Subtype/Square/Rect[50 50 70 70]/F 6/AP<</N 100 0 R>>>>]'),
      objects: [{ number: 100, body: form(`/ColorSpace<</CSh ${separation('HiddenAnnot')}>>`, '/CSh cs 1 scn 0 0 20 20 re f', '[0 0 20 20]') }],
    },
  },
  {
    name: 'appearance-states',
    pdf: {
      pages: page('0.9 g 0 0 200 200 re f', '', '/Annots[<</Type/Annot/Subtype/Square/Rect[50 50 70 70]/F 4/AP<</N<</On 100 0 R/Off 101 0 R>>>>/AS/Off>>]'),
      objects: [
        { number: 100, body: form(`/ColorSpace<</CSon ${separation('OnOnly')}>>`, '/CSon cs 1 scn 0 0 20 20 re f', '[0 0 20 20]') },
        { number: 101, body: form(`/ColorSpace<</CSoff ${separation('OffOnly')}>>`, '/CSoff cs 1 scn 0 0 20 20 re f', '[0 0 20 20]') },
      ],
    },
    // Ghostscript prints the selected state of an appearance subdictionary without making its spot plate, reporting that it skips colour separations.
    unplated: ['OffOnly'],
  },
  {
    name: 'shading-pattern',
    pdf: {
      pages: page('/Pattern cs /P1 scn 10 10 100 100 re f', '/Pattern<</P1 100 0 R>>'),
      objects: [
        {
          number: 100,
          body: `<</Type/Pattern/PatternType 2/Shading<</ShadingType 2/ColorSpace ${separation('ShadeSpot')}/Coords[0 0 100 0]/Function<</FunctionType 2/Domain[0 1]/C0[0]/C1[1]/N 1>>>>>>`,
        },
      ],
    },
  },
  {
    name: 'image-mask',
    pdf: {
      pages: page('/CSim cs 1 scn q 100 0 0 100 10 10 cm /Im1 Do Q', `/ColorSpace<</CSim ${separation('ImageMaskSpot')}>>/XObject<</Im1 100 0 R>>`),
      objects: [
        {
          number: 100,
          body: streamBody('/Type/XObject/Subtype/Image/Width 4/Height 4/ImageMask true/BitsPerComponent 1/Decode[0 1]', '\u0000\u0000\u0000\u0000'),
        },
      ],
    },
  },
  {
    name: 'declared-beside-painted',
    pdf: {
      pages: page('/Fm1 Do', `/ColorSpace<</CSunused ${separation('DeclaredOnly2')}>>/XObject<</Fm1 100 0 R>>`),
      objects: [{ number: 100, body: form(`/ColorSpace<</CSf ${separation('PaintedElsewhere')}>>`, '/CSf cs 1 scn 20 20 40 40 re f') }],
    },
  },
  {
    name: 'inline-image-mask',
    pdf: {
      pages: page(
        '/CSii cs 1 scn q 100 0 0 100 10 10 cm BI /IM true /W 4 /H 4 /BPC 1 /D [0 1] ID \u0000\u0000\u0000\u0000 EI Q',
        `/ColorSpace<</CSii ${separation('InlineImgSpot')}>>`,
      ),
    },
  },
  { name: 'cs-only', pdf: { pages: page('/CS1 cs', `/ColorSpace<</CS1 ${separation('CsOnlyNoScn')}>>`) } },
  { name: 'cs-scn-only', pdf: { pages: page('/CS1 cs 1 scn', `/ColorSpace<</CS1 ${separation('CsScnNothing')}>>`) } },
  { name: 'cs-scn-in-q', pdf: { pages: page('q /CS1 cs 1 scn Q', `/ColorSpace<</CS1 ${separation('CsScnQQ')}>>`) } },
];

interface Relation {
  /** Spot colorants painted on the page without a plate. */
  readonly unplated: ReadonlyArray<string>;
  /** Plates of colorants neither painted nor selected on the page. */
  readonly plated: ReadonlyArray<string>;
}

// Ghostscript's tiffsep makes a plate when executed content selects a colorant's space, painting or not (the cs-only cases), so for spot colorants painted ⊆ plates ⊆ painted ∪ selected; the four process plates, All and None have no plates of their own.
const relation = (colorants: PageColorants, plates: ReadonlyArray<Uint8Array>): Relation => {
  const spots = colorants.colorants.filter(use => use.kind === 'spot');
  const painted = new Set(spots.filter(use => use.painted.length > 0).map(use => latin1Text(use.name)));
  const selected = new Set(spots.filter(use => use.selected.length > 0).map(use => latin1Text(use.name)));
  const made = new Set(plates.map(plate => latin1Text(plate)));
  return {
    unplated: [...painted].filter(name => !made.has(name)).toSorted(),
    plated: [...made].filter(name => !painted.has(name) && !selected.has(name)).toSorted(),
  };
};

const withDirectory = async <T>(run: (directory: string) => Promise<T>): Promise<T> => {
  const directory = await mkdtemp(path.join(tmpdir(), 'pdfwright-plates-'));
  try {
    return await run(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
};

const failingFiles = async (): Promise<ReadonlySet<string>> => {
  const parsed: unknown = JSON.parse(await readFile(path.join(CORPUS, 'expected-failures.json'), 'utf8'));
  const failing = new Set<string>();
  if (typeof parsed !== 'object' || parsed === null) {
    return failing;
  }
  for (const [file, entry] of Object.entries(parsed)) {
    if (typeof entry === 'object' && entry !== null && 'error' in entry) {
      failing.add(file);
    }
  }
  return failing;
};

// The relation on the first page of a case, rendered at 72 dpi.
const caseRelation = async (pdf: TextPdf): Promise<Relation | undefined> => {
  const bytes = textPdfBytes(pdf);
  const [colorants] = listColorants(loadDocument(bytes), { pages: [0] });
  const plates = await withDirectory(async directory => {
    const file = path.join(directory, 'case.pdf');
    await writeFile(file, bytes);
    return renderPagePlates(file, path.join(directory, 'plates'), 72);
  });
  // A page Ghostscript could not draw would read as a page without plates.
  if (plates.failed.has(1)) {
    throw new Error('Ghostscript could not draw the page of the case');
  }
  return colorants === undefined ? undefined : relation(colorants, plates.plates.get(1) ?? []);
};

// Each page of each file of a set that has spot colorants, against the plates of the pages Ghostscript draws.
const corpusDifferences = async (set: string, directory = path.join(CORPUS, set)): Promise<Array<string>> => {
  const failing = await failingFiles();
  const names = await readdir(directory).catch((): Array<string> => []);
  const files = names.filter(name => name.endsWith('.pdf') && !failing.has(`${set}/${name}`)).toSorted();
  if (set === 'govdocs1' && env['CI'] !== undefined && files.length === 0) {
    throw new Error('govdocs1 corpus is missing');
  }
  const differences: Array<string> = [];
  const next = async (index: number): Promise<Array<string>> => {
    const name = files[index];
    if (name === undefined) {
      return differences;
    }
    const file = path.join(directory, name);
    const bytes = new Uint8Array(await readFile(file));
    const pages = listColorants(loadDocument(bytes));
    if (pages.some(colorants => colorants.colorants.some(use => use.kind === 'spot'))) {
      const { plates, failed } = await withDirectory(async output => renderPagePlates(file, output));
      for (const colorants of pages) {
        if (failed.has(colorants.page + 1)) {
          continue;
        }
        const found = relation(colorants, plates.get(colorants.page + 1) ?? []);
        if (found.unplated.length > 0 || found.plated.length > 0) {
          differences.push(`${name} page ${String(colorants.page + 1)}: ${JSON.stringify(found)}`);
        }
      }
    }
    return next(index + 1);
  };
  return next(0);
};

// Each loadable file of a committed set whose colorants are not reported for each of its pages in order; a set without loadable files is refused, so that a missing set cannot pass.
const unreadPages = async (set: string): Promise<Array<string>> => {
  const failing = await failingFiles();
  const names = (await readdir(path.join(CORPUS, set))).filter(name => name.endsWith('.pdf') && !failing.has(`${set}/${name}`)).toSorted();
  if (names.length === 0) {
    throw new Error(`the ${set} set has no loadable files`);
  }
  const unread = await Promise.all(
    names.map(async name => {
      const document = loadDocument(new Uint8Array(await readFile(path.join(CORPUS, set, name))));
      const pages = listColorants(document).map(colorants => colorants.page);
      const expected = Array.from({ length: document.pageCount }, (_, index) => index);
      return pages.length === expected.length && pages.every((page, index) => page === expected[index]) ? [] : [`${name}: ${JSON.stringify(pages)}`];
    }),
  );
  return unread.flat();
};

describe('colorants against Ghostscript separations', () => {
  it.each(CASES)(
    'agrees with the plates of the $name case, apart from recorded differences',
    { timeout: 60_000 },
    async ({ pdf, unplated = [], plated = [] }) => {
      await expect(caseRelation(pdf)).resolves.toStrictEqual({ unplated, plated });
    },
  );

  // No file of these committed sets has a Separation or DeviceN space, so the plate comparison finds nothing to compare in them; what they check is that each loadable file is read page by page.
  it.each(['qpdf', 'cabinet', 'safedocs'])(
    'reads every page of each loadable file of the %s set, and agrees with the plates of any spot colorant',
    { timeout: 120_000 },
    async set => {
      await expect(Promise.all([unreadPages(set), corpusDifferences(set)])).resolves.toStrictEqual([[], []]);
    },
  );

  it('agrees with the plates of the fetched govdocs1 files', { timeout: 600_000 }, async () => {
    await expect(corpusDifferences('govdocs1', path.join(CORPUS, 'govdocs1/.cache/files'))).resolves.toStrictEqual([]);
  });
});

// A glyph of a Type 3 font drawn by the procedure given over 50…150 on the page, under the ExtGState NoFill (ca 0, CA 1) when asked, with the fill colour the spot FillSpot (magenta) and the stroke colour the spot StrokeSpot (cyan).
const type3Page = (procedure: string, mode: number, state = ''): Uint8Array =>
  textPdfBytes({
    pages: page(
      `${state} /F cs 1 scn /S CS 1 SCN BT /T 100 Tf ${String(mode)} Tr 50 50 Td (a) Tj ET`,
      `/ColorSpace<</F ${separation('FillSpot')}/S ${separation('StrokeSpot', '1 0 0 0')}>>/Font<</T 110 0 R>>/ExtGState<</NoFill<</ca 0/CA 1>>>>`,
    ),
    objects: [
      {
        number: 110,
        body: '<</Type/Font/Subtype/Type3/FontBBox[0 0 1000 1000]/FontMatrix[0.001 0 0 0.001 0 0]/CharProcs<</a 111 0 R>>/Encoding<</Differences[97/a]>>/FirstChar 97/LastChar 97/Widths[1000]>>',
      },
      { number: 111, body: streamBody('', procedure) },
    ],
  });

const D1_FILL = '1000 0 0 0 1000 1000 d1 0 0 1000 1000 re f';
// A square outline 100 units wide whose left edge runs along x = 70 on the page.
const D1_STROKE = '1000 0 0 0 1000 1000 d1 100 w 200 200 600 600 re S';
const D0_FILL = '1000 0 d0 0 0 1000 1000 re f';
const D0_STROKE = '1000 0 d0 100 w 200 200 600 600 re S';

describe('Type 3 text against Ghostscript separations', () => {
  // ISO 32000-1:2008, 9.3.6: "Only a value of 3 for text rendering mode shall have any effect on text displayed in a Type 3 font"; Table 113: a d1 glyph's description gives only its shape, painted in the colour of the text, and a d0 glyph's paints itself.
  // MuPDF is recorded as it draws the point: a d1 glyph in the stroke colour in mode 1 and not at all in mode 7.
  it.each([
    ['type3-tr1', D1_FILL, 1, '', 100, ['FillSpot'], [0, 255, 255]],
    ['type3-tr7', D1_FILL, 7, '', 100, ['FillSpot'], [255, 255, 255]],
    ['a d1 glyph that strokes, in mode 0', D1_STROKE, 0, '', 70, ['FillSpot'], [255, 0, 255]],
    ['a d1 glyph that strokes, in mode 1', D1_STROKE, 1, '', 70, ['FillSpot'], [0, 255, 255]],
    ['a d1 glyph that strokes, in mode 0 at fill alpha 0', D1_STROKE, 0, '/NoFill gs', 70, [], [255, 255, 255]],
    ['a d0 glyph that strokes, in mode 0', D0_STROKE, 0, '', 70, ['StrokeSpot'], [0, 255, 255]],
    ['a d0 glyph that strokes, in mode 1', D0_STROKE, 1, '', 70, ['StrokeSpot'], [0, 255, 255]],
    ['a d0 glyph that fills, in mode 0 at fill alpha 0', D0_FILL, 0, '/NoFill gs', 100, [], [255, 255, 255]],
    ['a d0 glyph that strokes, in mode 0 at fill alpha 0', D0_STROKE, 0, '/NoFill gs', 70, ['StrokeSpot'], [0, 255, 255]],
  ] as const)('reports as painted the spots Ghostscript inks for %s', { timeout: 60_000 }, async (_, procedure, mode, state, x, inked, mupdf) => {
    const bytes = type3Page(procedure, mode, state);
    const [colorants] = listColorants(loadDocument(bytes), { pages: [0] });
    const painted = (colorants?.colorants ?? []).filter(use => use.painted.length > 0).map(use => latin1Text(use.name));
    const rendered = await withDirectory(async directory => {
      const file = path.join(directory, 'case.pdf');
      await writeFile(file, bytes);
      const plates = await renderPlates(file, directory);
      const inks = await Promise.all(
        ['FillSpot', 'StrokeSpot'].map(async name => {
          const plate = await readPlate(plates, latin1Bytes(name));
          return plate.inkAt(x, plate.height - 100) > 0 ? [name] : [];
        }),
      );
      return { inked: inks.flat(), mupdf: await renderRgbPixel(file, path.join(directory, 'mupdf.pam'), x, 700) };
    });
    expect([painted, rendered]).toStrictEqual([inked, { inked, mupdf }]);
  });
});

// A coloured tiling cell showing text in the spot given.
const textCell = (spot: string, c1: string): string =>
  streamBody(
    `/PatternType 1/PaintType 1/TilingType 1/BBox[0 0 100 100]/XStep 100/YStep 100/Resources<<${HELVETICA}/ColorSpace<</CSs ${separation(spot, c1)}>>>>`,
    'BT /F1 80 Tf /CSs cs 1 scn 10 10 Td (A) Tj ET',
  );
const patternForm = (group: string, content: string): string =>
  streamBody(`/Type/XObject/Subtype/Form/BBox[0 0 200 200]${group}/Resources<</Pattern<</P 120 0 R>>/ExtGState<</Opaque<</ca 1>>>>>>`, content);
const CELL_PAGE_RESOURCES = '/Pattern<</P 120 0 R/Q 121 0 R>>/XObject<</Fm 130 0 R/G 131 0 R>>/ExtGState<</Clear<</ca 0>>/NoStroke<</ca 1/CA 0>>>>';
const CELL_OBJECTS: ReadonlyArray<TestObject> = [
  { number: 120, body: textCell('Red', '0 1 1 0') },
  { number: 121, body: textCell('Blue', '1 1 0 0') },
  { number: 130, body: patternForm('', '/Opaque gs /Pattern cs /P scn 0 0 200 200 re f') },
  { number: 131, body: patternForm('/Group<</S/Transparency>>', '/Pattern cs /P scn 0 0 200 200 re f') },
];

// The number of pixels of a P6 image, as pdftoppm writes it, that are not white.
const inkedPpmPixels = (bytes: Uint8Array): number => {
  const header = /^P6\s+(\d+)\s+(\d+)\s+255\s/u.exec(new TextDecoder('latin1').decode(bytes.subarray(0, 64)));
  if (header === null) {
    throw new Error('invalid pdftoppm output');
  }
  const data = bytes.subarray(header[0].length);
  let inked = 0;
  for (let offset = 0; offset + 2 < data.length; offset += 3) {
    inked += data[offset] === 255 && data[offset + 1] === 255 && data[offset + 2] === 255 ? 0 : 1;
  }
  return inked;
};

const inkedPamPixels = (bytes: Uint8Array): number => {
  const { data } = parsePam(bytes);
  let inked = 0;
  for (let offset = 0; offset + 2 < data.length; offset += 3) {
    inked += data[offset] === 255 && data[offset + 1] === 255 && data[offset + 2] === 255 ? 0 : 1;
  }
  return inked;
};

describe('tiling pattern cells against Ghostscript, MuPDF and Poppler', () => {
  // ISO 32000-1:2008, 11.6.7: the cell starts at the default transparency parameters, and its result is painted at those of the paint.
  it.each([
    ['a form that starts at fill alpha 0 and fills at 1', '/Clear gs /Fm Do', ['Red']],
    ['a transparency group drawn at fill alpha 0', '/Clear gs /G Do', []],
    ['a fill at fill alpha 1 and a stroke at stroke alpha 0', '/NoStroke gs 20 w /Pattern cs /P scn /Pattern CS /Q SCN 0 0 200 200 re B', ['Red']],
  ] as const)('reports as painted the spots the renderers ink for %s', { timeout: 60_000 }, async (_, content, inked) => {
    const bytes = textPdfBytes({ pages: page(content, CELL_PAGE_RESOURCES), objects: CELL_OBJECTS });
    const [colorants] = listColorants(loadDocument(bytes), { pages: [0] });
    const painted = (colorants?.colorants ?? []).filter(use => use.kind === 'spot' && use.painted.length > 0).map(use => latin1Text(use.name));
    const rendered = await withDirectory(async directory => {
      const file = path.join(directory, 'case.pdf');
      await writeFile(file, bytes);
      const plates = await renderPlates(file, directory);
      const spots = await Promise.all(
        ['Blue', 'Red'].map(async name => {
          // Ghostscript makes no plate for a colorant no executed content selects.
          if (!plates.some(plate => latin1Text(plate.name) === name)) {
            return [];
          }
          const plate = await readPlate(plates, latin1Bytes(name));
          for (let y = 0; y < plate.height; y++) {
            for (let x = 0; x < plate.width; x++) {
              if (plate.inkAt(x, y) > 0) {
                return [name];
              }
            }
          }
          return [];
        }),
      );
      const mupdf = await runChecked('mutool', ['draw', '-q', '-r', '72', '-c', 'rgb', '-F', 'pam', '-o', '-', file, '1']);
      const poppler = await runChecked('pdftoppm', ['-r', '72', '-f', '1', '-l', '1', file]);
      return { spots: spots.flat(), mupdf: inkedPamPixels(mupdf.stdout) > 0, poppler: inkedPpmPixels(poppler.stdout) > 0 };
    });
    expect([painted, rendered]).toStrictEqual([inked, { spots: inked, mupdf: inked.length > 0, poppler: inked.length > 0 }]);
  });
});

// Group On (object 150) is on and Off (151) off; the spot OC, in magenta, is what every case paints or selects.
const OC_CATALOG = '/OCProperties<</OCGs[150 0 R 151 0 R 152 0 R]/D<</OFF[151 0 R]>>>>';
const OC_RESOURCES = `/ColorSpace<</CSoc ${separation('OC')}/CSup[/Pattern ${separation('OC')}]>>/Properties<</On 150 0 R/Off 151 0 R/Unprinted 152 0 R>>/XObject<</Fm 160 0 R/Im 161 0 R>>/Shading<</Sh 162 0 R>>/Pattern<</P 163 0 R/SP 166 0 R/UP 167 0 R>>/Font<</T3 164 0 R/D1 168 0 R>>`;
const ocObjects = (formEntry: string, imageEntry: string): ReadonlyArray<TestObject> => [
  { number: 150, body: '<</Type/OCG/Name(On)>>' },
  { number: 151, body: '<</Type/OCG/Name(Off)>>' },
  { number: 152, body: '<</Type/OCG/Name(Unprinted)/Usage<</Print<</PrintState/OFF>>>>>>' },
  {
    number: 167,
    body: streamBody(
      '/PatternType 1/PaintType 2/TilingType 1/BBox[0 0 200 200]/XStep 200/YStep 200/Resources<</Properties<</Off 151 0 R>>>>',
      '/OC /Off BDC 0 0 200 200 re f EMC',
    ),
  },
  {
    number: 168,
    body: '<</Type/Font/Subtype/Type3/FontBBox[0 0 1000 1000]/FontMatrix[0.001 0 0 0.001 0 0]/CharProcs<</a 169 0 R>>/Encoding<</Differences[97/a]>>/FirstChar 97/LastChar 97/Widths[1000]/Resources<</Properties<</Off 151 0 R>>>>>>',
  },
  { number: 169, body: streamBody('', '1000 0 0 0 1000 1000 d1 /OC /Off BDC 0 0 1000 1000 re f EMC') },
  {
    number: 166,
    body: `<</Type/Pattern/PatternType 2/Shading<</ShadingType 2/ColorSpace ${separation('OC')}/Coords[0 0 100 0]/Function<</FunctionType 2/Domain[0 1]/C0[1]/C1[1]/N 1>>>>>>`,
  },
  {
    number: 160,
    body: streamBody(
      `/Type/XObject/Subtype/Form/BBox[0 0 200 200]${formEntry}/Resources<</ColorSpace<</CSf ${separation('OC')}>>>>`,
      '/CSf cs 1 scn 10 10 50 50 re f',
    ),
  },
  { number: 161, body: streamBody(`/Type/XObject/Subtype/Image/Width 1/Height 1/ColorSpace ${separation('OC')}/BitsPerComponent 8${imageEntry}`, 'ÿ') },
  { number: 162, body: `<</ShadingType 2/ColorSpace ${separation('OC')}/Coords[0 0 100 0]/Function<</FunctionType 2/Domain[0 1]/C0[1]/C1[1]/N 1>>>>` },
  {
    number: 163,
    body: streamBody(
      `/PatternType 1/PaintType 1/TilingType 1/BBox[0 0 200 200]/XStep 200/YStep 200/Resources<</ColorSpace<</CSc ${separation('OC')}>>>>`,
      '/CSc cs 1 scn 0 0 200 200 re f',
    ),
  },
  {
    number: 164,
    body: `<</Type/Font/Subtype/Type3/FontBBox[0 0 1000 1000]/FontMatrix[0.001 0 0 0.001 0 0]/CharProcs<</a 165 0 R>>/Encoding<</Differences[97/a]>>/FirstChar 97/LastChar 97/Widths[1000]/Resources<</ColorSpace<</CSg ${separation('OC')}>>>>>>`,
  },
  { number: 165, body: streamBody('', '1000 0 d0 /CSg cs 1 scn 0 0 1000 1000 re f') },
];

interface OptionalContentCase {
  readonly name: string;
  readonly content: string;
  readonly formEntry?: string;
  readonly imageEntry?: string;
  readonly annotation?: string;
  /** The spot's painted, selected and declared lists, as `p=… s=… d=…`. */
  readonly reported: string;
  /** Whether Ghostscript's tiffsep makes the spot's plate, and no other spot plate: for the specification, when the spot is painted or selected. */
  readonly plate: boolean;
  /** Whether each renderer inks the page: for the specification, when the spot is painted. */
  readonly ink: { readonly gs: boolean; readonly mupdf: boolean; readonly poppler: boolean };
}

const NO_INK = { gs: false, mupdf: false, poppler: false };
const SELECTED_HIDDEN = 'p= s=colour-space-only d=resources,hidden-optional-content';
const SKIPPED_HIDDEN = 'p= s= d=resources,hidden-optional-content';

// ISO 32000-1:2008, 8.11.3.1: hidden content "shall not be drawn", but its graphics state operations "shall still be applied", and an object hidden by its own OC entry "may be skipped entirely".
const OPTIONAL_CONTENT_CASES: ReadonlyArray<OptionalContentCase> = [
  {
    name: 'a fill in visible marked content',
    content: '/OC /On BDC /CSoc cs 1 scn 10 10 50 50 re f EMC',
    reported: 'p=fill s= d=',
    plate: true,
    ink: { gs: true, mupdf: true, poppler: true },
  },
  {
    name: 'cs and a fill in hidden marked content',
    content: '/OC /Off BDC /CSoc cs 1 scn 10 10 50 50 re f EMC',
    reported: SELECTED_HIDDEN,
    plate: true,
    ink: NO_INK,
  },
  { name: 'a visible cs and a hidden fill', content: '/CSoc cs 1 scn /OC /Off BDC 10 10 50 50 re f EMC', reported: SELECTED_HIDDEN, plate: true, ink: NO_INK },
  { name: 'a form drawn in hidden marked content', content: '/OC /Off BDC /Fm Do EMC', reported: SELECTED_HIDDEN, plate: true, ink: NO_INK },
  { name: 'a form its own OC entry hides', content: '/Fm Do', formEntry: '/OC 151 0 R', reported: SKIPPED_HIDDEN, plate: false, ink: NO_INK },
  {
    name: 'an image its own OC entry hides',
    content: 'q 50 0 0 50 10 10 cm /Im Do Q',
    imageEntry: '/OC 151 0 R',
    reported: SKIPPED_HIDDEN,
    plate: false,
    ink: NO_INK,
  },
  {
    name: 'an image drawn in hidden marked content',
    content: '/OC /Off BDC q 50 0 0 50 10 10 cm /Im Do Q EMC',
    reported: SKIPPED_HIDDEN,
    plate: false,
    ink: NO_INK,
  },
  { name: 'a shading in hidden marked content', content: '/OC /Off BDC /Sh sh EMC', reported: SKIPPED_HIDDEN, plate: false, ink: NO_INK },
  {
    name: 'the cell of a pattern a hidden fill paints',
    content: '/Pattern cs /P scn /OC /Off BDC 10 10 50 50 re f EMC',
    reported: SKIPPED_HIDDEN,
    plate: false,
    ink: NO_INK,
  },
  {
    name: 'the procedure of hidden Type 3 text',
    content: '/OC /Off BDC BT /T3 50 Tf 10 10 Td (a) Tj ET EMC',
    reported: SKIPPED_HIDDEN,
    plate: false,
    ink: NO_INK,
  },
  // 8.7.3.3 and Table 113: an uncoloured cell and a d1 glyph procedure give the shape the colour paints, so one that paints only hidden content leaves no mark.
  {
    name: 'an uncoloured tiling pattern whose cell paints only in hidden content',
    content: '/CSup cs 1 /UP scn 10 10 50 50 re f',
    reported: SELECTED_HIDDEN,
    plate: true,
    ink: NO_INK,
  },
  {
    name: 'a d1 glyph whose procedure paints only in hidden content',
    content: '/CSoc cs 1 scn BT /D1 50 Tf 10 10 Td (a) Tj ET',
    reported: SELECTED_HIDDEN,
    plate: true,
    ink: NO_INK,
  },
  // Ghostscript makes a plate for the shading a shading pattern paints in once scn chooses the pattern, painting or not, which pdfwright does not report as a selection, hidden or not.
  {
    name: 'a fill with a shading pattern in hidden marked content',
    content: '/OC /Off BDC /Pattern cs /SP scn 10 10 50 50 re f EMC',
    reported: SKIPPED_HIDDEN,
    plate: true,
    ink: NO_INK,
  },
  // 8.11.4.5 has a printing application use the default configuration alone, as MuPDF and Poppler do; Ghostscript applies the group's own PrintState OFF, keeping the plate blank, and pdfwright warns of it.
  {
    name: 'a fill in a group whose own PrintState is OFF',
    content: '/OC /Unprinted BDC /CSoc cs 1 scn 10 10 50 50 re f EMC',
    reported: 'p=fill s= d=',
    plate: true,
    ink: { gs: false, mupdf: true, poppler: true },
  },
  // Ghostscript draws an annotation whose OC entry hides it, and makes its plate; MuPDF and Poppler leave it out.
  {
    name: 'a printable annotation its OC entry hides',
    content: '',
    annotation: '/F 4/OC 151 0 R',
    reported: SKIPPED_HIDDEN,
    plate: true,
    ink: { gs: true, mupdf: false, poppler: false },
  },
];

describe('optional content against Ghostscript separations, MuPDF and Poppler', () => {
  it.each(OPTIONAL_CONTENT_CASES)(
    'reports the spot of $name as each renderer plates and inks it',
    { timeout: 60_000 },
    async ({ content, formEntry = '', imageEntry = '', annotation: entries, reported, plate, ink }) => {
      const annotations = entries === undefined ? '' : `/Annots[<</Type/Annot/Subtype/Square/Rect[0 0 200 200]${entries}/AP<</N 160 0 R>>>>]`;
      const bytes = textPdfBytes({ pages: page(content, OC_RESOURCES, annotations), objects: ocObjects(formEntry, imageEntry), catalog: OC_CATALOG });
      const [colorants] = listColorants(loadDocument(bytes), { pages: [0] });
      const spot = colorants?.colorants.find(use => latin1Text(use.name) === 'OC');
      const rendered = await withDirectory(async directory => {
        const file = path.join(directory, 'case.pdf');
        await writeFile(file, bytes);
        const plates = await renderPlates(file, directory);
        const made = plates.some(file => latin1Text(file.name) === 'OC');
        let inked = false;
        if (made) {
          const spotPlate = await readPlate(plates, latin1Bytes('OC'));
          for (let y = 0; y < spotPlate.height && !inked; y++) {
            for (let x = 0; x < spotPlate.width && !inked; x++) {
              inked = spotPlate.inkAt(x, y) > 0;
            }
          }
        }
        const mupdf = await runChecked('mutool', ['draw', '-q', '-r', '72', '-c', 'rgb', '-F', 'pam', '-o', '-', file, '1']);
        const poppler = await runChecked('pdftoppm', ['-r', '72', '-f', '1', '-l', '1', file]);
        return {
          plates: plates.map(file => latin1Text(file.name)).toSorted(),
          ink: { gs: inked, mupdf: inkedPamPixels(mupdf.stdout) > 0, poppler: inkedPpmPixels(poppler.stdout) > 0 },
        };
      });
      const summary = spot === undefined ? undefined : `p=${spot.painted.join(',')} s=${spot.selected.join(',')} d=${spot.declared.join(',')}`;
      expect([summary, rendered]).toStrictEqual([reported, { plates: plate ? ['OC'] : [], ink }]);
    },
  );
});
