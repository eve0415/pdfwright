import type { LoadOptions } from '../document/loadDocument.ts';
import type { TestObject } from '../testing/pdfBuilder.ts';
import type { RenderWarning } from './page/renderWarnings.ts';
import type { ColorantName, RenderPageOptions } from './renderPage.ts';

import { describe, expect, it } from 'vitest';

import { createBudget } from '../document/budget.ts';
import { loadDocument } from '../document/loadDocument.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { streamBody } from '../testing/pdfBuilder.ts';
import { textPdfBytes } from '../testing/textPdf.ts';

import { renderPage } from './renderPage.ts';

// With only names the page does not use, a page is drawn, warned of and charged exactly as without the option: neither stage of the decision reads what drawing the page does not.

const PPI_72 = { kind: 'resolution', pixelsPerInch: 72 } as const;
const GROUND = '0 1 0 rg 0 0 10 6 re f';
const FUNCTION = '<</FunctionType 2/Domain[0 1]/C0[0]/C1[1]/N 1>>';
const OTHER = '[/Separation/Other/DeviceRGB<</FunctionType 2/Domain[0 1]/C0[1 1 1]/C1[0 0 1]/N 1>>]';
const UNUSED = ['NoSuchColorant'] as const satisfies Array<ColorantName>;

// A clip, set in q, whose cubic spans 10^12 device pixels, past the depth to which a curve is flattened, so that it is not built and no paint under it is drawn; the scale is undone after it.
const HUGE_CLIP = 'q 1000000 0 0 1000000 0 0 cm 0 0 m 1000000 0 1000000 1000000 0 1 c h W n 0.000001 0 0 0.000001 0 0 cm';

interface Spec {
  readonly content: string;
  readonly resources: string;
  readonly objects: ReadonlyArray<TestObject>;
}

interface Charged {
  readonly rgba: Array<number>;
  readonly warnings: ReadonlyArray<RenderWarning>;
  readonly processed: number;
}

// What renderPage draws, warns of and charges for the page `spec` over a green ground, loaded afresh with `load`, or the reason of the ResourceLimitError it throws.
const charged = (
  { content, resources, objects }: Spec,
  omitColorants: ReadonlyArray<ColorantName> | undefined,
  options: RenderPageOptions = {},
  load: LoadOptions = {},
): Charged | string => {
  const document = loadDocument(textPdfBytes({ pages: [{ content: `${GROUND} ${content}`, resources, entries: '/CropBox[0 0 10 6]' }], objects }), load);
  const budget = createBudget([document]);
  try {
    const page = budget.run(() =>
      renderPage(document, 0, omitColorants === undefined ? { size: PPI_72, ...options } : { size: PPI_72, ...options, omitColorants }),
    );
    return { rgba: [...page.rgba], warnings: page.warnings, processed: budget.processedBytes.spent };
  } catch (error: unknown) {
    if (error instanceof ResourceLimitError) {
      return error.reason;
    }
    throw error;
  }
};

// The processed bytes of a call that drew, which a call that threw has none of.
const processedOf = (result: Charged | string): number => {
  if (typeof result === 'string') {
    throw new TypeError(`the call threw ${result}`);
  }
  return result.processed;
};

// Object 110 is a Separation space of the colorant Outer whose alternate is object 120, which `alternate` gives.
const outer = (alternate: string): ReadonlyArray<TestObject> => [
  { number: 110, body: `[/Separation/Outer 120 0 R ${FUNCTION}]` },
  { number: 120, body: alternate },
];

// An image of one sample in object 110's space, as object 111: decodable, or behind a JPXDecode filter, which draws a grey placeholder before its colour space is resolved.
const image = (filter: string): TestObject => ({
  number: 111,
  body: streamBody(`/Type/XObject/Subtype/Image/Width 1/Height 1/ColorSpace 110 0 R/BitsPerComponent 8${filter}`, '\u0080'),
});

// Paints whose colour space is never resolved: an image outside the page, a fill under a clip that cannot be built, and an image whose JPXDecode filter draws its placeholder first.
const paints: ReadonlyArray<readonly [string, (alternate: string) => Spec]> = [
  [
    'an image outside the page',
    alternate => ({ content: 'q 3 0 0 4 20 20 cm /Im Do Q', resources: '/XObject<</Im 111 0 R>>', objects: [...outer(alternate), image('')] }),
  ],
  [
    'a fill under a clip that cannot be built',
    alternate => ({ content: `${HUGE_CLIP} /C cs 1 scn 0 0 4 4 re f Q`, resources: '/ColorSpace<</C 110 0 R>>', objects: outer(alternate) }),
  ],
  [
    'a JPXDecode image on the page',
    alternate => ({ content: 'q 3 0 0 4 1 1 cm /Im Do Q', resources: '/XObject<</Im 111 0 R>>', objects: [...outer(alternate), image('/Filter/JPXDecode')] }),
  ],
];

// Alternates that reading would refuse, each under the limits that refuse it.
const alternates: ReadonlyArray<readonly [string, string, LoadOptions]> = [
  ['an array nested 300 deep, past the default maxNesting', `${'['.repeat(300)}${']'.repeat(300)}`, {}],
  ['a name of 300 bytes under maxTokenBytes 200', `[/Separation/${'N'.repeat(300)}/DeviceGray ${FUNCTION}]`, { maxTokenBytes: 200 }],
  ['an array of 1,200 values under maxObjectValues 1,000', `[${'0 '.repeat(1200)}]`, { maxObjectValues: 1000 }],
  [
    'an object beforeRead refuses',
    OTHER,
    {
      beforeRead: read => {
        if (read.kind === 'object' && read.objectNumber === 120) {
          throw new Error('refused');
        }
      },
    },
  ],
  ['an array of about 100 KB', `[${'0 '.repeat(50_000)}]`, {}],
];

describe('names the page does not use, for a paint whose space is never resolved', () => {
  for (const [paint, spec] of paints) {
    it.each(alternates)(`draws, warns and charges ${paint} whose space's alternate is %s as without the option`, (_alternate, alternate, load) => {
      const page = spec(alternate);
      const unset = charged(page, undefined, {}, load);
      expect(typeof unset).toBe('object');
      expect(charged(page, UNUSED, {}, load)).toStrictEqual(unset);
      // At maxProcessedBytes of exactly what the call spends without the option it draws, and one byte below it throws, with the option as without it.
      const spent = processedOf(unset);
      expect(charged(page, UNUSED, { maxProcessedBytes: spent }, load)).toStrictEqual(unset);
      expect(charged(page, UNUSED, { maxProcessedBytes: spent - 1 }, load)).toBe('max-processed-bytes');
      expect(charged(page, undefined, { maxProcessedBytes: spent - 1 }, load)).toBe('max-processed-bytes');
    });
  }
});

describe('names the page does not use, under a cache of parsed objects that evicts', () => {
  // A cache of 1,000 bytes keeps few parsed objects, so that an object read again after others are parsed is parsed and charged again.
  const SMALL_CACHE = { parsedObjectCacheBytes: 1000 } as const satisfies LoadOptions;
  // An image of one sample in DeviceGray, parsed between paints so that it evicts what they read.
  const grey: TestObject = { number: 130, body: streamBody('/Type/XObject/Subtype/Image/Width 1/Height 1/ColorSpace/DeviceGray/BitsPerComponent 8', '\u0080') };

  it.each([
    [
      'fills in a Separation space whose alternate is an indirect object',
      {
        content: '/C cs 1 scn 0 0 2 2 re f q 3 0 0 4 1 1 cm /G Do Q 8 0 2 2 re f',
        resources: '/ColorSpace<</C 110 0 R>>/XObject<</G 130 0 R>>',
        objects: [...outer(OTHER), grey],
      },
      32_370,
    ],
    [
      'fills in a DeviceN space whose names are an indirect object',
      {
        content: '/D cs 1 scn 0 0 2 2 re f q 3 0 0 4 1 1 cm /G Do Q 8 0 2 2 re f',
        resources: '/ColorSpace<</D 112 0 R>>/XObject<</G 130 0 R>>',
        objects: [{ number: 112, body: `[/DeviceN 113 0 R/DeviceGray ${FUNCTION}]` }, { number: 113, body: '[/Outer]' }, grey],
      },
      29_408,
    ],
    [
      'fills in an uncoloured tiling pattern over a Separation space',
      {
        content: '/P cs 1 /T scn 0 0 2 2 re f q 3 0 0 4 1 1 cm /G Do Q 8 0 2 2 re f',
        resources: '/ColorSpace<</P[/Pattern 110 0 R]>>/Pattern<</T 114 0 R>>/XObject<</G 130 0 R>>',
        objects: [
          ...outer(OTHER),
          { number: 114, body: streamBody('/PatternType 1/PaintType 2/TilingType 1/BBox[0 0 2 2]/XStep 2/YStep 2/Resources<<>>', '0 0 1 1 re f') },
          grey,
        ],
      },
      47_813,
    ],
    [
      'images outside the page in a Separation space whose alternate is an indirect object',
      {
        content: 'q 3 0 0 4 20 20 cm /Im Do Q q 3 0 0 4 1 1 cm /G Do Q q 3 0 0 4 20 20 cm /Im Do Q',
        resources: '/XObject<</Im 111 0 R/G 130 0 R>>',
        objects: [...outer(OTHER), image(''), grey],
      },
      34_088,
    ],
  ] as const)('charges %s as without the option', (_name, spec, processed) => {
    const unset = charged(spec, undefined, {}, SMALL_CACHE);
    expect(processedOf(unset)).toBe(processed);
    expect(charged(spec, UNUSED, {}, SMALL_CACHE)).toStrictEqual(unset);
  });
});

describe('names the page does not use, for a pattern whose space warns or fails after its pattern warning', () => {
  // The pattern's shading-approximated warning comes first, then what resolving the shading's space or building its Function raises: an ICCBased profile that cannot be parsed, or a Function of FunctionType 99, which cannot be built.
  it.each([
    [
      'a shading whose ICCBased profile cannot be parsed',
      '[/ICCBased 131 0 R]',
      '<</FunctionType 2/Domain[0 1]/C0[0 0 0]/C1[1 1 1]/N 1>>',
      ['shading-approximated', 'icc-profile-unusable'],
    ],
    ['a shading whose Function cannot be built', '/DeviceGray', '<</FunctionType 99>>', ['shading-approximated', 'paint-not-drawn']],
  ] as const)('warns of %s in the order and with the charge it has without the option', (_name, space, fn, kinds) => {
    const spec: Spec = {
      content: '/Pattern cs /H scn 1 1 3 4 re f',
      resources: '/Pattern<</H 132 0 R>>',
      objects: [
        { number: 131, body: streamBody('/N 3', 'not a profile') },
        { number: 132, body: `<</PatternType 2/Shading<</ShadingType 2/ColorSpace ${space}/Coords[0 0 10 0]/Function ${fn}>>>>` },
      ],
    };
    const unset = charged(spec, undefined);
    expect(typeof unset === 'string' ? unset : unset.warnings.map(warning => warning.kind)).toStrictEqual(kinds);
    expect(charged(spec, UNUSED)).toStrictEqual(unset);
  });
});
