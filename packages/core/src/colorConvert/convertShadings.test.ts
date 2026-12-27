import type { LoadedDocument } from '../document/loadDocument.ts';
import type { PdfDictionaryEntries, PdfDirectObject, PdfObject } from '../object/pdfObject.ts';
import type { TestObject } from '../testing/pdfBuilder.ts';

import { describe, expect, it } from 'vitest';

import fograBytes from '../../../../tests/fixtures/icc/fogra28l.icc?icc-bytes';
import srgbBytes from '../../../../tests/fixtures/icc/sRGB.icm?icc-bytes';
import { createColorTransform } from '../color/createColorTransform.ts';
import { internalsOf } from '../document/documentInternals.ts';
import { loadDocument } from '../document/loadDocument.ts';
import { VALUE_WEIGHT } from '../error/workBudget.ts';
import { decodedData } from '../filter/readStream.ts';
import { createPdfFunction } from '../function/pdfFunction.ts';
import { parseIccProfile } from '../icc/iccProfile.ts';
import { pdfName, pdfReference } from '../object/pdfObject.ts';
import { currentMeter } from '../operation/operation.ts';
import { inOperation } from '../testing/inOperation.ts';
import { buildPdf, streamBody } from '../testing/pdfBuilder.ts';

import { convertShadings } from './convertShadings.ts';
import { convertSpotSpaces } from './convertSpots.ts';

const OPTIONS = { sourceRgbProfile: parseIccProfile(srgbBytes), outputProfile: parseIccProfile(fograBytes) };

const shading = (entries: string): string => `<</ShadingType 1/ColorSpace/DeviceRGB/Function 5 0 R${entries}>>`;
// Three direct shadings of one function: two alike, and one whose Domain is another.
const SHADINGS = `<</Shading<</A${shading('')}/B${shading('/BBox[0 0 1 1]')}/C${shading('/Domain[0 0.5 0 0.5]')}>>>>`;

const pages = (count: number, resources: string, content = '/A sh /B sh /C sh', objects: ReadonlyArray<TestObject> = []): LoadedDocument => {
  const numbers = Array.from({ length: count }, (_, index) => 20 + index);
  return loadDocument(
    buildPdf([
      {
        xref: 'classic',
        objects: [
          { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
          { number: 2, body: `<</Type/Pages/Kids[${numbers.map(number => `${String(number)} 0 R`).join(' ')}]/Count ${String(count)}>>` },
          { number: 3, body: SHADINGS },
          { number: 4, body: streamBody('', content) },
          { number: 5, body: streamBody('/FunctionType 4/Domain[0 1 0 1]/Range[0 1 0 1 0 1]', '{ 2 copy mul }') },
          ...objects,
          ...numbers.map(number => ({ number, body: `<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 100]/Contents 4 0 R/Resources ${resources}>>` })),
        ],
        trailer: '/Root 1 0 R',
      },
    ]).bytes,
  );
};

const functionOf = (document: LoadedDocument, page: number, name: string): PdfDirectObject | undefined => {
  const shadings = document.page(page).resources().get(pdfName('Shading').bytes);
  const value = shadings?.kind === 'dictionary' ? shadings.entries.get(pdfName(name).bytes) : undefined;
  return value?.kind === 'dictionary' ? value.entries.get(pdfName('Function').bytes) : undefined;
};

const domainOf = (document: LoadedDocument, value: PdfDirectObject | undefined): ReadonlyArray<unknown> => {
  const written = value?.kind === 'reference' ? document.get(value) : undefined;
  const domain = written?.kind === 'stream' ? written.dictionary.get(pdfName('Domain').bytes) : undefined;
  return domain?.kind === 'array' ? domain.items.map(item => (item.kind === 'real' ? item.value : undefined)) : [];
};

const chargedPages = (count: number, resources: string): number => {
  const document = pages(count, resources);
  return inOperation(() => {
    convertShadings(document, OPTIONS);
    return currentMeter().used;
  });
};

// The CMYK that the function written for a shading in DeviceRGB with the further `entries` gives at `inputs`, with the reported approximations.
const convertedStops = (
  functionValue: string,
  objects: ReadonlyArray<TestObject>,
  { inputs, entries }: { readonly inputs: ReadonlyArray<number>; readonly entries: string },
) => {
  const document = pages(1, `<</Shading<</A<</ShadingType 2/ColorSpace/DeviceRGB/Coords[0 0 1 0]/Function ${functionValue}${entries}>>>>>>`, '/A sh', objects);
  const { approximations } = inOperation(() => convertShadings(document, OPTIONS));
  const written = functionOf(document, 0, 'A');
  const internals = internalsOf(document);
  const evaluate = createPdfFunction(written ?? pdfName('none'), value => {
    const object = value.kind === 'reference' ? document.get(value) : value;
    const data = object.kind === 'stream' && internals !== undefined ? inOperation(() => decodedData(internals, object)) : undefined;
    return object.kind === 'stream' && data !== undefined && typeof data !== 'string' ? { kind: 'stream', dictionary: object.dictionary, data } : object;
  });
  return { stops: inputs.map(input => evaluate([input])), approximations };
};

const samples = (stops: ReadonlyArray<number>): string => String.fromCodePoint(...stops.map(value => value * 255));

describe('the stops of a gradient', () => {
  const transform = createColorTransform({ kind: 'icc', profile: OPTIONS.sourceRgbProfile }, OPTIONS.outputProfile, {
    intent: 'relativeColorimetric',
    blackPointCompensation: true,
  });
  const colors = [
    [1, 1, 1],
    [1, 0, 0],
    [1, 1, 1],
    [0, 0, 1],
    [1, 1, 1],
  ];
  const sampledStops = (channels: ReadonlyArray<number>, encode = ''): string =>
    streamBody(
      `/FunctionType 0${encode}/Domain[0 1]/Range[${'0 1 '.repeat(channels.length)}]/Size[5]/BitsPerSample 8`,
      samples(colors.flatMap(color => channels.map(channel => color[channel] ?? 0))),
    );
  // At x from 0 to 1 this gives the same stops: 4x - 1 up to one half, and 4x - 3 past it, is the distance from the coloured stop.
  const distance = 'dup .5 lt { 4 mul 1 sub } { 4 mul 3 sub } ifelse abs';
  const program = `{ dup .5 lt { ${distance} 1 exch dup } { ${distance} dup 1 } ifelse }`;

  // White, red, white, blue and white: the middle is the mean of the ends, so one midpoint shows nothing of what lies between.
  it.each<{ name: string; value: string; objects: ReadonlyArray<TestObject>; inputs?: ReadonlyArray<number>; entries?: string }>([
    { name: 'a sampled function', value: '6 0 R', objects: [{ number: 6, body: sampledStops([0, 1, 2]) }] },
    // ISO 32000-1:2008, 7.10.2: an input past the Domain is clipped to it, and one that Encode takes past the last sample is clipped to that one, so the stops can take up any part of what is sampled.
    { name: 'a sampled function over part of the Domain', value: '6 0 R', objects: [{ number: 6, body: sampledStops([0, 1, 2]) }], entries: '/Domain[0 8]' },
    {
      name: 'a sampled function over part of its Encode',
      value: '6 0 R',
      objects: [{ number: 6, body: sampledStops([0, 1, 2], '/Encode[0 16]') }],
      inputs: [0, 1 / 16, 2 / 16, 3 / 16, 4 / 16],
    },
    {
      name: 'an array of sampled functions',
      value: '[6 0 R 7 0 R 8 0 R]',
      objects: [0, 1, 2].map(channel => ({ number: 6 + channel, body: sampledStops([channel]) })),
    },
    { name: 'a calculator function', value: '6 0 R', objects: [{ number: 6, body: streamBody('/FunctionType 4/Domain[0 1]/Range[0 1 0 1 0 1]', program) }] },
    {
      name: 'a sampled subfunction of a stitching function',
      value: '<</FunctionType 3/Domain[0 1]/Functions[6 0 R]/Bounds[]/Encode[0 1]>>',
      objects: [{ number: 6, body: sampledStops([0, 1, 2]) }],
    },
  ])('are kept when $name gives them', ({ value, objects, inputs = [0, 0.25, 0.5, 0.75, 1], entries = '' }) => {
    const { stops, approximations } = convertedStops(value, objects, { inputs, entries });
    const expected = colors.map(color => {
      const output = new Float64Array(4);
      transform.convert(Float64Array.from(color), output);
      return output;
    });
    const errors = stops.map((stop, index) => Math.max(...stop.map((component, channel) => Math.abs(component - (expected[index]?.[channel] ?? Number.NaN)))));
    expect([Math.max(...errors) < 0.01, approximations]).toStrictEqual([true, []]);
  });

  // ISO 32000-1:2008, 7.10.1 and 7.10.4: the Range of a stitching function clips what its subfunctions give, here red to the middle half of its ramp, which leaves the middle of each subfunction where it was.
  it('are clipped to the Range of a stitching function', () => {
    const ramp = '<</FunctionType 2/Domain[0 1]/C0[0 .4 .6]/C1[1 .4 .6]/N 1>>';
    const value = `<</FunctionType 3/Domain[0 1]/Range[.25 .75 0 1 0 1]/Functions[${ramp}${ramp}]/Bounds[.5]/Encode[0 1 1 0]>>`;
    const { stops, approximations } = convertedStops(value, [], { inputs: [0, 0.125, 0.25, 0.375, 0.5, 1], entries: '' });
    const expected = [0.25, 0.25, 0.5, 0.75, 0.75, 0.25].map(red => {
      const output = new Float64Array(4);
      transform.convert(Float64Array.of(red, 0.4, 0.6), output);
      return output;
    });
    const errors = stops.map((stop, index) => Math.max(...stop.map((component, channel) => Math.abs(component - (expected[index]?.[channel] ?? Number.NaN)))));
    expect([Math.max(...errors) < 0.002, approximations]).toStrictEqual([true, []]);
  });

  // The function rises over the middle third of the shading, whose midpoint has the colour halfway between those of its ends.
  it('are kept when an exponential function reaches them inside the Domain of the shading', () => {
    const value = '<</FunctionType 2/Domain[0 1]/C0[1 1 1]/C1[1 .95 .95]/N 1>>';
    const [low, start, end, high] = convertedStops(value, [], { inputs: [-1, 0, 1, 2], entries: '/Domain[-1 2]' }).stops;
    expect(low).not.toStrictEqual(high);
    expect([start, end]).toStrictEqual([low, high]);
  });
});

const itemsOf = (value: PdfDirectObject | undefined): ReadonlyArray<PdfDirectObject> => (value?.kind === 'array' ? value.items : []);

const shadingOf = (document: LoadedDocument): PdfDictionaryEntries | undefined => {
  const shadings = document.page(0).resources().get(pdfName('Shading').bytes);
  const value = shadings?.kind === 'dictionary' ? shadings.entries.get(pdfName('A').bytes) : undefined;
  const found = value?.kind === 'reference' ? document.get(value) : value;
  return found?.kind === 'dictionary' ? found.entries : undefined;
};

const convertedShading = (value: string, objects: ReadonlyArray<TestObject>) => {
  const document = pages(1, `<</Shading<</A ${value}>>>>`, '/A sh', objects);
  const before = shadingOf(document);
  const report = inOperation(() => convertShadings(document, OPTIONS));
  return { document, before, after: shadingOf(document), report };
};

describe('a shading in a space other than RGB and gray', () => {
  const TINT = '<</FunctionType 2/Domain[0 1]/C0[1 1 1]/C1[1 0 0]/N 1>>';
  const RAMP = '<</FunctionType 2/Domain[0 1]/C0[0]/C1[1]/N 1>>';
  const gradient = (space: string): string => `<</ShadingType 2/ColorSpace ${space}/Coords[0 0 1 0]/Background[.5]/Function ${RAMP}>>`;
  // ISO 32000-1:2008, 8.7.4.5.3: the function of such a shading gives tints, so only the alternate that the tints are painted in without the plate changes.
  it.each([
    { name: 'direct', value: gradient(`[/Separation/Ink/DeviceRGB ${TINT}]`), objects: [] },
    { name: 'indirect', value: '6 0 R', objects: [{ number: 6, body: gradient(`[/Separation/Ink/DeviceRGB ${TINT}]`) }] },
  ])('keeps the function and Background of a $name gradient in a Separation, whose alternate alone is converted', ({ value, objects }) => {
    const { document, before, after, report } = convertedShading(value, objects);
    const [family, name, alternate, tint] = itemsOf(after?.get(pdfName('ColorSpace').bytes));
    expect([family, name, alternate, tint?.kind]).toStrictEqual([pdfName('Separation'), pdfName('Ink'), pdfName('DeviceCMYK'), 'reference']);
    expect(tint?.kind === 'reference' ? document.get(tint).kind : undefined).toBe('stream');
    const keys = ['Function', 'Background', 'Coords'].map(key => pdfName(key).bytes);
    expect(keys.map(key => after?.get(key))).toStrictEqual(keys.map(key => before?.get(key)));
    expect(report).toStrictEqual({ shadings: 1, approximations: [] });
  });

  it('is left as it is when its alternate is DeviceCMYK', () => {
    const { before, after, report } = convertedShading(gradient('[/Separation/Ink/DeviceCMYK<</FunctionType 2/Domain[0 1]/C0[0 0 0 0]/C1[0 1 0 0]/N 1>>]'), []);
    expect([after, report]).toStrictEqual([before, { shadings: 0, approximations: [] }]);
  });
});

/** A gradient in `space`, of one component. */
const spaced = (space: string): string => `<</ShadingType 2/ColorSpace ${space}/Coords[0 0 1 0]/Function<</FunctionType 2/Domain[0 1]/C0[0]/C1[1]/N 1>>>>`;

/** The streams that `value` holds or refers to, at any depth. */
const streamsIn = (document: LoadedDocument, value: PdfDirectObject | undefined): ReadonlyArray<PdfObject> => {
  const found = value?.kind === 'reference' ? document.get(value) : value;
  if (found?.kind === 'array') {
    return found.items.flatMap(item => streamsIn(document, item));
  }
  if (found?.kind === 'dictionary') {
    return [...found.entries.entries()].flatMap(([, item]) => streamsIn(document, item));
  }
  return found?.kind === 'stream' ? [found] : [];
};

describe('the approximations that a report lists for the tint transform of a shading', () => {
  // The transform is linear in each colorant, so what its table misses is the curve of the output profile between two of the 17 samples along each.
  const tint = { number: 6, body: streamBody('/FunctionType 4/Domain[0 1 0 1]/Range[0 1 0 1 0 1]', '{ .5 mul exch .5 mul exch 2 copy add }') };
  const space = '[/DeviceN[/Ink/Other]/DeviceRGB 6 0 R]';

  it('are those of a colour space resource, though the function of a shading may miss more', () => {
    const resource = inOperation(() => convertSpotSpaces(pages(1, `<</ColorSpace<</A ${space}>>>>`, '', [tint]), OPTIONS)).approximations;
    const gradient = `<</ShadingType 2/ColorSpace ${space}/Coords[0 0 1 0]/Function<</FunctionType 2/Domain[0 1]/C0[0 0]/C1[1 1]/N 1>>>>`;
    const { approximations } = inOperation(() => convertShadings(pages(1, `<</Shading<</A ${gradient}>>>>`, '/A sh', [tint]), OPTIONS));
    expect(approximations).toStrictEqual(resource);
    expect(approximations.map(({ maxDeltaE2000 }) => maxDeltaE2000 > 0.1 && maxDeltaE2000 < 0.5)).toStrictEqual([true]);
  });
});

// ISO 32000-1:2008, 8.6.5.8: the rendering intent applies to the colours of the alternate space as to any other.
describe('the intent that the tint transform of a shading is converted with', () => {
  const children = '<</FunctionType 3/Domain[0 1]/Functions[7 0 R 7 0 R]/Bounds[.5]/Encode[0 1 1 0]>>';
  const child = { number: 7, body: '<</FunctionType 2/Domain[0 1]/C0[1 .9 .8]/C1[.2 .4 .6]/N 1>>' };

  it.each([
    { name: 'a direct Separation', space: '[/Separation/Ink/DeviceRGB 7 0 R]' },
    { name: 'an indirect Separation', space: '6 0 R' },
    { name: 'a Separation in a stitching function', space: `[/Separation/Ink/DeviceRGB ${children}]` },
    { name: 'an Indexed space over a Separation', space: '[/Indexed[/Separation/Ink/DeviceRGB 7 0 R]1<00FF>]' },
  ])('is the one each shading in $name is painted with', ({ space }) => {
    const resources = `<</Shading<</A ${spaced(space)}/B ${spaced(space)}>>>>`;
    const objects = [child, { number: 6, body: '[/Separation/Ink/DeviceRGB 7 0 R]' }];
    const convertedWith = (content: string, intent: 'document' | 'relativeColorimetric' | 'absoluteColorimetric') => {
      const document = pages(1, resources, content, objects);
      inOperation(() => convertShadings(document, { ...OPTIONS, intent }));
      const shadings = document.page(0).resources().get(pdfName('Shading').bytes);
      return ['A', 'B'].map(name => streamsIn(document, shadings?.kind === 'dictionary' ? shadings.entries.get(pdfName(name).bytes) : undefined));
    };
    const [relative] = convertedWith('/A sh /B sh', 'relativeColorimetric');
    const [absolute] = convertedWith('/A sh /B sh', 'absoluteColorimetric');
    expect(absolute).not.toStrictEqual(relative);
    expect(convertedWith('/A sh /AbsoluteColorimetric ri /B sh', 'document')).toStrictEqual([relative, absolute]);
  });
});

/** The entry `path` leads to from `value`, through dictionaries, streams and the references to them. */
const heldAt = (document: LoadedDocument, value: PdfDirectObject | undefined, path: ReadonlyArray<string>): PdfDirectObject | undefined => {
  let held = value;
  for (const key of path) {
    const found = held?.kind === 'reference' ? document.get(held) : held;
    const entries = found?.kind === 'stream' ? found.dictionary : found?.kind === 'dictionary' ? found.entries : undefined;
    held = entries?.get(pdfName(key).bytes);
  }
  return held;
};

// ISO 32000-1:2008, Table 76: a shading pattern is a dictionary, so a Pattern category can hold it directly.
describe('a shading written directly in a shading pattern that a resource dictionary holds directly', () => {
  const TINT = '<</FunctionType 2/Domain[0 1]/C0[1 1 1]/C1[.2 .4 .6]/N 1>>';
  const RGB = `<</ShadingType 2/ColorSpace/DeviceRGB/Coords[0 0 1 0]/Function ${TINT}>>`;
  const patterns = (state = ''): string => `<</P<</PatternType 2/Matrix[2 0 0 2 0 0]/Shading ${RGB}${state}>>/Q 8 0 R>>`;
  const FILL = '/Pattern cs /P scn 0 0 1 1 re f';
  const form = (resources: string): TestObject => ({ number: 6, body: streamBody(`/Type/XObject/Subtype/Form/BBox[0 0 1 1]/Resources ${resources}`, FILL) });
  const indirect = { number: 8, body: `<</PatternType 2/Shading ${RGB}>>` };
  const PAGE = ['Pattern', 'P'];
  const FORM = ['XObject', 'Fm', 'Resources', 'Pattern', 'P'];

  it.each<{ name: string; resources: string; content?: string; objects?: ReadonlyArray<TestObject>; path: ReadonlyArray<string>; shadings: number }>([
    { name: 'a page', resources: `<</Pattern ${patterns()}>>`, path: PAGE, shadings: 2 },
    { name: 'an indirect category of a page', resources: '<</Pattern 7 0 R>>', objects: [{ number: 7, body: patterns() }], path: PAGE, shadings: 2 },
    { name: 'a page beside a direct shading', resources: `<</Shading<</A ${RGB}>>/Pattern ${patterns()}>>`, path: PAGE, shadings: 3 },
    { name: 'a form', resources: '<</XObject<</Fm 6 0 R>>>>', content: '/Fm Do', objects: [form(`<</Pattern ${patterns()}>>`)], path: FORM, shadings: 2 },
  ])('is converted in $name, and the rest of the pattern kept', ({ resources, content = FILL, objects = [], path, shadings }) => {
    const document = pages(1, resources, content, [indirect, ...objects]);
    const report = inOperation(() => convertShadings(document, OPTIONS));
    const pattern = heldAt(document, { kind: 'dictionary', entries: document.page(0).resources() }, path);
    expect(pattern?.kind).toBe('dictionary');
    expect(heldAt(document, pattern, ['Shading', 'ColorSpace'])).toStrictEqual(pdfName('DeviceCMYK'));
    expect(streamsIn(document, heldAt(document, pattern, ['Shading', 'Function']))).toStrictEqual(
      streamsIn(document, heldAt(document, pdfReference(8, 0), ['Shading', 'Function'])),
    );
    expect(itemsOf(heldAt(document, pattern, ['Matrix']))).toHaveLength(6);
    expect(report).toStrictEqual({ shadings, approximations: [] });
  });

  // ISO 32000-1:2008, 11.6.7: the pattern starts with the intent of the content that defines it, or takes the RI of its ExtGState.
  it.each([
    { name: 'its ExtGState', resources: `<</Pattern ${patterns('/ExtGState<</RI/AbsoluteColorimetric>>')}>>`, content: FILL, objects: [], path: PAGE },
    {
      name: 'the form that defines it',
      resources: '<</XObject<</Fm 6 0 R>>>>',
      content: '/AbsoluteColorimetric ri /Fm Do',
      objects: [form(`<</Pattern ${patterns()}>>`)],
      path: FORM,
    },
  ])('is converted with the intent of $name', ({ resources, content, objects, path }) => {
    const convertedWith = (intent: 'document' | 'relativeColorimetric' | 'absoluteColorimetric') => {
      const document = pages(1, resources, content, [indirect, ...objects]);
      inOperation(() => convertShadings(document, { ...OPTIONS, intent }));
      return streamsIn(document, heldAt(document, { kind: 'dictionary', entries: document.page(0).resources() }, [...path, 'Shading']));
    };
    const absolute = convertedWith('absoluteColorimetric');
    expect(convertedWith('document')).toStrictEqual(absolute);
    expect(convertedWith('relativeColorimetric')).not.toStrictEqual(absolute);
  });

  it('keeps its function and has the alternate of its Separation converted', () => {
    const resources = `<</Pattern<</P<</PatternType 2/Shading ${spaced(`[/Separation/Ink/DeviceRGB ${TINT}]`)}>>>>>>`;
    const document = pages(1, resources, FILL);
    const functionValue = heldAt(document, { kind: 'dictionary', entries: document.page(0).resources() }, [...PAGE, 'Shading', 'Function']);
    inOperation(() => convertShadings(document, OPTIONS));
    const shading = heldAt(document, { kind: 'dictionary', entries: document.page(0).resources() }, [...PAGE, 'Shading']);
    expect(itemsOf(heldAt(document, shading, ['ColorSpace'])).slice(0, 3)).toStrictEqual([pdfName('Separation'), pdfName('Ink'), pdfName('DeviceCMYK')]);
    expect(heldAt(document, shading, ['Function'])).toStrictEqual(functionValue);
  });
});

describe('the function of a shading that several pages and names reach', () => {
  // The passes before this one can give each page a copy of the Resources its file shares. The report counts the shadings of each resource dictionary once.
  it.each([
    { holder: 'one Resources object', resources: '3 0 R', shadings: 3 },
    { holder: 'Resources of each page alike', resources: SHADINGS, shadings: 6 },
  ])('is sampled and written once for each Domain, with $holder', ({ resources, shadings }) => {
    const document = pages(2, resources);
    expect(inOperation(() => convertShadings(document, OPTIONS)).shadings).toBe(shadings);
    const [first, second] = [0, 1].map(page => ['A', 'B', 'C'].map(name => functionOf(document, page, name)));
    expect(second).toStrictEqual(first);
    expect(first?.[1]).toStrictEqual(first?.[0]);
    expect([domainOf(document, first?.[0]), domainOf(document, first?.[2])]).toStrictEqual([
      [0, 1, 0, 1],
      [0, 0.5, 0, 0.5],
    ]);
    // A function of two inputs is sampled on a grid of 65 by 65 points.
    expect(chargedPages(2, resources) - chargedPages(1, resources)).toBeLessThan(65 * 65 * VALUE_WEIGHT);
  });

  it('is sampled for each rendering intent the shading is painted with', () => {
    const document = pages(1, SHADINGS, '/A sh /AbsoluteColorimetric ri /B sh');
    inOperation(() => convertShadings(document, OPTIONS));
    const [relative, absolute] = ['A', 'B'].map(name => functionOf(document, 0, name));
    expect([relative?.kind, absolute?.kind]).toStrictEqual(['reference', 'reference']);
    expect(absolute).not.toStrictEqual(relative);
    // The source function is deleted once nothing refers to it.
    expect(document.get(pdfReference(5, 0)).kind).toBe('null');
  });
});

// The step lies between two of the 65 samples along x, so the colours of the cells it crosses are blends of red and blue.
it('reports a function-based shading whose function has a step between its samples', () => {
  const step = { number: 6, body: streamBody('/FunctionType 4/Domain[0 1 0 1]/Range[0 1 0 1 0 1]', '{ pop .5003 lt { 1 0 0 } { 0 0 1 } ifelse }') };
  const resources = '<</Shading<</A<</ShadingType 1/ColorSpace/DeviceRGB/Function 6 0 R>>>>>>';
  const { approximations } = inOperation(() => convertShadings(pages(1, resources, '/A sh', [step]), OPTIONS));
  expect(approximations.map(({ maxDeltaE2000 }) => maxDeltaE2000 > 10)).toStrictEqual([true]);
});
