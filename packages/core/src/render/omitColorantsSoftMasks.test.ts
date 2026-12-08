import type { TestObject } from '../testing/pdfBuilder.ts';
import type { RenderWarning } from './page/renderWarnings.ts';
import type { ColorantName } from './renderPage.ts';

import { describe, expect, it } from 'vitest';

import { createBudget } from '../document/budget.ts';
import { loadDocument } from '../document/loadDocument.ts';
import { pdfName, pdfReference } from '../object/pdfObject.ts';
import { streamBody } from '../testing/pdfBuilder.ts';
import { textPdfBytes } from '../testing/textPdf.ts';

import { renderPage } from './renderPage.ts';

// Drawn at 72 pixels per inch, the 10 by 6 point CropBox is 10 by 6 pixels.
const PPI_72 = { kind: 'resolution', pixelsPerInch: 72 } as const;

interface Charged {
  readonly rgba: Array<number>;
  readonly warnings: ReadonlyArray<RenderWarning>;
  readonly processed: number;
}

// The colorant Spot paints red at tint 1, through DeviceRGB; Broken names Spot too, with a tint transform of a FunctionType no function has, so that drawing it warns.
const SPOT = '[/Separation/Spot/DeviceRGB<</FunctionType 2/Domain[0 1]/C0[1 1 1]/C1[1 0 0]/N 1>>]';
const BROKEN = '[/Separation/Spot/DeviceRGB<</FunctionType 99>>]';
// Two inputs (a, b) giving the DeviceRGB colour (1 − a, 1 − b, 1 − b).
const TWO = streamBody('/FunctionType 4/Domain[0 1 0 1]/Range[0 1 0 1 0 1]', '{ 1 exch sub exch 1 exch sub exch dup }');
const GROUND = '0 1 0 rg 0 0 10 6 re f';

// A red image of one sample, object `number`, whose SMask is object `number` + 1, a mask of one sample 128 in the colour space `space`.
const masked = (number: number, space: string): ReadonlyArray<TestObject> => [
  {
    number,
    body: streamBody(`/Type/XObject/Subtype/Image/Width 1/Height 1/ColorSpace/DeviceRGB/BitsPerComponent 8/SMask ${String(number + 1)} 0 R`, 'ÿ\u0000\u0000'),
  },
  { number: number + 1, body: streamBody(`/Type/XObject/Subtype/Image/Width 1/Height 1/ColorSpace ${space}/BitsPerComponent 8`, '\u0080') },
];

// What renderPage draws, warns of and charges for a page of `content` over the green ground, with Spot as object 100, Broken as object 101, the two-input function as object 102 and `objects`, loaded afresh so that no object is parsed beforehand.
const charged = (content: string, resources: string, objects: ReadonlyArray<TestObject>, omitColorants?: ReadonlyArray<ColorantName>): Charged => {
  const bytes = textPdfBytes({
    pages: [{ content: `${GROUND} ${content}`, resources, entries: '/CropBox[0 0 10 6]' }],
    objects: [{ number: 100, body: SPOT }, { number: 101, body: BROKEN }, { number: 102, body: TWO }, ...objects],
  });
  const document = loadDocument(bytes);
  const budget = createBudget([document]);
  const page = budget.run(() => renderPage(document, 0, omitColorants === undefined ? { size: PPI_72 } : { size: PPI_72, omitColorants }));
  return { rgba: [...page.rgba], warnings: page.warnings, processed: budget.processedBytes.spent };
};

// A warning's kind and the reason or ignored entry that tells its failure apart.
const kindOf = (warning: RenderWarning): string =>
  `${warning.kind} ${warning.detail.includes('one colour component') ? 'image-invalid' : warning.detail.includes('read as grey') ? 'read-as-grey' : ''}`.trim();

const DRAWN = 'q 3 0 0 4 1 1 cm /Im Do Q';

describe("an image's soft mask, which is not a paint", () => {
  it.each<[string, string, ReadonlyArray<string>]>([
    ['a named Separation', '100 0 R', ['image-damaged read-as-grey']],
    ['a named Separation whose tint transform cannot be built', '101 0 R', ['colour-space-unreadable', 'image-damaged image-invalid']],
    ['an Indexed space over it', '[/Indexed 101 0 R 1<00ff>]', ['colour-space-unreadable', 'colour-space-unreadable', 'image-damaged image-invalid']],
    ['a DeviceN space of that one colorant', '[/DeviceN[/Spot]/DeviceRGB<</FunctionType 99>>]', ['colour-space-unreadable', 'image-damaged image-invalid']],
    [
      'a Separation space whose alternate it is',
      '[/Separation/Outer 101 0 R<</FunctionType 2/Domain[0 1]/C0[0]/C1[1]/N 1>>]',
      ['colour-space-unreadable', 'image-damaged image-invalid'],
    ],
    [
      'a Separation space whose alternate is a DeviceN space only some of whose colorants are named',
      '[/Separation/Outer[/DeviceN[/Spot/Other]/DeviceRGB 102 0 R<</Subtype/NChannel/Process 5>>]<</FunctionType 2/Domain[0 1]/C0[0 0]/C1[1 1]/N 1>>]',
      ['image-damaged read-as-grey'],
    ],
  ])('in %s is read, warned of and charged as without the option', (_name, space, kinds) => {
    const objects = masked(110, space);
    const unset = charged(DRAWN, '/XObject<</Im 110 0 R>>', objects);
    expect(unset.warnings.map(kindOf)).toStrictEqual(kinds);
    expect(charged(DRAWN, '/XObject<</Im 110 0 R>>', objects, ['Spot'])).toStrictEqual(unset);
  });
});

describe('a colour space that is both a paint and a soft mask', () => {
  // Object 103 is a DeviceN space of Spot and Other through the two-input function, filled over columns 0 to 3 at tints 0.6 and 0.4: with Spot's tint taken as 0 it is (1, 0.6, 0.6), and drawn whole (0.4, 0.6, 0.6). As the soft mask's ColorSpace it has two components, so the image is drawn as a placeholder.
  const DEVICE_N = '[/DeviceN[/Spot/Other]/DeviceRGB 102 0 R]';
  const FILL = '/N cs 0.6 0.4 scn 0 0 4 6 re f';
  const IMAGE = 'q 3 0 0 4 6 1 cm /Im Do Q';
  const resources = '/ColorSpace<</N 103 0 R>>/XObject<</Im 110 0 R>>';
  const ZEROED = [255, 153, 153, 255];

  it.each([
    ['before', `${FILL} ${IMAGE}`],
    ['after', `${IMAGE} ${FILL}`],
  ] as const)('fills with the named colorant at 0 %s the image whose soft mask is in it, as with a soft mask in a copy of it', (_order, content) => {
    const shared = [{ number: 103, body: DEVICE_N }, ...masked(110, '103 0 R')];
    const copied = [{ number: 103, body: DEVICE_N }, { number: 104, body: DEVICE_N }, ...masked(110, '104 0 R')];
    const named = charged(content, resources, shared, ['Spot']);
    expect(named.rgba.slice(0, 4)).toStrictEqual(ZEROED);
    const twin = charged(content, resources, copied, ['Spot']);
    expect([named.rgba, named.warnings]).toStrictEqual([twin.rgba, twin.warnings]);
    expect(named.warnings.map(kindOf)).toStrictEqual(['image-damaged image-invalid']);
  });
});

describe('the soft masks of two images in one named Separation', () => {
  it('builds the space once, as without the option', () => {
    // Both images' soft masks are in Spot, object 100, whose tint transform is built and charged once, at the first.
    const objects = [...masked(110, '100 0 R'), ...masked(112, '100 0 R')];
    const content = 'q 3 0 0 4 1 1 cm /I0 Do Q q 3 0 0 4 6 1 cm /I1 Do Q';
    const resources = '/XObject<</I0 110 0 R/I1 112 0 R>>';
    const unset = charged(content, resources, objects);
    expect(unset.warnings.map(kindOf)).toStrictEqual(['image-damaged read-as-grey', 'image-damaged read-as-grey']);
    expect(charged(content, resources, objects, ['Spot'])).toStrictEqual(unset);
  });
});

describe('a soft mask in a named Separation whose alternate is a Separation of another colorant', () => {
  it('keeps the alternate for an image drawn in it later, and is read, warned of and charged as without the option', () => {
    // The soft mask of the first image is in object 107, a Separation of Spot whose alternate is object 106, a Separation of Other, in which the second image is drawn; the alternate names no colorant the option names, so the image finds it kept and its tint transform is built and charged once.
    const objects = [
      { number: 106, body: '[/Separation/Other/DeviceRGB<</FunctionType 2/Domain[0 1]/C0[1 1 1]/C1[0 0 1]/N 1>>]' },
      { number: 107, body: '[/Separation/Spot 106 0 R<</FunctionType 2/Domain[0 1]/C0[0]/C1[1]/N 1>>]' },
      ...masked(110, '107 0 R'),
      { number: 114, body: streamBody('/Type/XObject/Subtype/Image/Width 1/Height 1/ColorSpace 106 0 R/BitsPerComponent 8', 'ÿ') },
    ];
    const content = 'q 3 0 0 4 1 1 cm /I0 Do Q q 3 0 0 4 6 1 cm /I1 Do Q';
    const resources = '/XObject<</I0 110 0 R/I1 114 0 R>>';
    const unset = charged(content, resources, objects);
    expect(unset.warnings.map(kindOf)).toStrictEqual(['image-damaged read-as-grey']);
    expect(charged(content, resources, objects, ['Spot'])).toStrictEqual(unset);
  });
});

describe('names the page does not use', () => {
  it('draws, warns of and charges a Separation that is both a fill and a soft mask as without the option', () => {
    // The fill resolves Spot, object 100, and the soft mask finds it kept, so that its tint transform is built and charged once.
    const objects = masked(110, '100 0 R');
    const content = `/S cs 1 scn 0 0 4 6 re f ${DRAWN}`;
    const resources = '/ColorSpace<</S 100 0 R>>/XObject<</Im 110 0 R>>';
    const unset = charged(content, resources, objects);
    expect(unset.warnings.map(kindOf)).toStrictEqual(['image-damaged read-as-grey']);
    expect(charged(content, resources, objects, ['Third'])).toStrictEqual(unset);
  });

  it('charges a soft mask in a copy of that Separation for reading the copy and building its tint transform again', () => {
    // Object 105 is a copy of Spot, which the soft mask resolves apart from the fill's space, reading it and building its tint transform a second time.
    const content = `/S cs 1 scn 0 0 4 6 re f ${DRAWN}`;
    const resources = '/ColorSpace<</S 100 0 R>>/XObject<</Im 110 0 R>>';
    const shared = masked(110, '100 0 R');
    const copied = [{ number: 105, body: SPOT }, ...masked(110, '105 0 R')];
    const extra = (names?: ReadonlyArray<ColorantName>): number =>
      charged(content, resources, copied, names).processed - charged(content, resources, shared, names).processed;
    expect([extra(['Third']), extra()]).toStrictEqual([3059, 3059]);
  });
});

describe('a soft mask in a named colorant, in a document edited while the page is drawn', () => {
  it('is read again once an object its ColorSpace reads is edited', () => {
    // Object 120 is a Separation space of Spot whose family name is object 125. A font with no program makes renderPage ask fontProvider for it between the two images, and fontProvider makes object 125 DeviceN, of which Spot is not an array of names, so that the second image's soft mask cannot be read and the image draws its placeholder.
    const bytes = textPdfBytes({
      pages: [
        {
          content: `${GROUND} q 3 0 0 4 1 1 cm /I0 Do Q BT /F 1 Tf 0 g 0 0 Td (A) Tj ET q 3 0 0 4 6 1 cm /I1 Do Q`,
          resources: '/XObject<</I0 110 0 R/I1 112 0 R>>/Font<</F 140 0 R>>',
          entries: '/CropBox[0 0 10 6]',
        },
      ],
      objects: [
        { number: 120, body: '[125 0 R/Spot/DeviceGray<</FunctionType 2/Domain[0 1]/C0[0]/C1[1]/N 1>>]' },
        { number: 125, body: '/Separation' },
        ...masked(110, '120 0 R'),
        ...masked(112, '120 0 R'),
        { number: 140, body: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>' },
      ],
    });
    const document = loadDocument(bytes);
    const page = renderPage(document, 0, {
      size: PPI_72,
      omitColorants: ['Spot'],
      fontProvider: () => {
        document.set(pdfReference(125, 0), pdfName('DeviceN'));
        return undefined;
      },
    });
    // The first image is red at the mask's 128 over the green ground, the second the grey placeholder, and the text's grey box covers a part of the bottom left pixel.
    const symbols = new Map([
      ['g', [0, 255, 0, 255]],
      ['h', [128, 127, 0, 255]],
      ['p', [128, 128, 128, 255]],
      ['b', [126, 223, 126, 255]],
    ]);
    const rgba = ['gggggggggg', 'ghhhggpppg', 'ghhhggpppg', 'ghhhggpppg', 'ghhhggpppg', 'bggggggggg'].flatMap(row =>
      Array.from(row).flatMap(symbol => symbols.get(symbol) ?? []),
    );
    expect({ rgba: [...page.rgba], warnings: page.warnings.map(kindOf) }).toStrictEqual({
      rgba,
      warnings: ['image-damaged read-as-grey', 'font-not-drawn', 'colour-space-unreadable', 'image-damaged image-invalid'],
    });
  });
});
