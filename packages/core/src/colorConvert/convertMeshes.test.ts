import type { LoadedDocument } from '../document/loadDocument.ts';
import type { RenderingIntent } from '../icc/iccStructure.ts';
import type { PdfDirectObject, PdfObject } from '../object/pdfObject.ts';
import type { TestObject } from '../testing/pdfBuilder.ts';
import type { MeshConversionReport } from './convertMeshes.ts';

import { describe, expect, it } from 'vitest';

import fograBytes from '../../../../tests/fixtures/icc/fogra28l.icc?icc-bytes';
import srgbBytes from '../../../../tests/fixtures/icc/sRGB2014.icc?icc-bytes';
import { loadDocument } from '../document/loadDocument.ts';
import { pdfName, pdfReference } from '../object/pdfObject.ts';
import { buildPdf, latin1Text, streamBody } from '../testing/pdfBuilder.ts';

import { convertToCmyk } from './convertToCmyk.ts';

const OPTIONS = { sourceRgbProfile: srgbBytes, outputProfile: fograBytes, outputIntent: { outputConditionIdentifier: 'FOGRA28' } } as const;

const CAL_GRAY = '[/CalGray<</WhitePoint[0.9505 1 1.089]/Gamma 2.2>>]';
// A triangle whose vertices are each a flag, x, y and one component, a byte each.
const TRIANGLE = '\u0000\u0000\u0000\u0000\u0000\u0001\u0000\u0040\u0000\u0000\u0001\u0080';

const MESH = '/ShadingType 4/BitsPerCoordinate 8/BitsPerComponent 8/BitsPerFlag 8';

/** A page that paints mesh 5, whose vertices hold one component each, in `space` with the further `entries`. */
const meshPage = (space: string, entries: string, objects: ReadonlyArray<TestObject> = [], content = '/Sh sh', resources = ''): LoadedDocument =>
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
            body: `<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 100]/Resources<</Shading<</Sh 5 0 R>>/Pattern<</P 9 0 R>>${resources}>>/Contents 4 0 R>>`,
          },
          { number: 4, body: streamBody('', content) },
          {
            number: 5,
            body: streamBody(`${MESH}/ColorSpace ${space}${entries}`, TRIANGLE),
          },
          ...objects,
        ],
      },
    ]).bytes,
  );

describe('the approximations that a report lists for meshes', () => {
  const step = { number: 7, body: streamBody('/FunctionType 4/Domain[0 1]/Range[0 1 0 1 0 1]', '{ .5 lt { 1 0 0 } { 0 0 1 } ifelse }') };
  const ramp = '<</FunctionType 2/Domain[0 1]/C0[1 1 1]/C1[1 1 1]/N 1>>';
  const stitching = (child: string): TestObject => ({
    number: 6,
    body: `<</FunctionType 3/Domain[0 1]/Functions[${ramp}${child}]/Bounds[.5]/Encode[0 1 0 1]>>`,
  });
  const shading = pdfReference(5, 0);

  it.each<{ name: string; space: string; entries: string; objects: ReadonlyArray<TestObject>; expected: MeshConversionReport['approximations'] }>([
    {
      name: 'a stitching function with a step in its second subfunction',
      space: '/DeviceRGB',
      entries: '/Decode[0 1 0 1 0 1]/Function 6 0 R',
      objects: [stitching('7 0 R'), step],
      expected: [{ shading, kind: 'function-sampling' }],
    },
    {
      name: 'a stitching function of one colour',
      space: '/DeviceRGB',
      entries: '/Decode[0 1 0 1 0 1]/Function 6 0 R',
      objects: [stitching(ramp)],
      expected: [],
    },
    {
      name: 'vertices in calibrated gray, between which no error is measured',
      space: CAL_GRAY,
      entries: '/Decode[0 1 0 1 0 1]',
      objects: [],
      expected: [{ shading, kind: 'mesh-interpolation' }],
    },
  ])('are $expected.length for $name', ({ space, entries, objects, expected }) => {
    expect(convertToCmyk(meshPage(space, entries, objects), OPTIONS).meshes).toStrictEqual({ meshes: 1, approximations: expected });
  });
});

/** The data of converted mesh 5, and that of the function and tint transform it names. */
const converted = (document: LoadedDocument, intent: 'document' | RenderingIntent): ReadonlyArray<PdfObject | undefined> => {
  convertToCmyk(document, { ...OPTIONS, intent });
  const mesh = document.get(pdfReference(5, 0));
  const space = mesh.kind === 'stream' ? mesh.dictionary.get(pdfName('ColorSpace').bytes) : undefined;
  const named = [mesh.kind === 'stream' ? mesh.dictionary.get(pdfName('Function').bytes) : undefined, space?.kind === 'array' ? space.items[3] : undefined];
  return [mesh, ...named.map(value => (value?.kind === 'reference' ? document.get(value) : value))];
};

// ISO 32000-1:2008, 8.6.5.8: the rendering intent is that in force where the shading is painted, and 11.6.7 gives a shading pattern that of its ExtGState.
describe('the intent that a mesh is converted with', () => {
  const pattern = { number: 9, body: '<</PatternType 2/Shading 5 0 R/ExtGState<</RI/AbsoluteColorimetric>>>>' };
  const spaces = [
    { colors: 'its vertices', space: CAL_GRAY, entries: '/Decode[0 1 0 1 0 1]' },
    { colors: 'its function', space: '/DeviceRGB', entries: '/Decode[0 1 0 1 0 1]/Function<</FunctionType 2/Domain[0 1]/C0[1 .9 .8]/C1[.2 .4 .6]/N 1>>' },
    {
      colors: 'its tint transform',
      space: '[/Separation/Ink/DeviceRGB<</FunctionType 2/Domain[0 1]/C0[1 .9 .8]/C1[.2 .4 .6]/N 1>>]',
      entries: '/Decode[0 1 0 1 0 1]',
    },
  ];

  it.each(
    spaces.flatMap(space => [
      { ...space, painted: 'sh after ri', content: '/AbsoluteColorimetric ri /Sh sh' },
      { ...space, painted: 'a shading pattern with an RI', content: '/Pattern cs /P scn 0 0 1 1 re f' },
    ]),
  )('is that of $painted for $colors', ({ space, entries, content }) => {
    const build = (): LoadedDocument => meshPage(space, entries, [pattern], content);
    const absolute = converted(build(), 'absoluteColorimetric');
    expect(converted(build(), 'document')).toStrictEqual(absolute);
    expect(converted(build(), 'relativeColorimetric')).not.toStrictEqual(absolute);
  });

  it('keeps a function apart for two meshes that are painted with different intents', () => {
    const ramp = '/Function<</FunctionType 2/Domain[0 1]/C0[1 .9 .8]/C1[.2 .4 .6]/N 1>>';
    const other = { number: 10, body: streamBody(`${MESH}/ColorSpace/DeviceRGB/Decode[0 1 0 1 0 1]${ramp}`, TRIANGLE) };
    const second = { number: 9, body: '<</PatternType 2/Shading 10 0 R/ExtGState<</RI/AbsoluteColorimetric>>>>' };
    const document = meshPage('/DeviceRGB', `/Decode[0 1 0 1 0 1]${ramp}`, [other, second], '/Sh sh /Pattern cs /P scn 0 0 1 1 re f');
    convertToCmyk(document, OPTIONS);
    const functions = [5, 10].map(number => {
      const mesh = document.get(pdfReference(number, 0));
      const reference = mesh.kind === 'stream' ? mesh.dictionary.get(pdfName('Function').bytes) : undefined;
      return reference?.kind === 'reference' ? document.get(reference) : undefined;
    });
    expect(functions.map(object => object?.kind)).toStrictEqual(['stream', 'stream']);
    expect(functions[0]).not.toStrictEqual(functions[1]);
  });
});

const indexed = (space: string): string => `[/Indexed ${space} 1<${space === '/DeviceRGB' ? 'FFFFFFFF0000' : '00FF'}>]`;

// ISO 32000-1:2008, 8.7.4.3, Table 78 and 8.7.4.5.5: a mesh can be in any space but a Pattern one, and its vertices hold tints or indices in a Separation or Indexed one.
describe('a mesh in a space other than RGB and gray', () => {
  const RED = '<</FunctionType 2/Domain[0 1]/C0[1 1 1]/C1[1 0 0]/N 1>>';
  const separation = `[/Separation/Ink/DeviceRGB ${RED}]`;

  it.each([
    { name: 'a Separation', space: separation, expected: ['Separation', 'Ink', 'DeviceCMYK'] },
    { name: 'an Indexed space over DeviceRGB', space: indexed('/DeviceRGB'), expected: ['Indexed', 'DeviceCMYK'] },
    { name: 'an Indexed space over a Separation', space: indexed(separation), expected: ['Indexed', 'Separation', 'Ink', 'DeviceCMYK'] },
  ])('keeps its data and Decode in $name, whose alternate or base is converted', ({ space, expected }) => {
    const document = meshPage(space, '/Decode[0 1 0 1 0 1]');
    const before = document.get(pdfReference(5, 0));
    expect(convertToCmyk(document, OPTIONS).meshes).toStrictEqual({ meshes: 1, approximations: [] });
    const after = document.get(pdfReference(5, 0));
    if (before.kind !== 'stream' || after.kind !== 'stream') {
      throw new Error('the mesh is not a stream');
    }
    expect(after.data).toStrictEqual(before.data);
    expect(after.dictionary.get(pdfName('Decode').bytes)).toStrictEqual(before.dictionary.get(pdfName('Decode').bytes));
    const names = (value: PdfDirectObject | undefined): ReadonlyArray<string> => {
      if (value?.kind === 'array') {
        return value.items.flatMap(item => names(item));
      }
      return value?.kind === 'name' ? [latin1Text(value.bytes)] : [];
    };
    expect(names(after.dictionary.get(pdfName('ColorSpace').bytes))).toStrictEqual(expected);
  });

  it('shares the converted space object with the resource that names it', () => {
    const document = meshPage('10 0 R', '/Decode[0 1 0 1 0 1]', [{ number: 10, body: separation }], '/Sh sh /C cs 1 scn', '/ColorSpace<</C 10 0 R>>');
    convertToCmyk(document, OPTIONS);
    const mesh = document.get(pdfReference(5, 0));
    const space = mesh.kind === 'stream' ? mesh.dictionary.get(pdfName('ColorSpace').bytes) : undefined;
    const spaces = document.page(0).resources().get(pdfName('ColorSpace').bytes);
    expect(space?.kind).toBe('reference');
    expect(spaces?.kind === 'dictionary' ? spaces.entries.get(pdfName('C').bytes) : undefined).toStrictEqual(space);
  });
});
