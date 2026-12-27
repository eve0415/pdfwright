import type { LoadedDocument } from '../document/loadDocument.ts';
import type { PdfDirectObject, PdfObject } from '../object/pdfObject.ts';
import type { TestObject } from '../testing/pdfBuilder.ts';

import { describe, expect, it } from 'vitest';

import fograBytes from '../../../../tests/fixtures/icc/fogra28l.icc?icc-bytes';
import srgbBytes from '../../../../tests/fixtures/icc/sRGB2014.icc?icc-bytes';
import { loadDocument } from '../document/loadDocument.ts';
import { dictionaryOf } from '../object/objectValues.ts';
import { pdfName } from '../object/pdfObject.ts';
import { buildPdf, latin1Text, streamBody } from '../testing/pdfBuilder.ts';

import { convertToCmyk } from './convertToCmyk.ts';

const OPTIONS = { sourceRgbProfile: srgbBytes, outputProfile: fograBytes, outputIntent: { outputConditionIdentifier: 'FOGRA28' } } as const;
const calRgb = (gamma: string): string =>
  `[/CalRGB<</WhitePoint[0.9505 1 1.089]/Gamma[${gamma}]/Matrix[0.4124 0.2126 0.0193 0.3576 0.7152 0.1192 0.1805 0.0722 0.9505]>>]`;
const DEFAULTS = ['', `/DefaultRGB ${calRgb('1 1 1')}`, `/DefaultRGB ${calRgb('2.2 1.8 2.6')}`];

const RAMP = '<</FunctionType 2/Domain[0 1]/C0[.3 .5 .8]/C1[.9 .2 .4]/N 1>>';
const INK_DEVICE_N = `[/DeviceN[/Ink]/DeviceCMYK<</FunctionType 2/Domain[0 1]/C0[0 0 0 0]/C1[1 0 0 0]/N 1>><</Colorants<</Ink[/Separation/Ink/DeviceRGB ${RAMP}]>>>>]`;
const axial = (space: string, ramp = RAMP): string => `<</ShadingType 2/ColorSpace ${space}/Coords[0 0 9 0]/Function ${ramp}>>`;
// Three vertices of an 8-bit flag, x, y and red, green and blue.
const mesh = streamBody(
  '/ShadingType 4/ColorSpace/DeviceRGB/BitsPerCoordinate 8/BitsPerComponent 8/BitsPerFlag 8/Decode[0 9 0 9 0 1 0 1 0 1]',
  String.fromCodePoint(0, 0, 0, 90, 90, 200, 0, 255, 0, 90, 90, 200, 0, 0, 255, 200, 90, 90),
);

/** A document of a page for each of `resources` that runs `content`. */
const pages = (resources: ReadonlyArray<string>, content: string, objects: ReadonlyArray<TestObject>): LoadedDocument =>
  loadDocument(
    buildPdf([
      {
        xref: 'classic',
        trailer: '/Root 1 0 R',
        objects: [
          { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
          { number: 2, body: `<</Type/Pages/Kids[${resources.map((_, index) => `${String(20 + index)} 0 R`).join(' ')}]/Count ${String(resources.length)}>>` },
          { number: 4, body: streamBody('', content) },
          ...resources.map((entries, index) => ({
            number: 20 + index,
            body: `<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 100]/Contents 4 0 R/Resources<<${entries}>>>>`,
          })),
          ...objects,
        ],
      },
    ]).bytes,
  );

type Expanded = PdfObject | undefined | ReadonlyArray<Expanded> | { readonly dictionary: Expanded; readonly data: Uint8Array };

/** `value` with every reference replaced by what it names and the data of streams decoded. */
const expanded = (document: LoadedDocument, value: PdfDirectObject | undefined): Expanded => {
  const found = value?.kind === 'reference' ? document.get(value) : value;
  if (found?.kind === 'array') {
    return found.items.map(item => expanded(document, item));
  }
  const entries = dictionaryOf(found);
  if (found === undefined || entries === undefined) {
    return found;
  }
  // The length of the encoded data is that of the stream it was read from.
  const dictionary = [...entries.entries()].flatMap(([key, item]) =>
    latin1Text(key) === 'Length' ? [] : [pdfName(latin1Text(key)), expanded(document, item)],
  );
  return found.kind === 'stream' && value?.kind === 'reference' ? { dictionary, data: document.decodeStream(value).data } : dictionary;
};

const category = (document: LoadedDocument, page: number, name: string): PdfDirectObject | undefined =>
  document.page(page).resources().get(pdfName(name).bytes);

/** What three pages name after conversion that share one gradient in `space`, the last two under one DefaultRGB and the first under none, and how many shadings are converted. */
const onThreePages = (space: string): { readonly shadings: number; readonly named: ReadonlyArray<PdfDirectObject | undefined> } => {
  const document = pages(
    [0, 1, 1].map(index => `/ColorSpace<<${DEFAULTS[index] ?? ''}>>/Shading<</Sh 5 0 R>>`),
    '/Sh sh',
    [{ number: 5, body: axial(space) }],
  );
  const { shadings } = convertToCmyk(document, OPTIONS).shadings;
  const named = [0, 1, 2].map(page => dictionaryOf(category(document, page, 'Shading'))?.get(pdfName('Sh').bytes));
  return { shadings, named };
};

/** A form that paints the shading in object 5 under `defaults`. */
const shadingForm = (defaults: string): TestObject => ({
  number: 6,
  body: streamBody(`/Type/XObject/Subtype/Form/BBox[0 0 9 9]/Resources<</ColorSpace<<${defaults}>>/Shading<</Sh 5 0 R>>>>`, '/Sh sh'),
});

// ISO 32000-1:2008, 8.6.5.6: DeviceRGB in a shading is the DefaultRGB of the resource dictionary that names it.
describe('a shading that pages with different DefaultRGB spaces share', () => {
  it.each<{ name: string; resources: string; content: string; held: string; objects: ReadonlyArray<TestObject> }>([
    { name: 'an axial shading', resources: '/Shading<</Sh 5 0 R>>', content: '/Sh sh', held: 'Shading', objects: [{ number: 5, body: axial('/DeviceRGB') }] },
    {
      name: 'a shading in a Separation over DeviceRGB',
      resources: '/Shading<</Sh 5 0 R>>',
      content: '/Sh sh',
      held: 'Shading',
      objects: [{ number: 5, body: axial(`[/Separation/Ink/DeviceRGB ${RAMP}]`, '<</FunctionType 2/Domain[0 1]/N 1>>') }],
    },
    // ISO 32000-1:2008, 8.6.6.5, Table 71: the Colorants of a DeviceN space describe each ink by a Separation space of its own.
    ...[INK_DEVICE_N, `[/Indexed ${INK_DEVICE_N} 1<00FF>]`].map(space => ({
      name: `a shading in ${space.startsWith('[/Indexed') ? 'an Indexed space over ' : ''}a DeviceN over DeviceCMYK whose Colorants are over DeviceRGB`,
      resources: '/Shading<</Sh 5 0 R>>',
      content: '/Sh sh',
      held: 'Shading',
      objects: [{ number: 5, body: axial(space, '<</FunctionType 2/Domain[0 1]/N 1>>') }],
    })),
    { name: 'a mesh', resources: '/Shading<</Sh 5 0 R>>', content: '/Sh sh', held: 'Shading', objects: [{ number: 5, body: mesh }] },
    {
      name: 'a shading in a Shading category that they share too',
      resources: '/Shading 6 0 R',
      content: '/Sh sh',
      held: 'Shading',
      objects: [
        { number: 5, body: axial('/DeviceRGB') },
        { number: 6, body: '<</Sh 5 0 R>>' },
      ],
    },
    {
      name: 'a mesh of a shading pattern',
      resources: '/Pattern<</P 6 0 R>>',
      content: '/Pattern cs /P scn 0 0 9 9 re f',
      held: 'Pattern',
      objects: [
        { number: 5, body: mesh },
        { number: 6, body: '<</PatternType 2/Shading 5 0 R/Matrix[2 0 0 2 0 0]>>' },
      ],
    },
    {
      name: 'a shading that a pattern holds',
      resources: '/Pattern<</P 6 0 R>>',
      content: '/Pattern cs /P scn 0 0 9 9 re f',
      held: 'Pattern',
      objects: [{ number: 6, body: `<</PatternType 2/Shading ${axial('/DeviceRGB')}>>` }],
    },
    {
      name: 'a shading of a pattern in their resources',
      resources: '/Pattern<</P<</PatternType 2/Shading 5 0 R>>>>',
      content: '/Pattern cs /P scn 0 0 9 9 re f',
      held: 'Pattern',
      objects: [{ number: 5, body: axial('/DeviceRGB') }],
    },
  ])('is converted on each as where no other page has it, for $name', ({ resources, content, held, objects }) => {
    const alone = DEFAULTS.map(defaults => {
      const document = pages([`/ColorSpace<<${defaults}>>${resources}`], content, objects);
      convertToCmyk(document, OPTIONS);
      return expanded(document, category(document, 0, held));
    });
    expect(new Set(alone.map(value => JSON.stringify(value))).size).toBe(DEFAULTS.length);
    for (const order of [
      [0, 1, 2, 1],
      [2, 0, 1, 0],
    ]) {
      const document = pages(
        order.map(index => `/ColorSpace<<${DEFAULTS[index] ?? ''}>>${resources}`),
        content,
        objects,
      );
      convertToCmyk(document, OPTIONS);
      expect(order.map((_, page) => expanded(document, category(document, page, held)))).toStrictEqual(order.map(index => alone[index]));
    }
  });

  it('is an object for each space, and one alone where its own space is not DeviceRGB', () => {
    const {
      shadings,
      named: [first, second, third],
    } = onThreePages('/DeviceRGB');
    expect(shadings).toBe(2);
    expect(first).not.toStrictEqual(second);
    expect(third).toStrictEqual(second);
    const calibrated = onThreePages(calRgb('1.4 1.4 1.4'));
    expect(calibrated.shadings).toBe(1);
    expect(new Set(calibrated.named.map(value => JSON.stringify(value))).size).toBe(1);
  });

  it('is converted in the space of a form that names it with a DefaultRGB of its own', () => {
    const shading = { number: 5, body: axial('/DeviceRGB') };
    const document = pages(['/Shading<</Sh 5 0 R>>/XObject<</Fm 6 0 R>>'], '/Sh sh /Fm Do', [shading, shadingForm(DEFAULTS[2] ?? '')]);
    convertToCmyk(document, OPTIONS);
    const drawn = dictionaryOf(category(document, 0, 'XObject'))?.get(pdfName('Fm').bytes);
    const own = drawn?.kind === 'reference' ? dictionaryOf(document.get(drawn))?.get(pdfName('Resources').bytes) : undefined;
    const [onPage, inForm] = [0, 2].map(index => {
      const alone = pages([`/ColorSpace<<${DEFAULTS[index] ?? ''}>>/Shading<</Sh 5 0 R>>`], '/Sh sh', [shading]);
      convertToCmyk(alone, OPTIONS);
      return expanded(alone, category(alone, 0, 'Shading'));
    });
    expect([expanded(document, category(document, 0, 'Shading')), expanded(document, dictionaryOf(own)?.get(pdfName('Shading').bytes))]).toStrictEqual([
      onPage,
      inForm,
    ]);
  });
});
