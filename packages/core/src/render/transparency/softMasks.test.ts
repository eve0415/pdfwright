import type { SoftMask } from '../../content/interpreter.ts';
import type { TestObject } from '../../testing/pdfBuilder.ts';
import type { CoverageMask } from '../composite.ts';
import type { RenderedPage, RenderPageOptions } from '../renderPage.ts';

import { describe, expect, it } from 'vitest';

import { createBudget } from '../../document/budget.ts';
import { loadDocument } from '../../document/loadDocument.ts';
import { ResourceLimitError } from '../../error/resourceLimitError.ts';
import { PdfDictionaryEntries } from '../../object/pdfDictionaryEntries.ts';
import { latin1Text, streamBody } from '../../testing/pdfBuilder.ts';
import { syntheticTrueType } from '../../testing/syntheticTrueType.ts';
import { textPdfBytes } from '../../testing/textPdf.ts';
import { RenderMemory } from '../renderMemory.ts';
import { renderPage, renderPageObserved } from '../renderPage.ts';

import { KEPT_MASK_CHARGE_BYTES, KEPT_MASK_RECORD_BYTES, reduceMask, restoreCoverage, SoftMasks, stretchKnockoutEdge, stretchPageEdge } from './softMasks.ts';

const PPI_72 = { kind: 'resolution', pixelsPerInch: 72 } as const;

type Pixel = readonly [red: number, green: number, blue: number, alpha: number];

// A soft mask object as the content interpreter makes one at a gs; the registry keys on its identity alone.
const softMask = (subtype: SoftMask['subtype']): SoftMask => ({ dictionary: new PdfDictionaryEntries(), subtype, group: undefined, ctm: [1, 0, 0, 1, 0, 0] });

// A mask's values over a box `width` pixels wide at the origin, one row.
const coverage = (bytes: ReadonlyArray<number>, outside: number): CoverageMask => ({
  bytes: Uint8Array.from(bytes),
  box: { left: 0, top: 0, right: bytes.length, bottom: 1 },
  outside,
});

// A transfer table that is neither the identity nor its own inverse: k maps to 100 + ⌊k / 2⌋.
const HALVING = Uint8Array.from({ length: 256 }, (_, k) => 100 + Math.floor(k / 2));
const IDENTITY = Uint8Array.from({ length: 256 }, (_, k) => k);

// Reduces `pixels` through `table`, one output byte a pixel.
const reduced = (pixels: ReadonlyArray<Pixel>, table: Uint8Array, luminosity: boolean): Array<number> => {
  const bytes = new Uint8Array(pixels.length);
  reduceMask(Uint8ClampedArray.from(pixels.flat()), bytes, table, luminosity);
  return [...bytes];
};

describe('reduceMask', () => {
  // Each pixel's luminosity differs from its alpha, and the second is transparent with a green colour.
  const PIXELS: ReadonlyArray<Pixel> = [
    [200, 10, 50, 30],
    [0, 255, 0, 0],
    [90, 90, 90, 7],
    [255, 0, 0, 255],
  ];

  it('reduces S Alpha to each pixel alpha mapped through the table, whatever its colour', () => {
    // Alphas 30, 0, 7 and 255 map to 100 + 15, 100 + 0, 100 + 3 and 100 + 127.
    expect(reduced(PIXELS, HALVING, false)).toStrictEqual([115, 100, 103, 227]);
  });

  it('reduces S Luminosity to each pixel luminosity mapped through the table, whatever its alpha', () => {
    // ISO 32000-1:2008, 11.5.3: ⌊(30 R + 59 G + 11 B + 50) / 100⌋ gives ⌊7,190 / 100⌋ = 71, ⌊15,095 / 100⌋ = 150, ⌊9,050 / 100⌋ = 90 and ⌊7,700 / 100⌋ = 77, which map to 100 + 35, 100 + 75, 100 + 45 and 100 + 38.
    expect(reduced(PIXELS, HALVING, true)).toStrictEqual([135, 175, 145, 138]);
  });

  it('gives pure red, green and blue the weights 30, 59 and 11 rounded half up, and every grey its own value', () => {
    // Red ⌊(7,650 + 50) / 100⌋ = 77, where flooring 76.5 would give 76; green ⌊(15,045 + 50) / 100⌋ = 150; blue ⌊(2,805 + 50) / 100⌋ = 28; a grey g gives ⌊(100 g + 50) / 100⌋ = g.
    const pixels: ReadonlyArray<Pixel> = [
      [255, 0, 0, 255],
      [0, 255, 0, 255],
      [0, 0, 255, 255],
      [0, 0, 0, 255],
      [1, 1, 1, 255],
      [128, 128, 128, 255],
      [254, 254, 254, 255],
      [255, 255, 255, 255],
    ];
    expect(reduced(pixels, IDENTITY, true)).toStrictEqual([77, 150, 28, 0, 1, 128, 254, 255]);
  });
});

// A page box 2.6 by 1.5 pixels: column 2 is 0.6 inside it, 153 of 255; row 1 is 0.5 inside it, 127.5 rounded half up to 128; and their corner 0.3, 76.5 rounded to 77.
const EDGE_PAGE = { left: 0, top: 0, right: 2.6, bottom: 1.5 };

describe('stretchPageEdge', () => {
  // ISO 32000-1:2008, 11.6.4.3: a paint's coverage of a pixel the page covers by c is rescaled to its share of that part, ⌊(255 v + ⌊c / 2⌋) / c⌋, clamped to 255.
  it('rescales the coverage of the last column, row and corner to the share of the part on the page, rounding half of c down, and leaves whole pixels and 0', () => {
    // Whole pixels keep 200 and 10; column 2, c = 153: ⌊(25,500 + 76) / 153⌋ = 167; row 1, c = 128: ⌊(765 + 64) / 128⌋ = 6, where flooring 5.98 would give 5, and 0 stays 0; the corner, c = 77: ⌊(2,040 + 38) / 77⌋ = 26, where rounding half of 77 up would give 27 and the smaller side's 128 would give 16.
    const coverage = Uint8Array.from([200, 10, 100, 3, 0, 8]);
    const replaced = stretchPageEdge({ left: 0, top: 0, right: 3, bottom: 2 }, coverage, EDGE_PAGE);
    expect([...coverage]).toStrictEqual([200, 10, 167, 6, 0, 26]);
    expect(replaced).toStrictEqual([2, 100, 5, 8, 3, 3]);
    restoreCoverage(coverage, replaced);
    expect([...coverage]).toStrictEqual([200, 10, 100, 3, 0, 8]);
  });

  it('clamps a coverage past the part on the page to 255 and finds the edge by its coordinates within a band that does not start at the origin', () => {
    // The band is column 2 of rows 0 and 1: 200 of c = 153 gives 333, clamped to 255, and 77 of the corner's 77 gives 255.
    const coverage = Uint8Array.from([200, 77]);
    stretchPageEdge({ left: 2, top: 0, right: 3, bottom: 2 }, coverage, EDGE_PAGE);
    expect([...coverage]).toStrictEqual([255, 255]);
  });

  // A knockout's stroke takes its share as a paint does, and its fill keeps beside it its share of the part on the page, ff (255 − fs) / c, as over a whole pixel (ISO 32000-1:2008, 11.7.4.4).
  it('rescales the fill of a knockout to keep its share beside the stroke, where the stroke band does not reach the stroke counts 0, and puts both back', () => {
    // Column 2, c = 153: the stroke 51 gives ⌊(13,005 + 76) / 153⌋ = 85, and the fill 100 ⌊(255 × 100 × 204 + 13,005) / (153 × 170)⌋ = 200, which beside 85 leaves 200 × 170 / 255 = 133.3, the fill's 80 of the part, 100 × 204 / 255, over 153 of 255; rescaling the fill alone would give 167. The corner, c = 77, has no stroke: the fill 40 gives ⌊(255 × 40 × 255 + 9,817) / 19,635⌋ = 132, as a paint does.
    const fill = { band: { left: 2, top: 0, right: 3, bottom: 2 }, coverage: Uint8Array.from([100, 40]) };
    const stroke = { band: { left: 2, top: 0, right: 3, bottom: 1 }, coverage: Uint8Array.from([51]) };
    const [fillReplaced, strokeReplaced] = stretchKnockoutEdge(fill, stroke, EDGE_PAGE);
    expect({ fill: [...fill.coverage], stroke: [...stroke.coverage] }).toStrictEqual({ fill: [200, 132], stroke: [85] });
    restoreCoverage(fill.coverage, fillReplaced);
    restoreCoverage(stroke.coverage, strokeReplaced);
    expect({ fill: [...fill.coverage], stroke: [...stroke.coverage] }).toStrictEqual({ fill: [100, 40], stroke: [51] });
  });

  it('draws the fill of a knockout whole where its stroke covers the whole part on the page', () => {
    // The stroke 153 of c = 153 gives 255, and 255 of the corner's 77 gives 255 too, either of which hides the fill.
    const fill = { band: { left: 2, top: 0, right: 3, bottom: 2 }, coverage: Uint8Array.from([60, 60]) };
    const stroke = { band: { left: 2, top: 0, right: 3, bottom: 2 }, coverage: Uint8Array.from([153, 255]) };
    stretchKnockoutEdge(fill, stroke, EDGE_PAGE);
    expect({ fill: [...fill.coverage], stroke: [...stroke.coverage] }).toStrictEqual({ fill: [255, 255], stroke: [255, 255] });
  });

  // A page 0.001 of a pixel wide covers its one pixel by 0.255 of 255, rounded to 0: nothing can be divided by it, and the coverage stays.
  it('leaves a pixel the page box covers by 0 as it is', () => {
    const coverage = Uint8Array.from([77]);
    expect(stretchPageEdge({ left: 0, top: 0, right: 1, bottom: 1 }, coverage, { left: 0, top: 0, right: 0.001, bottom: 1 })).toStrictEqual([]);
    expect([...coverage]).toStrictEqual([77]);
  });
});

describe('constants', () => {
  it('names the bytes a mask kept is charged and the bytes its record is reserved at', () => {
    expect({ KEPT_MASK_CHARGE_BYTES, KEPT_MASK_RECORD_BYTES }).toStrictEqual({ KEPT_MASK_CHARGE_BYTES: 256, KEPT_MASK_RECORD_BYTES: 1024 });
  });
});

// A registry over a memory of 1,000 bytes.
const registry = () => {
  const memory = new RenderMemory({ maxPixels: 100, maxRenderBytes: 1000 });
  return { memory, masks: new SoftMasks(memory) };
};

describe('SoftMasks', () => {
  it('reserves what it holds on the render memory, up to the limit and not one byte past it, holding nothing it is refused', () => {
    const { memory, masks } = registry();
    const first = softMask('Alpha');
    const refused = softMask('Luminosity');
    const last = softMask('Luminosity');
    masks.hold(1, first, 300);
    expect(() => {
      masks.hold(2, refused, 701);
    }).toThrow(expect.objectContaining({ reason: 'max-render-bytes' }));
    expect(() => {
      masks.hold(2, refused, 701);
    }).toThrow(ResourceLimitError);
    expect({ used: memory.usedBytes, size: masks.size, refused: masks.stateOf(refused) }).toStrictEqual({ used: 300, size: 1, refused: undefined });
    masks.hold(3, last, 700);
    expect({ used: memory.usedBytes, size: masks.size, first: masks.stateOf(first), last: masks.stateOf(last) }).toStrictEqual({
      used: 1000,
      size: 2,
      first: { kind: 'building' },
      last: { kind: 'building' },
    });
  });

  it('gives the coverage a mask is kept with as its state, and keeps nothing for a sequence it does not hold', () => {
    const { memory, masks } = registry();
    const mask = softMask('Luminosity');
    const values = coverage([12, 200, 7], 31);
    masks.hold(4, mask, 259);
    masks.keep(5, coverage([1], 2));
    expect(masks.stateOf(mask)).toStrictEqual({ kind: 'building' });
    masks.keep(4, values);
    expect({ state: masks.stateOf(mask), used: memory.usedBytes, size: masks.size }).toStrictEqual({
      state: { kind: 'built', coverage: values },
      used: 259,
      size: 1,
    });
  });

  it('releases what a mask that fails holds, and keeps it as failed with its reason until it is dropped', () => {
    const { memory, masks } = registry();
    const held = softMask('Alpha');
    const never = softMask('Alpha');
    masks.hold(6, held, 410);
    masks.hold(7, softMask('Alpha'), 90);
    masks.fail(6, held, 'max-render-bytes');
    // A mask that fails before anything is held, as one refused at its begin, holds nothing either.
    masks.fail(8, never, undefined);
    expect({ used: memory.usedBytes, size: masks.size, held: masks.stateOf(held), never: masks.stateOf(never) }).toStrictEqual({
      used: 90,
      size: 3,
      held: { kind: 'failed', reason: 'max-render-bytes' },
      never: { kind: 'failed', reason: undefined },
    });
    masks.drop(6);
    expect({ used: memory.usedBytes, size: masks.size, held: masks.stateOf(held) }).toStrictEqual({ used: 90, size: 2, held: undefined });
  });

  it('releases and forgets the mask a drop names, leaving the others, and does nothing for a sequence it does not hold', () => {
    const { memory, masks } = registry();
    const dropped = softMask('Alpha');
    const kept = softMask('Luminosity');
    masks.hold(9, dropped, 120);
    masks.hold(10, kept, 340);
    masks.keep(10, coverage([5], 6));
    masks.drop(11);
    expect({ used: memory.usedBytes, size: masks.size }).toStrictEqual({ used: 460, size: 2 });
    masks.drop(9);
    expect({ used: memory.usedBytes, size: masks.size, dropped: masks.stateOf(dropped), kept: masks.stateOf(kept) }).toStrictEqual({
      used: 340,
      size: 1,
      dropped: undefined,
      kept: { kind: 'built', coverage: coverage([5], 6) },
    });
    masks.drop(9);
    expect({ used: memory.usedBytes, size: masks.size }).toStrictEqual({ used: 340, size: 1 });
  });

  it('releases and forgets every mask at once', () => {
    const { memory, masks } = registry();
    const all = [softMask('Alpha'), softMask('Luminosity'), softMask('Alpha')] as const;
    masks.hold(12, all[0], 100);
    masks.hold(13, all[1], 200);
    masks.keep(13, coverage([9], 0));
    masks.hold(14, all[2], 300);
    masks.hold(15, softMask('Alpha'), 400);
    masks.fail(14, all[2], undefined);
    masks.release();
    expect({ used: memory.usedBytes, size: masks.size, states: all.map(mask => masks.stateOf(mask)) }).toStrictEqual({
      used: 0,
      size: 0,
      states: [undefined, undefined, undefined],
    });
  });

  it('follows the latest begin of a mask object begun twice, and forgets it only once that begin is dropped', () => {
    const { memory, masks } = registry();
    const mask = softMask('Luminosity');
    const later = coverage([70, 80], 90);
    masks.hold(15, mask, 150);
    masks.keep(15, coverage([10], 20));
    masks.hold(16, mask, 250);
    masks.keep(16, later);
    expect({ used: memory.usedBytes, size: masks.size, state: masks.stateOf(mask) }).toStrictEqual({
      used: 400,
      size: 2,
      state: { kind: 'built', coverage: later },
    });
    masks.drop(15);
    expect({ used: memory.usedBytes, size: masks.size, state: masks.stateOf(mask) }).toStrictEqual({
      used: 250,
      size: 1,
      state: { kind: 'built', coverage: later },
    });
    masks.drop(16);
    expect({ used: memory.usedBytes, size: masks.size, state: masks.stateOf(mask) }).toStrictEqual({ used: 0, size: 0, state: undefined });
  });
});

const form = (number: number, dictionary: string, content: string, box: string): TestObject => ({
  number,
  body: streamBody(`/Type/XObject/Subtype/Form/BBox[${box}]${dictionary}`, content),
});

interface Spec {
  readonly content: string;
  readonly resources: string;
  readonly objects: ReadonlyArray<TestObject>;
  readonly box: string;
}

const documentOf = ({ content, resources, objects, box }: Spec) =>
  loadDocument(textPdfBytes({ pages: [{ content, resources, entries: `/CropBox[${box}]` }], objects }));

const render = (spec: Spec, options: RenderPageOptions = {}): RenderedPage => renderPage(documentOf(spec), 0, { size: PPI_72, ...options });

// The page's rows, top to bottom, each as its pixels' bytes.
const rowsOf = (page: RenderedPage): Array<Array<number>> =>
  Array.from({ length: page.height }, (_, index) => Array.from(page.rgba.subarray(index * page.width * 4, (index + 1) * page.width * 4)));

// A row of runs, each a count of pixels in one colour.
const across = (...runs: ReadonlyArray<readonly [count: number, pixel: Pixel]>): Array<number> =>
  runs.flatMap(([count, pixel]) => Array.from({ length: count }, () => pixel).flat());

// Opaque red over white through coverage 255 multiplied by mask value m: ⌊(255 m + 127) / 255⌋ = m, so green and blue are 255 × (65,025 − 255 m) / 65,025 = 255 − m.
const redAt = (m: number): Pixel => [255, 255 - m, 255 - m, 255];

const WHITE: Pixel = [255, 255, 255, 255];
const BLUE: Pixel = [0, 0, 255, 255];

// The transfer function 1 − x, whose table maps k to 255 − k.
const INVERTED = '<</FunctionType 2/Domain[0 1]/C0[1]/C1[0]/N 1>>';

// The page is 10 by 6 points, one pixel a point, device row r covering y 5 − r to 6 − r, and the mask's group has the BBox [1 2 5 5]: columns 1 to 4 of rows 1 to 3. Its content paints grey 0.2 over y 0 to 3, which the BBox cuts to columns 1 to 4 of row 3, and grey 0.4 over columns 1 and 2 from y 3 to 6, which it cuts to rows 1 and 2; columns 3 and 4 of rows 1 and 2 keep the backdrop.
// ISO 32000-1:2008, 11.6.5.2: inside the BBox the mask is the transfer function of the luminosity of the group drawn over the backdrop BC; outside it, the transfer function of the backdrop's luminosity.
// In DeviceGray grey g is the sRGB byte round(255 g) in each component, whose luminosity is itself: 0.2 is 51, 0.4 is 102 and BC 0.7 is round(178.5) = 179.
const luminosity = (tr: string): Spec => ({
  content: '/Sm gs 1 0 0 rg 0 0 10 6 re f',
  resources: `/ExtGState<</Sm<</SMask<</S/Luminosity/G 101 0 R/BC[0.7]${tr}>>>>>>`,
  objects: [form(101, '/Group<</S/Transparency/CS/DeviceGray>>', '0.2 g 0 0 10 3 re f 0.4 g 1 3 2 3 re f', '1 2 5 5')],
  box: '0 0 10 6',
});

describe('the value of a soft mask outside its group', () => {
  it('is the luminosity of the backdrop BC outside the BBox of a luminosity mask whose transfer function is the identity', () => {
    const page = render(luminosity(''));
    const outside = redAt(179);
    expect({ rows: rowsOf(page), warnings: page.warnings }).toStrictEqual({
      rows: [
        across([10, outside]),
        across([1, outside], [2, redAt(102)], [7, outside]),
        across([1, outside], [2, redAt(102)], [7, outside]),
        across([1, outside], [4, redAt(51)], [5, outside]),
        across([10, outside]),
        across([10, outside]),
      ],
      warnings: [],
    });
  });

  it('is the transfer function of the luminosity of BC outside the BBox of a luminosity mask, 255 − 179 = 76 for 1 − x', () => {
    const page = render(luminosity(`/TR ${INVERTED}`));
    const outside = redAt(76);
    expect({ rows: rowsOf(page), warnings: page.warnings }).toStrictEqual({
      rows: [
        across([10, outside]),
        across([1, outside], [2, redAt(153)], [7, outside]),
        across([1, outside], [2, redAt(153)], [7, outside]),
        across([1, outside], [4, redAt(204)], [5, outside]),
        across([10, outside]),
        across([10, outside]),
      ],
      warnings: [],
    });
  });

  it('is the transfer function of 0 outside the BBox of an alpha mask, so that under 1 − x the paint shows whole there', () => {
    // The group paints opaque black over y 0 to 3, cut to columns 1 to 4 of row 3, and then black at ca 0.4, alpha round(0.4 × 255) = 102, over columns 1 and 2 of rows 1 and 2. Inside the BBox an alpha a gives 255 − a: 0 under the opaque black, which hides the red, 153 under the black at 0.4, and 255 where nothing was painted; outside it, 255 − 0 = 255.
    const page = render({
      content: '/Sm gs 1 0 0 rg 0 0 10 6 re f',
      resources: `/ExtGState<</Sm<</SMask<</S/Alpha/G 101 0 R/TR ${INVERTED}>>>>>>`,
      objects: [form(101, '/Group<</S/Transparency>>/Resources<</ExtGState<</Light<</ca 0.4>>>>>>', '0 g 0 0 10 3 re f /Light gs 1 3 2 3 re f', '1 2 5 5')],
      box: '0 0 10 6',
    });
    const red = redAt(255);
    expect({ rows: rowsOf(page), warnings: page.warnings }).toStrictEqual({
      rows: [
        across([10, red]),
        across([1, red], [2, redAt(153)], [7, red]),
        across([1, red], [2, redAt(153)], [7, red]),
        across([1, red], [4, WHITE], [5, red]),
        across([10, red]),
        across([10, red]),
      ],
      warnings: [],
    });
  });
});

describe('the backdrop of a luminosity mask', () => {
  it('converts a DeviceCMYK backdrop with K below 0 as K 0, without calibration', () => {
    // ISO 32000-1:2008, 11.5.3, NOTE 3: in DeviceCMYK the group's colour is ((1 − C)(1 − K), (1 − M)(1 − K), (1 − Y)(1 − K)), each component clamped to 0 to 1 first. BC 0.5 0 0 −0.5 is read with K 0: red (1 − 0.5) × 1 = 0.5 is the byte round(127.5) = 128, green and blue 255, whose luminosity is ⌊(30 × 128 + 59 × 255 + 11 × 255 + 50) / 100⌋ = ⌊21,740 / 100⌋ = 217.
    // Read with K −0.5, red would be 0.5 × 1.5 = 0.75, the byte 191, and the luminosity ⌊23,630 / 100⌋ = 236. The group paints nothing, so the mask is the backdrop's luminosity inside its BBox, the whole page, as it is outside.
    const page = render({
      content: '/Sm gs 1 0 0 rg 0 0 6 1 re f',
      resources: '/ExtGState<</Sm<</SMask<</S/Luminosity/G 101 0 R/BC[0.5 0 0 -0.5]>>>>>>',
      objects: [form(101, '/Group<</S/Transparency/CS/DeviceCMYK>>', '', '0 0 6 1')],
      box: '0 0 6 1',
    });
    expect({ rows: rowsOf(page), warnings: page.warnings }).toStrictEqual({ rows: [across([6, redAt(217)])], warnings: [] });
  });

  it('keeps the red and blue of the backdrop apart, inside the BBox where the group paints nothing and outside it alike', () => {
    // ISO 32000-1:2008, 11.6.5.2. BC 0.2 0.4 0.9 in DeviceRGB is the sRGB bytes 51, 102 and round(229.5) = 230, whose luminosity is ⌊(30 × 51 + 59 × 102 + 11 × 230 + 50) / 100⌋ = ⌊10,128 / 100⌋ = 101; with red and blue exchanged it would be ⌊13,529 / 100⌋ = 135.
    // The BBox [1 0 4 1] holds columns 1 to 3, and the group paints white, luminosity 255, over column 1 alone: columns 2 and 3 keep the backdrop the group starts from, and columns 0, 4 and 5 take the value outside the BBox, which is computed from BC apart from that buffer.
    const page = render({
      content: '/Sm gs 1 0 0 rg 0 0 6 1 re f',
      resources: '/ExtGState<</Sm<</SMask<</S/Luminosity/G 101 0 R/BC[0.2 0.4 0.9]>>>>>>',
      objects: [form(101, '/Group<</S/Transparency/CS/DeviceRGB>>', '1 1 1 rg 1 0 1 1 re f', '1 0 4 1')],
      box: '0 0 6 1',
    });
    expect({ rows: rowsOf(page), warnings: page.warnings }).toStrictEqual({
      rows: [across([1, redAt(101)], [1, redAt(255)], [4, redAt(101)])],
      warnings: [],
    });
  });
});

// A luminosity mask's group over a page 6 by 1 points that paints grey 0.6, whose luminosity is 153, over the whole page, so that red under the mask is drawn at 153 of 255.
const greyMask = (number: number): TestObject => form(number, '/Group<</S/Transparency/CS/DeviceGray>>', '0.6 g 0 0 6 1 re f', '0 0 6 1');

const maskWarning = (group: string) => ({
  kind: 'transparency-approximated',
  detail: `a soft mask is not applied, and the paints under the mask whose group is ${group} are drawn unmasked`,
  reason: 'max-render-bytes',
});

describe('the box a soft mask is built over', () => {
  // A mask's frame over p pixels is granted with 4p + 1,024 for its buffer and record, p + 1,024 for the mask it is kept in, and 9p + 1,288 for a rectangle filled over it free: 14p + 3,336.
  // While the mask's group fills its rectangle, the frame and kept mask are held with the most that fill holds, 1,288: its path of 4 points and 5 verbs, 4 × 80 + 5 × 72 = 680, its flattened subpath, 320, and the three points it keeps, 3 × 96.
  describe('cut to the clip in force at its gs', () => {
    // The clip `0 0 2 1 re W n` in force at the gs leaves columns 0 and 1, inside the page and the mask group's BBox, both 6 pixels: the mask is built over 2 pixels, 14 × 2 + 3,336 = 3,364, where over the BBox it would need 14 × 6 + 3,336 = 3,420.
    const clipped: Spec = {
      content: 'q 0 0 2 1 re W n /Sm gs 1 0 0 rg 0 0 6 1 re f Q',
      resources: '/ExtGState<</Sm<</SMask<</S/Luminosity/G 101 0 R>>>>>>',
      objects: [greyMask(101)],
      box: '0 0 6 1',
    };

    it('builds the mask at 3,364 bytes, holding its frame, its kept bytes and its group fill at most', () => {
      const scene = observed(clipped, { maxRenderBytes: 3364 });
      const page = scene.call();
      // 4 × 2 + 1,024 + 2 + 1,024 + 1,288 = 3,346.
      expect({ rows: rowsOf(page), warnings: page.warnings, peak: scene.peak(), used: scene.used() }).toStrictEqual({
        rows: [across([2, redAt(153)], [4, WHITE])],
        warnings: [],
        peak: [3346],
        used: [0],
      });
    });

    it('draws the red unmasked one byte under, holding only the fill of the red', () => {
      const scene = observed(clipped, { maxRenderBytes: 3363 });
      const page = scene.call();
      expect({ rows: rowsOf(page), warnings: page.warnings, peak: scene.peak(), used: scene.used() }).toStrictEqual({
        rows: [across([2, redAt(255)], [4, WHITE])],
        warnings: [maskWarning('101 0 R')],
        peak: [1288],
        used: [0],
      });
    });
  });

  describe('cut to the buffer of the group it is set in', () => {
    // An alpha mask whose group paints columns 0 and 1 of its BBox [0 0 2 1] is 0 outside them, so the group drawn under it gets a buffer of those 2 pixels alone, 4 × 2 + 1,024 = 1,032 bytes, beside the alpha mask kept in 2 + 1,024 = 1,026 (ISO 32000-1:2008, 11.6.5.2).
    // Inside that group a luminosity mask is set under the clip `0 0 6 1 re W n` and over a BBox of 6 pixels each: it is built over the group's 2 pixels, granted with 14 × 2 + 3,336 = 3,364 free beside the 1,026 + 1,032 held, 5,422 in all, where over 6 pixels it would need 3,420 free, 5,478 in all.
    const nested: Spec = {
      content: '/A gs /G Do',
      resources: '/XObject<</G 102 0 R>>/ExtGState<</A<</SMask<</S/Alpha/G 101 0 R>>>>>>',
      objects: [
        form(101, '/Group<</S/Transparency>>', '0 0 2 1 re f', '0 0 2 1'),
        form(
          102,
          '/Group<</S/Transparency>>/Resources<</ExtGState<</L<</SMask<</S/Luminosity/G 103 0 R>>>>>>>>',
          '0 0 6 1 re W n /L gs 1 0 0 rg 0 0 6 1 re f',
          '0 0 6 1',
        ),
        greyMask(103),
      ],
      box: '0 0 6 1',
    };

    it('builds the inner mask at 5,422 bytes, holding both masks, the buffer and the inner group fill at most', () => {
      const scene = observed(nested, { maxRenderBytes: 5422 });
      const page = scene.call();
      // The red is drawn into the group's buffer at 153 of 255, and the buffer composited back through the alpha mask, 255 in columns 0 and 1. The most held is 1,026 + 1,032 + 4 × 2 + 1,024 + 2 + 1,024 + 1,288 = 5,404.
      expect({ rows: rowsOf(page), warnings: page.warnings, peak: scene.peak(), used: scene.used() }).toStrictEqual({
        rows: [across([2, redAt(153)], [4, WHITE])],
        warnings: [],
        peak: [5404],
        used: [0],
      });
    });

    it('draws the red under the inner mask unmasked one byte under, the outer mask still applied', () => {
      const scene = observed(nested, { maxRenderBytes: 5421 });
      const page = scene.call();
      // The most held is the alpha mask and its group's fill, or the buffer beside the alpha mask and the red's fill: 1,026 + 1,032 + 1,288 = 3,346.
      expect({ rows: rowsOf(page), warnings: page.warnings, peak: scene.peak(), used: scene.used() }).toStrictEqual({
        rows: [across([2, redAt(255)], [4, WHITE])],
        warnings: [maskWarning('103 0 R')],
        peak: [3346],
        used: [0],
      });
    });
  });
});

// A page 50 by 20 points, 1,000 pixels at 72 pixels an inch, whose luminosity mask's group paints grey 0.6 over the whole page, and under which red is painted over the whole page; after Q restores a state without the mask, blue is painted over columns 0 to 9.
const FULL_PAGE: Spec = {
  content: 'q /Sm gs 1 0 0 rg 0 0 50 20 re f Q 0 0 1 rg 0 0 10 20 re f',
  resources: '/ExtGState<</Sm<</SMask<</S/Luminosity/G 101 0 R>>>>>>',
  objects: [form(101, '/Group<</S/Transparency/CS/DeviceGray>>', '0.6 g 0 0 50 20 re f', '0 0 50 20')],
  box: '0 0 50 20',
};

// Renders `spec` and gives the call's render memory, read after the call, which is also after it throws.
const observed = (spec: Spec, options: RenderPageOptions) => {
  const document = documentOf(spec);
  const memories: Array<RenderMemory> = [];
  const call = (): RenderedPage =>
    renderPageObserved(document, 0, { size: PPI_72, ...options }, memory => {
      memories.push(memory);
    });
  return { call, used: (): Array<number> => memories.map(memory => memory.usedBytes), peak: (): Array<number> => memories.map(memory => memory.peakBytes) };
};

describe('the render bytes a soft mask is granted', () => {
  // The mask's box is the page, 1,000 pixels. Its frame is granted only with 4 × 1,000 + 1,024 free for its buffer and record, 1,000 + 1,024 for the byte a pixel and the record it is kept in, and 9 × 1,000 + 1,288 for a rectangle filled over the whole box: 14 × 1,000 + 1,024 + 1,024 + 1,288 = 17,336. Nothing else is reserved when it begins, since the page has no clip and the mask's BBox clip is a rectangle, which holds no mask.
  // Grey 0.6 is the byte 153 and its luminosity 153, so the red is drawn at 153 of 255: green and blue 255 − 153 = 102.
  const GRANTED = 17_336;

  it('builds the mask at the least maxRenderBytes that grants its frame, and gives back every byte', () => {
    const scene = observed(FULL_PAGE, { maxRenderBytes: GRANTED });
    const page = scene.call();
    expect({ rows: rowsOf(page), warnings: page.warnings, used: scene.used() }).toStrictEqual({
      rows: Array.from({ length: 20 }, () => across([10, BLUE], [40, redAt(153)])),
      warnings: [],
      used: [0],
    });
  });

  it('draws the paints under the mask unmasked one byte under, with one warning naming the limit, and draws on after it', () => {
    const scene = observed(FULL_PAGE, { maxRenderBytes: GRANTED - 1 });
    const page = scene.call();
    expect({ rows: rowsOf(page), warnings: page.warnings, used: scene.used() }).toStrictEqual({
      rows: Array.from({ length: 20 }, () => across([10, BLUE], [40, redAt(255)])),
      warnings: [
        {
          kind: 'transparency-approximated',
          detail: 'a soft mask is not applied, and the paints under the mask whose group is 101 0 R are drawn unmasked',
          reason: 'max-render-bytes',
        },
      ],
      used: [0],
    });
  });
});

// The page executes q, gs, rg, re, f, Q, rg, re and f, and the mask's group, drawn at the gs, 0.6 g, re and f: 12 operations.
const throwsAt = (maxOperations: number) => {
  const scene = observed(FULL_PAGE, { maxOperations });
  expect(scene.call).toThrow(ResourceLimitError);
  expect(scene.call).toThrow(expect.objectContaining({ reason: 'max-operations' }));
  return { used: scene.used(), peak: scene.peak() };
};

describe('the render bytes a mask kept over an empty box holds', () => {
  // The mask's group lies wholly off the page, so no frame is built and the mask is kept at once, its record reserved at 1,024 bytes beside no bytes a pixel, and nothing is painted under it.
  const OFF_PAGE: Spec = {
    content: 'q /Sm gs Q',
    resources: '/ExtGState<</Sm<</SMask<</S/Luminosity/G 101 0 R>>>>>>',
    objects: [form(101, '/Group<</S/Transparency/CS/DeviceGray>>', '0.6 g -30 -30 10 10 re f', '-30 -30 -10 -10')],
    box: '0 0 50 20',
  };

  // What two renders of OFF_PAGE drawing `content` charge, one after the other on one document.
  const charges = (content: string): Array<number> => {
    const document = documentOf({ ...OFF_PAGE, content });
    return [0, 1].map(() => {
      const budget = createBudget([document]);
      budget.run(() => renderPage(document, 0, { size: PPI_72 }));
      return budget.processedBytes.spent;
    });
  };

  it('reserves 1,024 bytes for the record, granted at exactly that and gives them back at its Q', () => {
    const scene = observed(OFF_PAGE, { maxRenderBytes: 1024 });
    const page = scene.call();
    expect({ peak: scene.peak(), used: scene.used(), warnings: page.warnings }).toStrictEqual({ peak: [1024], used: [0], warnings: [] });
  });

  it('holds nothing for the record one byte under, the mask failing with nothing under it to warn of it', () => {
    // The mask group's BBox clip, a rectangle path of 4 points and 5 verbs, holds 4 × 80 + 5 × 72 = 680 bytes while it is looked up, before the record is asked for and refused; the mask fails, and since nothing is painted under it, no warning names it.
    const scene = observed(OFF_PAGE, { maxRenderBytes: 1023 });
    const page = scene.call();
    expect({ rows: rowsOf(page), peak: scene.peak(), used: scene.used(), warnings: page.warnings }).toStrictEqual({
      rows: Array.from({ length: 20 }, () => across([50, WHITE])),
      peak: [680],
      used: [0],
      warnings: [],
    });
  });

  it('charges for the gs that sets it its frame, the mask kept and what its group reads', () => {
    // The page without the gs pads its content with spaces to the same length. On a second render, which reads no object again, the gs costs 256 bytes for the mask's frame, 256 for the mask kept, 24 for decoding the group's content, 544 for keeping its BBox clip and 64 for recording each of its two rectangles, the BBox and the one it fills: 1,208. A first render reads the group's object as well, for 2,557 bytes more.
    const [masked, plain] = [charges('q /Sm gs Q'), charges('q        Q')];
    expect(masked.map((charged, index) => charged - (plain[index] ?? 0))).toStrictEqual([3765, 1208]);
  });
});

describe('the render bytes a soft mask holds once the call ends', () => {
  it('holds nothing after a call whose mask is built, kept and dropped, at the maxOperations of its 12 operations, one more than ends it', () => {
    expect(throwsAt(11).used).toStrictEqual([0, 0]);
    const scene = observed(FULL_PAGE, { maxOperations: 12 });
    const page = scene.call();
    expect({ rows: rowsOf(page), used: scene.used() }).toStrictEqual({
      rows: Array.from({ length: 20 }, () => across([10, BLUE], [40, redAt(153)])),
      used: [0],
    });
  });

  it('holds nothing after a limit ends the page while the mask group is drawn', () => {
    // The third operation is the group's 0.6 g or re, whichever order the gs and the group are counted in. The mask's frame, 4 × 1,000 + 1,024 bytes, and its kept bytes, 1,000 + 1,024, are held then, and the group's fill has held nothing yet: the most held is 7,048.
    expect(throwsAt(2)).toStrictEqual({ used: [0, 0], peak: [7048, 7048] });
  });

  // The call, the first on the document, has charged 3,113 bytes when the mask begins. It charges 256 for the mask's frame before anything is reserved; 250 for the 1,000 pixels the frame fills, after the frame has reserved its buffer and record, 4 × 1,000 + 1,024 bytes, beside the 1,000 + 1,024 the mask is kept in, 7,048 held; and then 544 as the mask's group keeps its BBox clip, with nothing more held.
  // So from 3,369 to 3,618 bytes it runs out as the mask's frame is set up, having charged 3,619 with the bytes it was refused; one byte under, it runs out at the frame's 256 bytes, holding nothing, and one byte over at the clip, having charged 4,163.
  it.each([
    [3368, 3369, 0],
    [3369, 3619, 7048],
    [3618, 3619, 7048],
    [3619, 4163, 7048],
  ])('holds nothing after the processed bytes run out at %i, charging %i with most held %i', (maxProcessedBytes, charged, peak) => {
    const document = documentOf(FULL_PAGE);
    const budget = createBudget([document]);
    const memories: Array<RenderMemory> = [];
    let thrown: unknown;
    try {
      budget.run(() =>
        renderPageObserved(document, 0, { size: PPI_72, maxProcessedBytes }, memory => {
          memories.push(memory);
        }),
      );
    } catch (error: unknown) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(ResourceLimitError);
    expect(thrown).toStrictEqual(expect.objectContaining({ reason: 'max-processed-bytes' }));
    expect({
      charged: budget.processedBytes.spent,
      used: memories.map(memory => memory.usedBytes),
      peak: memories.map(memory => memory.peakBytes),
    }).toStrictEqual({
      charged,
      used: [0],
      peak: [peak],
    });
  });

  it('holds nothing after a limit ends the page while the mask is kept and not yet dropped', () => {
    // The eighth operation is the f under the mask, after the mask's group has ended and before Q drops the mask; the most held, while the group's fill was drawn, is what a whole call holds at most.
    const whole = observed(FULL_PAGE, {});
    whole.call();
    const [peak] = whole.peak();
    expect(throwsAt(7)).toStrictEqual({ used: [0, 0], peak: [peak, peak] });
  });
});

describe('masks set and restored in turn', () => {
  // Ten times, q sets an alpha mask whose group fills columns 0 to 9 of the 20 by 12 page, blue is filled over the page through it and Q restores the state without it. Each mask is dropped at its Q, so the masks held at once stay one, within the 6,696 bytes maxRenderBytes allows, which are 14 × 240 + 1,024 + 1,024 + 1,288 for the frame and kept bytes of one mask over the page's 240 pixels, so that a second mask held beside the first would not be granted, and every one of them is built.
  it('builds each mask within the render bytes the one before it gave back at its Q', () => {
    const document = documentOf({
      content: 'q /M gs 0 0 1 rg 0 0 20 12 re f Q '.repeat(10),
      resources: '/ExtGState<</M<</SMask<</S/Alpha/G 101 0 R>>>>>>',
      objects: [form(101, '/Group<</S/Transparency>>', '0 0 10 12 re f', '0 0 20 12')],
      box: '0 0 20 12',
    });
    const budget = createBudget([document]);
    const page = budget.run(() => renderPage(document, 0, { size: PPI_72, maxRenderBytes: 6696 }));
    expect({ rows: rowsOf(page), warnings: page.warnings, charged: budget.processedBytes.spent }).toStrictEqual({
      rows: Array.from({ length: 12 }, () => across([10, BLUE], [10, WHITE])),
      warnings: [],
      charged: 20_722,
    });
  });

  it('draws the paints unmasked one byte under what the first mask needs, with one warning naming the limit', () => {
    const document = documentOf({
      content: 'q /M gs 0 0 1 rg 0 0 20 12 re f Q '.repeat(10),
      resources: '/ExtGState<</M<</SMask<</S/Alpha/G 101 0 R>>>>>>',
      objects: [form(101, '/Group<</S/Transparency>>', '0 0 10 12 re f', '0 0 20 12')],
      box: '0 0 20 12',
    });
    const page = renderPage(document, 0, { size: PPI_72, maxRenderBytes: 6695 });
    expect({ rows: rowsOf(page), reasons: page.warnings.map(({ reason }) => reason) }).toStrictEqual({
      rows: Array.from({ length: 12 }, () => across([20, BLUE])),
      reasons: ['max-render-bytes'],
    });
  });
});

// C's contour runs between (0, 0) and (300, 0) in 12,000 quadratic arches whose off-curve point is (150, 600), drawn back over each other, so the glyph encloses no area; A is a box 300 by 200 units, 4 flattened segments, and B a contour of 3 points on one line, 3 flattened segments.
const ARCHES = Array.from({ length: 12_000 }, (_, index): ReadonlyArray<readonly [number, number, boolean]> => [
  [index % 2 === 0 ? 0 : 300, 0, true],
  [150, 600, false],
]).flat();

const PROGRAM = syntheticTrueType({
  name: 'Clip',
  unitsPerEm: 1000,
  glyphs: [
    { advance: 500 },
    { advance: 300, box: [0, 0, 300, 200] },
    {
      advance: 300,
      box: [0, 100, 300, 100],
      contours: [
        [
          [0, 100, true],
          [300, 100, true],
          [150, 100, true],
        ],
      ],
    },
    { advance: 300, box: [0, 0, 300, 300], contours: [ARCHES] },
  ],
  characters: [
    [0x41, 1],
    [0x42, 2],
    [0x43, 3],
  ],
});

const FONT_OBJECTS: ReadonlyArray<TestObject> = [
  {
    number: 100,
    body: '<</Type/Font/Subtype/TrueType/BaseFont/Clip/Encoding/WinAnsiEncoding/FirstChar 65/LastChar 67/Widths[300 300 300]/FontDescriptor 102 0 R>>',
  },
  { number: 102, body: '<</Type/FontDescriptor/FontName/Clip/Flags 32/Ascent 800/Descent -200/FontFile2 103 0 R>>' },
  { number: 103, body: streamBody('', latin1Text(PROGRAM)) },
];

describe('a text clip built glyph by glyph around a soft mask', () => {
  // On a 16 by 8 page at 10 points an A is 3 by 2 pixels: A1 at (0.5, 0.5) cuts its edge pixels in half and its corners in quarters, and A2 at (10.5, 0.5) is the same box 10 pixels right; 3 Bs and 16,380 As stacked on whole pixels at (6, 5), each advance cancelled by −3 of character spacing, bring the glyphs to 4 + 9 + 65,520 + 4 = 65,537 segments, one past the 65,536 one path holds, so the clip is built glyph by glyph.
  // Blue is filled under the clip over columns 0 to 7, then the gs sets a luminosity mask whose group, drawn from the initial clip and its own BBox, paints white: the mask is 255 everywhere, and the clip chain leaves the text clip while the group is drawn. Blue is then filled under the text clip over columns 8 to 15, which builds the text clip again.
  const LEGEND: ReadonlyMap<string, string> = new Map([
    ['255,255,255,255', '.'],
    ['0,0,255,255', 'B'],
    // Blue at half coverage, 128, over white: 255 − 128 = 127.
    ['127,127,255,255', 'h'],
    // Blue at a quarter, 64: 255 − 64 = 191.
    ['191,191,255,255', 'q'],
  ]);

  const symbols = (page: RenderedPage): Array<string> =>
    Array.from({ length: page.height }, (_, y) =>
      Array.from({ length: page.width }, (_, x) => {
        const pixel = [...page.rgba.subarray((y * page.width + x) * 4, (y * page.width + x) * 4 + 4)].join();
        return LEGEND.get(pixel) ?? `[${pixel}]`;
      }).join(''),
    );

  it('reports the clip once when the paint after the mask builds it again', () => {
    const clip = `BT /F1 10 Tf 7 Tr 1 0 0 1 0.5 0.5 Tm (A) Tj 1 0 0 1 6 5 Tm -3 Tc (BBB${'A'.repeat(16_380)}) Tj 0 Tc 1 0 0 1 10.5 0.5 Tm (A) Tj ET`;
    const page = render({
      content: `${clip} 0 0 1 rg 0 0 8 8 re f /Sm gs 8 0 8 8 re f`,
      resources: '/Font<</F1 100 0 R>>/ExtGState<</Sm<</SMask<</S/Luminosity/G 101 0 R>>>>>>',
      objects: [...FONT_OBJECTS, form(101, '/Group<</S/Transparency/CS/DeviceGray>>', '1 g 0 0 16 8 re f', '0 0 16 8')],
      box: '0 0 16 8',
    });
    expect({ warnings: page.warnings, rows: symbols(page) }).toStrictEqual({
      warnings: [
        {
          kind: 'clip-approximated',
          detail:
            'text clip number 1 built glyph by glyph on the page: its 16385 glyphs flatten to more than 65536 segments together, so glyphs sharing a pixel can leave a seam or cover it more than their area, and opposite windings do not cancel',
          reason: 'render-path-segments',
        },
      ],
      rows: [
        '................',
        '......BBB.......',
        '......BBB.......',
        '................',
        '................',
        'qhhq......qhhq..',
        'hBBh......hBBh..',
        'qhhq......qhhq..',
      ],
    });
  });
});
