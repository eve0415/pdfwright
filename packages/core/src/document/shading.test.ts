import type { DocumentHost } from './documentHost.ts';
import type { LoadedDocument } from './loadDocument.ts';
import type { PdfShading, ShadingOptions, ShadingStop } from './shading.ts';

import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { srgbProfileBytes } from '../color/srgbSource.ts';
import { ValidationError } from '../error/validationError.ts';
import { pdfFunctionReader } from '../function/pdfFunction.ts';
import { mm, pt } from '../length/length.ts';
import { pdfName } from '../object/pdfObject.ts';
import { renderPage } from '../render/renderPage.ts';

import { cmyk, gray, rgb } from './color.ts';
import { loadDocument } from './loadDocument.ts';
import { createDocument } from './pdfDocument.ts';
import { rect } from './rect.ts';
import { entry, objectText, pageContent, pageResource, reload, resolved } from './testing/inspectSaved.ts';

const mediaBox = rect(pt(0), pt(0), pt(40), pt(20));

const red = rgb(1, 0, 0);
const green = rgb(0, 1, 0);
const blue = rgb(0, 0, 1);

// A saved page that paints the gradient `make` creates and nothing else.
const painted = (make: (document: DocumentHost) => PdfShading): LoadedDocument => {
  const document = createDocument();
  const shading = make(document);
  document.addPage({ mediaBox, group: { colorSpace: 'DeviceRGB' } }).draw(content => {
    content.shading(shading);
  });
  return reload(document.save());
};

const axial = (stops: ReadonlyArray<ShadingStop>, extend?: readonly [boolean, boolean]): ShadingOptions => ({
  kind: 'axial',
  start: [10, 0],
  end: [30, 0],
  stops,
  ...(extend === undefined ? null : { extend }),
});

const range = (from: number, to: number): string => `<</FunctionType 2/Domain[0 1]/C0[${String(from)}]/C1[${String(to)}]/N 1>>`;

const shadingOf = (document: LoadedDocument): string => objectText(resolved(document, pageResource(document, 0, 'Shading', 'Sh1')));

// The red, green, blue and alpha of the page `x` points from its left edge and halfway up.
const pixel = (document: LoadedDocument, x: number): ReadonlyArray<number> => {
  const { rgba, width, height } = renderPage(document, 0);
  const at = (Math.floor(height / 2) * width + Math.floor((x / 40) * width)) * 4;
  return [...rgba.subarray(at, at + 4)];
};

describe('shading', () => {
  it('writes an axial gradient between two stops as one interpolation, painted with sh', () => {
    const document = painted(host =>
      host.shading({
        kind: 'axial',
        start: [mm(1), 0],
        end: [30, 0],
        stops: [
          { offset: 0, color: red },
          { offset: 1, color: blue },
        ],
      }),
    );
    expect(pageContent(document, 0)).toBe('q\n/Sh1 sh\nQ\n');
    expect(shadingOf(document)).toBe(
      '<</ShadingType 2/ColorSpace/DeviceRGB/Coords[2.83465 0 30 0]/Function<</FunctionType 2/Domain[0 1]/C0[1 0 0]/C1[0 0 1]/N 1>>/Extend[false false]>>',
    );
  });

  it('writes a radial gradient whose stops leave both ends out and share an offset as ranges that rise', () => {
    const document = painted(host =>
      host.shading({
        kind: 'radial',
        start: [20, 10, 0],
        end: [20, 10, 8],
        stops: [
          { offset: 0.25, color: gray(0.1) },
          { offset: 0.5, color: gray(0.9) },
          { offset: 0.5, color: gray(0.3) },
          { offset: 0.75, color: gray(0.6) },
        ],
        extend: [false, true],
      }),
    );
    expect(shadingOf(document)).toBe(
      `<</ShadingType 3/ColorSpace/DeviceGray/Coords[20 10 0 20 10 8]/Function<</FunctionType 3/Domain[0 100000]/Functions[${[
        range(0.1, 0.1),
        range(0.1, 0.9),
        range(0.3, 0.6),
        range(0.6, 0.6),
      ].join(' ')}]/Bounds[25000 50000 75000]/Encode[0 1 0 1 0 1 0 1]>>/Extend[false true]/Domain[0 100000]>>`,
    );
  });

  it('renders the colours along the axis, the hard edge, and past an end only where it extends', () => {
    const document = painted(host =>
      host.shading(
        axial(
          [
            { offset: 0, color: red },
            { offset: 0.5, color: red },
            { offset: 0.5, color: green },
            { offset: 1, color: blue },
          ],
          [false, true],
        ),
      ),
    );
    const [before, first, second, after] = [5, 15, 21, 35].map(x => pixel(document, x));
    expect([before, first, after]).toStrictEqual([
      [255, 255, 255, 255],
      [255, 0, 0, 255],
      [0, 0, 255, 255],
    ]);
    // A tenth of the way from green to blue.
    expect([second?.[0], (second?.[1] ?? 0) > 200, (second?.[2] ?? 255) < 60]).toStrictEqual([0, true, true]);
  });

  // ln 0.5 / ln 0.75 is 2.40942, the exponent of a midpoint at 0.75 and, of the colours run backwards, at 0.25.
  it('writes a midpoint past the middle as an exponent, and one before it as that of the colours run backwards', () => {
    const [half, late, early] = [0.5, 0.75, 0.25].map(midpoint =>
      shadingOf(
        painted(host =>
          host.shading(
            axial([
              { offset: 0, color: gray(0), midpoint },
              { offset: 1, color: gray(1) },
            ]),
          ),
        ),
      ),
    );
    expect(half).toContain(`/Function${range(0, 1)}`);
    expect(late).toContain('/Function<</FunctionType 2/Domain[0 1]/C0[0]/C1[1]/N 2.40942>>');
    expect(early).toContain(
      '/Function<</FunctionType 3/Domain[0 100000]/Functions[<</FunctionType 2/Domain[0 1]/C0[1]/C1[0]/N 2.40942>>]/Bounds[]/Encode[1 0]>>',
    );
  });

  // The renderer samples a function at 256 places, too few for the steep curves of a midpoint nearer an end.
  it.each([0.05, 0.25, 0.4, 0.6, 0.75, 0.95])('renders half of each colour at a midpoint of %d', midpoint => {
    const document = painted(host =>
      host.shading({
        ...axial(
          [
            { offset: 0.25, color: gray(0), midpoint },
            { offset: 0.75, color: gray(1) },
          ],
          [true, true],
        ),
        kind: 'axial',
        // The two stops are 1000 points apart, so that one pixel changes little, with the midpoint at the centre of a pixel, 20.5.
        start: [20.5 - 2000 * (0.25 + midpoint / 2), 0],
        end: [20.5 - 2000 * (0.25 + midpoint / 2) + 2000, 0],
      }),
    );
    expect(Math.abs((pixel(document, 20)[0] ?? 0) - 127.5)).toBeLessThan(10);
  });

  it('leaves the colour before the first stop alone whatever its midpoint', () => {
    const shading = shadingOf(
      painted(host =>
        host.shading(
          axial([
            { offset: 0.5, color: gray(0.2), midpoint: 0.25 },
            { offset: 1, color: gray(0.8) },
          ]),
        ),
      ),
    );
    expect(shading).toContain(`/Functions[${range(0.2, 0.2)} <</FunctionType 2/Domain[0 1]/C0[0.8]/C1[0.2]/N 2.40942>>]/Bounds[50000]/Encode[0 1 1 0]`);
  });

  it('names a separation at its tints and an ICCBased space by the stream the document holds', () => {
    const document = createDocument();
    const spot = document.separation({ name: 'Gold', alternate: cmyk(0, 0.2, 0.6, 0.1) });
    const space = document.iccBased({ profile: srgbProfileBytes() });
    const shadings = [
      document.shading(
        axial([
          { offset: 0, color: spot, tint: 0.2 },
          { offset: 1, color: spot, tint: 0.7 },
        ]),
      ),
      document.shading(
        axial([
          { offset: 0, color: space.color(0.1, 0.2, 0.3) },
          { offset: 1, color: space.color(0.4, 0.5, 0.6) },
        ]),
      ),
    ];
    document.addPage({ mediaBox }).draw(content => {
      for (const shading of [...shadings, ...shadings]) {
        content.shading(shading);
      }
      content.fillColor(space.color(0, 0, 0));
    });
    const saved = reload(document.save());
    // Each shading takes one name however often it is painted.
    expect(pageContent(saved, 0)).toBe('q\n/Sh1 sh\n/Sh2 sh\n/Sh1 sh\n/Sh2 sh\n/CS1 cs\n0 0 0 scn\nQ\n');
    const [separation, icc] = ['Sh1', 'Sh2'].map(name => {
      const shading = resolved(saved, pageResource(saved, 0, 'Shading', name));
      return [objectText(entry(saved, shading, 'ColorSpace')), objectText(entry(saved, shading, 'Function'))];
    });
    expect(separation).toStrictEqual([
      '[/Separation /Gold /DeviceCMYK <</FunctionType 2/Domain[0 1]/C0[0 0 0 0]/C1[0 0.2 0.6 0.1]/N 1>>]',
      '<</FunctionType 2/Domain[0 1]/C0[0.2]/C1[0.7]/N 1>>',
    ]);
    expect(icc).toStrictEqual([objectText(pageResource(saved, 0, 'ColorSpace', 'CS1')), '<</FunctionType 2/Domain[0 1]/C0[0.1 0.2 0.3]/C1[0.4 0.5 0.6]/N 1>>']);
  });

  it('paints in a group and in a loaded document, where appends share a name and the version rises to one with gradients', () => {
    const created = createDocument();
    created.addPage({ mediaBox });
    const bytes = created.save().toBytes();
    // The header declares PDF 1.2, before shadings.
    bytes[7] = 0x32;
    const document = loadDocument(bytes);
    const shading = document.shading(
      axial([
        { offset: 0, color: green },
        { offset: 1, color: green },
      ]),
    );
    const page = document.page(0);
    for (let count = 0; count < 2; count++) {
      page.appendContent(content => {
        content.shading(shading);
      });
    }
    const saved = reload(document.save());
    expect(saved.catalog().get(pdfName('Version').bytes)).toStrictEqual(pdfName('1.4'));
    expect(objectText(entry(saved, saved.page(0).resources().size === 0 ? { kind: 'null' } : pageResource(saved, 0, 'Shading', 'Sh1'), 'ShadingType'))).toBe(
      '2',
    );
    expect(pageContent(saved, 0).match(/\/Sh\d+ sh/gu)).toStrictEqual(['/Sh1 sh', '/Sh1 sh']);
    const group = document.group({ bbox: mediaBox }, content => {
      content.shading(shading);
    });
    const other = createDocument();
    other.addPage({ mediaBox });
    page.appendContent(content => {
      content.group(group, [1, 0, 0, 1, 0, 0]);
    });
    expect(pixel(reload(document.save()), 20)).toStrictEqual([0, 255, 0, 255]);
  });

  it.each<{ name: string; options: Partial<ShadingOptions> }>([
    { name: 'one stop', options: { stops: [{ offset: 0, color: red }] } },
    {
      name: 'an offset past 1',
      options: {
        stops: [
          { offset: 0, color: red },
          { offset: 1.00001, color: blue },
        ],
      },
    },
    {
      name: 'an offset that is not a number',
      options: {
        stops: [
          { offset: Number.NaN, color: red },
          { offset: 1, color: blue },
        ],
      },
    },
    {
      name: 'a midpoint below 0.01',
      options: {
        stops: [
          { offset: 0, color: red, midpoint: 0.0099 },
          { offset: 1, color: blue },
        ],
      },
    },
    {
      name: 'a midpoint that is not a number',
      options: {
        stops: [
          { offset: 0, color: red, midpoint: Number.NaN },
          { offset: 1, color: blue },
        ],
      },
    },
    {
      name: 'a midpoint on the last stop',
      options: {
        stops: [
          { offset: 0, color: red },
          { offset: 1, color: blue, midpoint: 0.5 },
        ],
      },
    },
    {
      name: 'offsets that fall',
      options: {
        stops: [
          { offset: 0.5, color: red },
          { offset: 0.49999, color: blue },
        ],
      },
    },
    {
      name: 'stops in two spaces',
      options: {
        stops: [
          { offset: 0, color: red },
          { offset: 1, color: gray(0) },
        ],
      },
    },
    {
      name: 'a tint on a device colour',
      options: {
        stops: [
          { offset: 0, color: red, tint: 1 },
          { offset: 1, color: blue },
        ],
      },
    },
    { name: 'ends that meet once rounded', options: { kind: 'axial', start: [1, 2], end: [1.000001, 2] } },
    { name: 'a negative radius', options: { kind: 'radial', start: [0, 0, -0.00001], end: [0, 0, 1] } },
    { name: 'a radius negative below the written precision', options: { kind: 'radial', start: [0, 0, -0.000001], end: [0, 0, 1] } },
    { name: 'two radii of 0', options: { kind: 'radial', start: [0, 0, 0], end: [5, 0, 0] } },
  ])('refuses $name', ({ options }) => {
    const base = axial([
      { offset: 0, color: red },
      { offset: 1, color: blue },
    ]);
    const create = (): void => {
      // The rows give fields of either kind, which only the call sees together.
      createDocument().shading(Object.assign({ ...base }, options));
    };
    expect(create).toThrow(ValidationError);
    expect(create).toThrow(expect.objectContaining({ reason: 'shading-definition' }));
  });

  it('keeps stops apart in a loaded document saved at a lower precision', () => {
    const created = createDocument();
    created.addPage({ mediaBox });
    const document = reload(created.save());
    const shading = document.shading(
      axial([
        { offset: 0, color: gray(0) },
        { offset: 0.41, color: gray(1) },
        { offset: 0.42, color: gray(0) },
        { offset: 1, color: gray(1) },
      ]),
    );
    document.page(0).appendContent(content => {
      content.shading(shading);
    });
    const saved = reload(document.save({ fractionDigits: 1 }));
    expect(shadingOf(saved)).toContain('/Bounds[41000 42000]');
  });

  // What a caller without type checking can pass.
  it.each<{ name: string; given: object }>([
    {
      name: 'a device colour with too few components',
      given: {
        stops: [
          { offset: 0, color: { kind: 'DeviceRGB', components: [1] } },
          { offset: 1, color: red },
        ],
      },
    },
    {
      name: 'a colour of an unknown kind',
      given: {
        stops: [
          { offset: 0, color: { kind: 'Lab', components: [1] } },
          { offset: 1, color: { kind: 'Lab', components: [0] } },
        ],
      },
    },
    { name: 'an extend of strings', given: { extend: ['false', false] } },
    { name: 'an extend of true', given: { extend: true } },
    { name: 'an extend of null', given: { extend: null } },
    { name: 'an unknown kind', given: { kind: 'conic' } },
    { name: 'a start of null', given: { start: null } },
    { name: 'an end that is only like an array', given: { end: { length: 2, 0: 30, 1: 0 } } },
    { name: 'a start of two characters', given: { start: '10' } },
    { name: 'a coordinate of null', given: { start: [null, 0] } },
    { name: 'a coordinate that is a string', given: { end: [30, '0'] } },
    { name: 'a coordinate that is a length of numbers', given: { end: [{ numerator: 30, denominator: 1 }, 0] } },
    { name: 'a coordinate that is a length without a denominator', given: { end: [{ numerator: 30n }, 0] } },
    { name: 'a coordinate left out', given: { start: Array.from({ length: 2 }) } },
    { name: 'stops of null', given: { stops: null } },
    { name: 'stops that are only like an array', given: { stops: { length: 2, 0: { offset: 0, color: red }, 1: { offset: 1, color: blue } } } },
    { name: 'a stop of null', given: { stops: [{ offset: 0, color: red }, null, { offset: 1, color: blue }] } },
    { name: 'a stop that is a number', given: { stops: [{ offset: 0, color: red }, 1] } },
    {
      name: 'a hole between stops',
      // An array given items by index keeps its holes.
      given: { stops: Object.assign([], { 0: { offset: 0, color: red }, 2: { offset: 1, color: blue } }) },
    },
    {
      name: 'a colour of null',
      given: {
        stops: [
          { offset: 0, color: red },
          { offset: 1, color: null },
        ],
      },
    },
    {
      name: 'a colour that is a string',
      given: {
        stops: [
          { offset: 0, color: 'DeviceRGB' },
          { offset: 1, color: red },
        ],
      },
    },
    {
      name: 'a kind that only converts to one',
      given: {
        stops: [
          { offset: 0, color: { kind: ['DeviceGray'], components: [0] } },
          { offset: 1, color: { kind: ['DeviceGray'], components: [1] } },
        ],
      },
    },
    {
      name: 'device components of null',
      given: {
        stops: [
          { offset: 0, color: { kind: 'DeviceRGB', components: null } },
          { offset: 1, color: red },
        ],
      },
    },
    {
      name: 'a device component of null',
      given: {
        stops: [
          { offset: 0, color: { kind: 'DeviceRGB', components: [0, null, 1] } },
          { offset: 1, color: red },
        ],
      },
    },
    {
      // Copying the array would fail for want of memory before the hole is found.
      name: 'a stop at the last index of an array',
      given: { stops: Object.assign([], { 0: { offset: 0, color: red }, 4_294_967_294: { offset: 1, color: blue } }) },
    },
    {
      name: 'device components that are only like an array',
      given: {
        stops: [
          { offset: 0, color: { kind: 'DeviceRGB', components: { length: 3, 0: 1, 1: 0, 2: 0 } } },
          { offset: 1, color: red },
        ],
      },
    },
    {
      name: 'an ICCBased colour with a space of null',
      given: {
        stops: [
          { offset: 0, color: { kind: 'ICCBased', space: null, components: [0] } },
          { offset: 1, color: { kind: 'ICCBased', space: null, components: [1] } },
        ],
      },
    },
    {
      name: 'an ICCBased colour with the name of a space',
      given: {
        stops: [
          { offset: 0, color: { kind: 'ICCBased', space: 'DeviceGray', components: [0] } },
          { offset: 1, color: { kind: 'ICCBased', space: 'DeviceGray', components: [1] } },
        ],
      },
    },
  ])('refuses $name', ({ given }) => {
    const create = (): void => {
      createDocument().shading(
        Object.assign(
          axial([
            { offset: 0, color: red },
            { offset: 1, color: blue },
          ]),
          given,
        ),
      );
    };
    expect(create).toThrow(ValidationError);
    expect(create).toThrow(expect.objectContaining({ reason: 'shading-definition' }));
  });

  it.each([null, undefined, 'axial', 1])('refuses options of %j a caller without type checking passes', options => {
    const document = createDocument();
    // @ts-expect-error A caller without type checking can pass any value.
    const create = () => document.shading(options);
    expect(create).toThrow(ValidationError);
    expect(create).toThrow(expect.objectContaining({ reason: 'shading-definition' }));
  });

  it('refuses an ICCBased colour built by hand by its components or by its space', () => {
    const document = createDocument();
    const space = document.iccBased({ profile: srgbProfileBytes() });
    const refusal = (color: object): ValidationError['reason'] => {
      const stops = [
        { offset: 0, color },
        { offset: 1, color },
      ];
      try {
        document.shading(Object.assign(axial([]), { stops }));
      } catch (error: unknown) {
        if (error instanceof ValidationError) {
          return error.reason;
        }
        throw error;
      }
      return undefined;
    };
    expect([
      refusal({ kind: 'ICCBased', space, components: [0, 0] }),
      refusal({ kind: 'ICCBased', space, components: null }),
      refusal({ kind: 'ICCBased', space, components: { length: 3, 0: 0, 1: 0, 2: 0 } }),
      // A copy of the handle is not the handle, and one that lacks its method is refused before the method is called.
      refusal({ kind: 'ICCBased', space: { ...space }, components: [0, 0, 0] }),
      refusal({ kind: 'ICCBased', space: { kind: 'ICCBased', components: 3 }, components: [0, 0, 0] }),
    ]).toStrictEqual(['color-components', 'shading-definition', 'shading-definition', 'foreign-color-space', 'foreign-color-space']);
    const spot = document.separation({ name: 'Gold', alternate: cmyk(0, 0.2, 0.6, 0.1) });
    expect(refusal({ kind: 'ICCBased', space: spot, components: [0] })).toBe('shading-definition');
  });

  it('refuses a separation without its tint, and paint inside a path or of another document', () => {
    const document = createDocument();
    const spot = document.separation({ name: 'Gold', alternate: cmyk(0, 0.2, 0.6, 0.1) });
    expect(() =>
      document.shading(
        axial([
          { offset: 0, color: spot, tint: 0 },
          { offset: 1, color: spot },
        ]),
      ),
    ).toThrow(expect.objectContaining({ reason: 'shading-definition' }));
    const shading = document.shading(
      axial([
        { offset: 0, color: red },
        { offset: 1, color: blue },
      ]),
    );
    const shadeInPath = (): void => {
      document.addPage({ mediaBox }).draw(content => {
        content.path(path => path.rect(0, 0, 1, 1));
        content.shading(shading);
      });
    };
    expect(shadeInPath).toThrow(expect.objectContaining({ reason: 'text-object' }));
    // The refusal names what was refused, not another kind of object drawn between paths.
    expect(shadeInPath).toThrow(/shading/u);
    expect(() => {
      createDocument()
        .addPage({ mediaBox })
        .draw(content => {
          content.shading(shading);
        });
    }).toThrow(expect.objectContaining({ reason: 'foreign-shading' }));
  });

  describe('properties', () => {
    it('gives at every offset the colour interpolated between the stops around it', async () => {
      // Thirty-seconds have at most five decimals, so an offset is written as given.
      const stop = fc.record({ at: fc.integer({ min: 0, max: 32 }), level: fc.integer({ min: 0, max: 32 }) });
      await fc.assert(
        fc.property(fc.array(stop, { minLength: 2, maxLength: 6 }), fc.integer({ min: 0, max: 63 }), (unsorted, sample) => {
          const stops = unsorted.toSorted((left, right) => left.at - right.at);
          // An odd sixty-fourth never falls on a stop, where a hard edge has two colours.
          const at = (sample | 1) / 64;
          const document = painted(host => host.shading(axial(stops.map(({ at: offset, level }) => ({ offset: offset / 32, color: gray(level / 32) })))));
          const shading = resolved(document, pageResource(document, 0, 'Shading', 'Sh1'));
          // A gradient of several ranges writes its variable in whole parts.
          const stitched = objectText(shading).includes('/Domain[0 100000]');
          const next = stops.findIndex(({ at: offset }) => offset / 32 > at);
          const [from, to] = [stops[next === -1 ? stops.length - 1 : Math.max(next - 1, 0)], stops[next === -1 ? stops.length - 1 : next]];
          const length = ((to?.at ?? 0) - (from?.at ?? 0)) / 32;
          const share = length === 0 ? 0 : (at - (from?.at ?? 0) / 32) / length;
          const expected = ((from?.level ?? 0) + share * ((to?.level ?? 0) - (from?.level ?? 0))) / 32;
          expect(pdfFunctionReader(value => value)(entry(document, shading, 'Function'))([at * (stitched ? 100_000 : 1)])[0]).toBeCloseTo(expected, 4);
        }),
      );
    });
  });
});
