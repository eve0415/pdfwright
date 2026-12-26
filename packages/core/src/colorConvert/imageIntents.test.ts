import type { ContentOperation } from '../content/contentOperations.ts';
import type { InlineImageKey } from '../content/inlineImageParameters.ts';
import type { LoadedDocument } from '../document/loadDocument.ts';
import type { RenderingIntent } from '../icc/iccStructure.ts';
import type { PdfDirectObject, PdfObject } from '../object/pdfObject.ts';
import type { TestObject } from '../testing/pdfBuilder.ts';

import { describe, expect, it } from 'vitest';

import fograBytes from '../../../../tests/fixtures/icc/fogra28l.icc?icc-bytes';
import srgbBytes from '../../../../tests/fixtures/icc/sRGB2014.icc?icc-bytes';
import { directValues, readContent } from '../content/contentOperations.ts';
import { inlineImageParameters } from '../content/inlineImageParameters.ts';
import { loadDocument } from '../document/loadDocument.ts';
import { deflateZlib } from '../flate/deflate.ts';
import { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import { pdfArray, pdfDictionary, pdfInteger, pdfName, pdfReference } from '../object/pdfObject.ts';
import { renderPage } from '../render/renderPage.ts';
import { buildPdf, latin1Bytes, streamBody } from '../testing/pdfBuilder.ts';

import { convertToCmyk } from './convertToCmyk.ts';

const OPTIONS = { sourceRgbProfile: srgbBytes, outputProfile: fograBytes, outputIntent: { outputConditionIdentifier: 'FOGRA28' } } as const;
const TINT = '<</FunctionType 2/Domain[0 1]/C0[.9 .9 1]/C1[.2 .4 .6]/N 1>>';
const SEPARATION = `[/Separation/Ink/DeviceRGB ${TINT}]`;

/** A page with `content` whose resources hold image 5 in `space`, with the further `entries`, that space and font 6, and the further `objects`. */
const imagePage = (space: string, content: string, entries = '', objects: ReadonlyArray<TestObject> = []): LoadedDocument =>
  loadDocument(
    buildPdf([
      {
        xref: 'classic',
        trailer: '/Root 1 0 R',
        objects: [
          { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
          { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
          {
            number: 3,
            body: `<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 100]/Resources<</XObject<</Im 5 0 R>>/ColorSpace<</C ${space}>>/Font<</F 6 0 R>>>>/Contents 4 0 R>>`,
          },
          { number: 4, body: streamBody('', content) },
          {
            number: 5,
            body: streamBody(`/Type/XObject/Subtype/Image/Width 1/Height 1/BitsPerComponent 8/ColorSpace ${space}${entries}`, '\u0000'),
          },
          ...objects,
        ],
      },
    ]).bytes,
  );

/** What `value` holds, the items of arrays and dictionaries one after another and each object in the place of the references to it. */
const heldBy = (document: LoadedDocument, value: PdfDirectObject | undefined): ReadonlyArray<PdfObject> => {
  const found = value?.kind === 'reference' ? document.get(value) : value;
  if (found?.kind === 'array') {
    return found.items.flatMap(item => heldBy(document, item));
  }
  if (found?.kind === 'dictionary') {
    return [...found.entries.entries()].flatMap(([, item]) => heldBy(document, item));
  }
  return found === undefined ? [] : [found];
};

/** The converted spaces of image 5 and of the ColorSpace resource. */
const converted = (
  document: LoadedDocument,
  intent: 'document' | RenderingIntent = 'document',
): Readonly<Record<'image' | 'resource', ReadonlyArray<PdfObject>>> => {
  convertToCmyk(document, { ...OPTIONS, intent });
  const image = document.get(pdfReference(5, 0));
  const spaces = document.page(0).resources().get(pdfName('ColorSpace').bytes);
  return {
    image: heldBy(document, image.kind === 'stream' ? image.dictionary.get(pdfName('ColorSpace').bytes) : undefined),
    resource: heldBy(document, spaces?.kind === 'dictionary' ? spaces.entries.get(pdfName('C').bytes) : undefined),
  };
};

// ISO 32000-1:2008, 8.6.5.8 and Table 89: an image is painted with the intent of its Intent entry, or else the one in force where Do paints it.
describe.each([
  { name: 'the lookup of an image in an Indexed space', space: '[/Indexed/DeviceRGB 0<E6E6FF>]' },
  { name: 'the tint transform of an image in a Separation', space: SEPARATION },
  { name: 'the tint transform of an image in an Indexed space over a Separation', space: `[/Indexed ${SEPARATION} 0<80>]` },
  { name: 'the tint transform of an image in a DeviceN', space: `[/DeviceN[/Ink]/DeviceRGB ${TINT}]` },
])('the intent that $name is converted with', ({ space }) => {
  const absolute = converted(imagePage(space, '/Im Do'), 'absoluteColorimetric');
  const relative = converted(imagePage(space, '/Im Do'), 'relativeColorimetric');

  it('differs between the intents compared here', () => {
    expect(absolute.image).not.toStrictEqual(relative.image);
  });

  it.each([
    { name: 'the one in force where Do paints it', content: '/AbsoluteColorimetric ri /Im Do', entries: '', expected: absolute },
    { name: 'that of its Intent entry', content: '/Im Do', entries: '/Intent/AbsoluteColorimetric', expected: absolute },
    {
      name: 'its Intent entry before the one in force',
      content: '/AbsoluteColorimetric ri /Im Do',
      entries: '/Intent/RelativeColorimetric',
      expected: relative,
    },
  ])('is $name, while a space of the resources is converted as a definition', ({ content, entries, expected }) => {
    expect(converted(imagePage(space, content, entries))).toStrictEqual({ image: expected.image, resource: relative.resource });
  });

  it('is refused when content paints the image under two', () => {
    expect(() => converted(imagePage(space, '/Im Do /AbsoluteColorimetric ri /Im Do'))).toThrow(
      expect.objectContaining({ name: 'ValidationError', reason: 'color-space' }),
    );
  });
});

/** The operations of the converted page content that paint an image. */
const imageOperations = (document: LoadedDocument): ReadonlyArray<ContentOperation> => {
  const contents = document.get(document.page(0).reference);
  const reference = contents.kind === 'dictionary' ? contents.entries.get(pdfName('Contents').bytes) : undefined;
  if (reference?.kind !== 'reference') {
    throw new Error('the page has no single content stream');
  }
  return [...readContent(document.decodeStream(reference).data, 32)].filter(({ operator }) => operator === 'BI' || operator === 'Do');
};

/** The image that the converted page paints with its first image operator: the parameters of an inline one, or the image XObject that Do names. */
const paintedImage = (
  document: LoadedDocument,
): { readonly inline: boolean; readonly value: (key: InlineImageKey) => PdfDirectObject | undefined; readonly data: Uint8Array } => {
  const [operation] = imageOperations(document);
  if (operation?.inlineImage !== undefined) {
    const parameters = inlineImageParameters(directValues(operation.inlineImage.parameters));
    return { inline: true, value: key => parameters.get(key), data: Uint8Array.from(operation.inlineImage.data) };
  }
  const [name] = operation?.operands ?? [];
  const images = document.page(0).resources().get(pdfName('XObject').bytes);
  const reference = images?.kind === 'dictionary' && name?.kind === 'name' ? images.entries.get(name.bytes) : undefined;
  const image = reference?.kind === 'reference' ? document.get(reference) : undefined;
  if (reference?.kind !== 'reference' || image?.kind !== 'stream') {
    throw new Error('the page paints no image');
  }
  return { inline: false, value: key => image.dictionary.get(pdfName(key).bytes), data: document.decodeStream(reference).data };
};

const inlineImage = (color: string, entries = ''): string => `BI /W 1 /H 1 /BPC 8 /CS ${color}${entries} ID \u0000 EI`;

// ISO 32000-1:2008, 8.9.7: an inline image can name any space of the ColorSpace resources, which other content paints with too, and is painted with its Intent entry or else the intent in force there as an image XObject is.
describe.each([
  { name: 'an Indexed space', space: '[/Indexed/DeviceRGB 0<E6E6FF>]', color: '/C', inline: true },
  { name: 'a Separation', space: SEPARATION, color: '/C', inline: false },
  { name: 'an Indexed space over a Separation', space: `[/Indexed ${SEPARATION} 0<80>]`, color: '/C', inline: false },
  { name: 'an Indexed space of its own over a named Separation', space: SEPARATION, color: '[/I /C 0<80>]', inline: false },
  { name: 'a DeviceN', space: `[/DeviceN[/Ink]/DeviceRGB ${TINT}]`, color: '/C', inline: false },
])('an inline image that names $name of the resources', ({ space, color, inline }) => {
  const own = color === '/C' ? space : `[/Indexed ${space} 0<80>]`;
  const expected = converted(imagePage(own, '/Im Do'), 'absoluteColorimetric');
  const { resource } = converted(imagePage(space, '/Im Do'));

  it.each([
    { by: 'its Intent entry', content: inlineImage(color, ' /Intent /AbsoluteColorimetric') },
    { by: 'the intent in force', content: `/AbsoluteColorimetric ri ${inlineImage(color)}` },
  ])('is converted with $by, while the space of the resources is converted as a definition', ({ content }) => {
    const document = imagePage(space, content);
    expect(converted(document).resource).toStrictEqual(resource);
    const image = paintedImage(document);
    expect([image.inline, heldBy(document, image.value('ColorSpace')), image.data]).toStrictEqual([inline, expected.image, Uint8Array.of(0)]);
    // One painted with the intent of a definition, which its Intent entry gives before the one in force, keeps the name.
    const kept = imagePage(space, `/AbsoluteColorimetric ri ${inlineImage(color, ' /Intent /RelativeColorimetric')}`);
    convertToCmyk(kept, OPTIONS);
    expect(heldBy(kept, paintedImage(kept).value('ColorSpace'))).toContainEqual(pdfName('C'));
  });
});

interface SpacePage {
  readonly resources: string;
  readonly content: string;
  /** Further entries of the page. */
  readonly entries?: string;
}

/** The colour of each of `pages`, four units wide and high, once the document that holds them and `objects`, which start at 100, is converted. */
const convertedPages = (pages: ReadonlyArray<SpacePage>, objects: ReadonlyArray<TestObject>): ReadonlyArray<ReadonlyArray<number>> => {
  const document = loadDocument(
    buildPdf([
      {
        xref: 'classic',
        trailer: '/Root 1 0 R',
        objects: [
          { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
          { number: 2, body: `<</Type/Pages/Kids[${pages.map((_, index) => `${String(10 + 2 * index)} 0 R`).join(' ')}]/Count ${String(pages.length)}>>` },
          ...pages.flatMap(({ resources, content, entries = '' }, index) => [
            {
              number: 10 + 2 * index,
              body: `<</Type/Page/Parent 2 0 R/MediaBox[0 0 4 4]/Resources<<${resources}>>/Contents ${String(11 + 2 * index)} 0 R${entries}>>`,
            },
            { number: 11 + 2 * index, body: streamBody('', content) },
          ]),
          ...objects,
        ],
      },
    ]).bytes,
  );
  convertToCmyk(document, OPTIONS);
  return pages.map((_, index) => [...renderPage(document, index, { size: { kind: 'fit', width: 4, height: 4 } }).rgba.subarray(0, 4)]);
};

const spaceResource = (space: string): string => `/ColorSpace<</C ${space}>>`;
const ABSOLUTE = '/AbsoluteColorimetric ri';
const FULL_PAGE = '4 0 0 4 0 0 cm';

/** The colour of a page whose own content paints the image over it in `space`. */
const paintedColor = (space: string, intent = ''): ReadonlyArray<number> | undefined =>
  convertedPages([{ resources: spaceResource(space), content: `${intent} ${FULL_PAGE} ${inlineImage('/C')}` }], [])[0];

const TILE = '/Type/Pattern/PatternType 1/PaintType 1/TilingType 1/BBox[0 0 4 4]/XStep 4/YStep 4';
const FORM = '/Type/XObject/Subtype/Form/BBox[0 0 4 4]';
const STAMP: SpacePage = { resources: '', content: '', entries: '/Annots[<</Type/Annot/Subtype/Stamp/Rect[0 0 4 4]/F 4/AP<</N 100 0 R>>>>]' };

// ISO 32000-1:2008, 8.7.3.1 and 12.5.5: a pattern cell and an appearance stream are content of their own, whose names their Resources define.
describe.each([
  { name: 'an Indexed space', space: '[/Indexed/DeviceRGB 0<E6E6FF>]' },
  { name: 'a Separation', space: SEPARATION },
  { name: 'an Indexed space over a Separation', space: `[/Indexed ${SEPARATION} 0<80>]` },
])('an inline image that names $name in content that is converted once', ({ space }) => {
  it.each([
    { content: 'a tiling pattern', entries: TILE, page: { resources: '/Pattern<</P 100 0 R>>', content: '/Pattern cs /P scn 0 0 4 4 re f' } },
    { content: 'an annotation appearance', entries: FORM, page: STAMP },
  ])('is converted with its own intent in $content, with Resources of its own and without them', ({ entries, page }) => {
    const absolute = paintedColor(space, ABSOLUTE);
    expect(absolute).not.toStrictEqual(paintedColor(space));
    const painted = [`${ABSOLUTE} ${FULL_PAGE} ${inlineImage('/C')}`, `${FULL_PAGE} ${inlineImage('/C', ' /Intent /AbsoluteColorimetric')}`].flatMap(
      content => [
        ...convertedPages([page], [{ number: 100, body: streamBody(`${entries}/Resources<<${spaceResource(space)}>>`, content) }]),
        ...convertedPages([{ ...page, resources: `${page.resources}${spaceResource(space)}` }], [{ number: 100, body: streamBody(entries, content) }]),
      ],
    );
    expect(painted).toStrictEqual([absolute, absolute, absolute, absolute]);
  });
});

const INDEXED = { space: '[/Indexed/DeviceRGB 0<E6E6FF>]', other: '[/Indexed/DeviceRGB 0<33E64D>]' };
const SPOT = { space: SEPARATION, other: SEPARATION.replace('.9 .9 1', '.2 .9 .3') };

const fontObject = (resources: string): TestObject => ({
  number: 101,
  body: `<</Type/Font/Subtype/Type3/FontBBox[0 0 1 1]/FontMatrix[1 0 0 1 0 0]/CharProcs<</A 100 0 R>>/Encoding<</Differences[65/A]>>/FirstChar 65/LastChar 65/Widths[1]${resources}>>`,
});
const SHOWN = 'BT /F 4 Tf (A) Tj ET';
const PATTERNED = '/Pattern cs /P scn 0 0 4 4 re f';
/** Two pages with `content`, painted with the intent of a definition on the first and another on the second. */
const underBoth = (resources: string, content: string): ReadonlyArray<SpacePage> => [
  { resources, content },
  { resources, content: `${ABSOLUTE} ${content}` },
];

// Conversion writes one version of a glyph, pattern or appearance, and of a form that a glyph draws, whose names it cannot change either (ISO 32000-1:2008, 9.6.5, Table 112).
describe('an inline image that names a space in content that several places share', () => {
  /** What pages paint for their content and the space of their Resources, with `objects`. */
  type Shared = (space: string, other: string) => { readonly pages: ReadonlyArray<SpacePage>; readonly objects: ReadonlyArray<TestObject> };
  it.each<{ readonly name: string; readonly kinds: ReadonlyArray<typeof INDEXED>; readonly shared: Shared; readonly spaces: ReadonlyArray<'space' | 'other'> }>(
    [
      {
        name: 'a glyph that is shown under two intents',
        kinds: [INDEXED],
        shared: space => ({
          pages: underBoth('/Font<</F 101 0 R>>', SHOWN),
          objects: [fontObject(`/Resources<<${spaceResource(space)}>>`), { number: 100, body: streamBody('', `1 0 d0 ${inlineImage('/C')}`) }],
        }),
        spaces: ['space', 'space'],
      },
      {
        name: 'a glyph that takes the spaces of two pages',
        kinds: [INDEXED],
        shared: (space, other) => ({
          pages: [space, other].map(own => ({ resources: `/Font<</F 101 0 R>>${spaceResource(own)}`, content: `${ABSOLUTE} ${SHOWN}` })),
          objects: [fontObject(''), { number: 100, body: streamBody('', `1 0 d0 ${inlineImage('/C')}`) }],
        }),
        spaces: ['space', 'other'],
      },
      {
        name: 'a form drawn by a glyph that is shown under two intents',
        kinds: [INDEXED, SPOT],
        shared: space => ({
          pages: underBoth('/Font<</F 101 0 R>>', SHOWN),
          objects: [
            fontObject('/Resources<</XObject<</Fm 102 0 R>>>>'),
            { number: 100, body: streamBody('', '1 0 d0 /Fm Do') },
            { number: 102, body: streamBody(`${FORM}/Resources<<${spaceResource(space)}>>`, inlineImage('/C')) },
          ],
        }),
        spaces: ['space', 'space'],
      },
      {
        name: 'an appearance that takes the spaces of two pages',
        kinds: [INDEXED, SPOT],
        shared: (space, other) => ({
          pages: [space, other].map(own => ({ ...STAMP, resources: spaceResource(own) })),
          objects: [{ number: 100, body: streamBody(FORM, `${ABSOLUTE} ${FULL_PAGE} ${inlineImage('/C')}`) }],
        }),
        spaces: ['space', 'other'],
      },
      {
        name: 'a pattern defined in a form that is drawn under two intents',
        kinds: [INDEXED, SPOT],
        shared: space => ({
          pages: underBoth('/XObject<</Fm 102 0 R>>', '/Fm Do'),
          objects: [
            { number: 100, body: streamBody(`${TILE}/Resources<<${spaceResource(space)}>>`, `${FULL_PAGE} ${inlineImage('/C')}`) },
            { number: 102, body: streamBody(`${FORM}/Resources<</Pattern<</P 100 0 R>>>>`, PATTERNED) },
          ],
        }),
        spaces: ['space', 'space'],
      },
      {
        name: 'a pattern without Resources that names an image of each page too',
        kinds: [SPOT],
        shared: space => ({
          pages: [103, 104].map(image => ({
            resources: `/Pattern<</P 100 0 R>>/XObject<</Im ${String(image)} 0 R>>${spaceResource(space)}`,
            content: PATTERNED,
          })),
          objects: [
            { number: 100, body: streamBody(TILE, `/Im Do ${ABSOLUTE} ${FULL_PAGE} ${inlineImage('/C')}`) },
            ...[103, 104].map((number, index) => ({
              number,
              body: streamBody('/Type/XObject/Subtype/Image/Width 1/Height 1/BitsPerComponent 8/ColorSpace/DeviceGray', String(index)),
            })),
          ],
        }),
        spaces: ['space', 'space'],
      },
    ],
  )('keeps the space of the resources in $name', ({ kinds, shared, spaces }) => {
    for (const kind of kinds) {
      const { pages, objects } = shared(kind.space, kind.other);
      expect(convertedPages(pages, objects)).toStrictEqual(spaces.map(space => paintedColor(kind[space])));
    }
  });

  it('takes its own intent beside another that keeps the space, where every place gives it that intent', () => {
    const own = ' /Intent /AbsoluteColorimetric';
    const glyph = { number: 100, body: streamBody('', `1 0 d0 ${inlineImage('/C')} ${inlineImage('/C', own)}`) };
    const pages = underBoth('/Font<</F 101 0 R>>', SHOWN);
    const colors = convertedPages(pages, [fontObject(`/Resources<<${spaceResource(INDEXED.space)}>>`), glyph]);
    const absolute = paintedColor(INDEXED.space, ABSOLUTE);
    expect(colors).toStrictEqual([absolute, absolute]);
  });
});

it('takes the tint transform that each page gives the named spot space of an inline image in a form without Resources that pages draw', () => {
  const spaces = [SEPARATION, SPOT.other];
  const form = { number: 100, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 1 1]', `${ABSOLUTE} ${inlineImage('/C')}`) };
  const colors = convertedPages(
    spaces.map(space => ({ resources: `${spaceResource(space)}/XObject<</Fm 100 0 R>>`, content: `${FULL_PAGE} /Fm Do` })),
    [form],
  );
  expect(colors).toStrictEqual(spaces.map(space => paintedColor(space, ABSOLUTE)));
});

// ISO 32000-1:2008, 8.9.5, Table 89, and 8.9.7, Tables 93 and 94: the image XObject keeps all that says how the samples are read and painted.
it.each([
  { encoding: 'without a filter', filter: '', parms: '', data: 'ab', expected: { Filter: pdfName('FlateDecode'), DecodeParms: undefined } },
  {
    encoding: 'behind a chain of filters',
    filter: '/F [/AHx /Fl]',
    parms: '/DP [null <</Predictor 1>>]',
    data: `${[...deflateZlib(latin1Bytes('ab'))].map(byte => byte.toString(16).padStart(2, '0')).join('')}>`,
    expected: {
      Filter: pdfArray([pdfName('ASCIIHexDecode'), pdfName('FlateDecode')]),
      DecodeParms: pdfArray([{ kind: 'null' }, pdfDictionary(new PdfDictionaryEntries([[pdfName('Predictor').bytes, pdfInteger(1)]]))]),
    },
  },
])('moves an inline image in a named Separation $encoding to an image XObject that reads and paints its samples alike', ({ filter, parms, data, expected }) => {
  const document = imagePage(SEPARATION, `BI /W 2 /H 1 /BPC 8 /CS /C /D [1 0] /I true /Intent /Saturation ${filter} ${parms} ID ${data} EI`);
  convertToCmyk(document, OPTIONS);
  const { inline, value, data: samples } = paintedImage(document);
  expect(inline).toBe(false);
  expect({
    Width: value('Width'),
    Height: value('Height'),
    BitsPerComponent: value('BitsPerComponent'),
    Decode: value('Decode'),
    Interpolate: value('Interpolate'),
    Intent: value('Intent'),
    Filter: value('Filter'),
    DecodeParms: value('DecodeParms'),
  }).toStrictEqual({
    Width: pdfInteger(2),
    Height: pdfInteger(1),
    BitsPerComponent: pdfInteger(8),
    Decode: pdfArray([pdfInteger(1), pdfInteger(0)]),
    Interpolate: { kind: 'boolean', value: true },
    Intent: pdfName('Saturation'),
    ...expected,
  });
  expect(samples).toStrictEqual(latin1Bytes('ab'));
});

// ISO 32000-1:2008, Table 112: a glyph looks names up in the resources of its font or page, to which conversion adds none.
it('leaves an inline image in a named Separation in the glyph that paints it under another intent', () => {
  const glyph = `1 0 d0 ${inlineImage('/C', ' /Intent /AbsoluteColorimetric')}`;
  const document = imagePage(SEPARATION, 'BT /F 1 Tf (A) Tj ET', '', [
    {
      number: 6,
      body: `<</Type/Font/Subtype/Type3/FontBBox[0 0 1 1]/FontMatrix[1 0 0 1 0 0]/CharProcs<</A 7 0 R>>/Encoding<</Differences[65/A]>>/FirstChar 65/LastChar 65/Widths[1]>>`,
    },
    { number: 7, body: streamBody('', glyph) },
  ]);
  convertToCmyk(document, OPTIONS);
  expect(document.decodeStream(pdfReference(7, 0)).data).toStrictEqual(latin1Bytes(glyph));
});

// ISO 32000-1:2008, 8.6.6.5, Table 71: Colorants describes each colorant by itself, and the image paints through the alternate space of the DeviceN.
it('converts the Colorants of an image in a DeviceN over DeviceCMYK as definitions, under however many intents the image is painted', () => {
  const space = `[/DeviceN[/Ink]/DeviceCMYK<</FunctionType 2/Domain[0 1]/C0[0 0 0 0]/C1[1 0 0 0]/N 1>><</Colorants<</Ink ${SEPARATION}>>>>]`;
  const { image, resource } = converted(imagePage(space, '/Im Do /AbsoluteColorimetric ri /Im Do'));
  expect(image).toStrictEqual(converted(imagePage(space, '/Im Do'), 'relativeColorimetric').image);
  expect(resource).toStrictEqual(image);
});
