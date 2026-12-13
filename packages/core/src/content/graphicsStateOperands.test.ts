import type { LoadedDocument } from '../document/loadDocument.ts';
import type { TestObject } from '../testing/pdfBuilder.ts';

import { describe, expect, it, vi } from 'vitest';

import { loadDocument } from '../document/loadDocument.ts';
import { ParseError } from '../error/parseError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { listColorants } from '../inspect/colorants/listColorants.ts';
import { listFonts } from '../inspect/fonts/listFonts.ts';
import { walkPaints } from '../inspect/paints/walkPaints.ts';
import { extractText } from '../inspect/text/extractText.ts';
import { renderPage } from '../render/renderPage.ts';
import { inOperation } from '../testing/inOperation.ts';
import { streamBody } from '../testing/pdfBuilder.ts';
import { textPdf, textPdfBytes } from '../testing/textPdf.ts';

import { GraphicsStateOperands } from './graphicsStateOperands.ts';
import { interpretPage } from './interpreter.ts';

const tints = (count: number, operator = 'sc'): string => `${'1 '.repeat(count)}${operator} `;
const dash = (count: number): string => `[${'2 '.repeat(count)}] 0 d `;
// Four arrays of 16,379 values hold 65,516, which leaves room for one array of 20 values below the bound and none of 21.
const LONG = 16_379;
const ROOM = 20;
const four = [tints(LONG), tints(LONG, 'scn'), tints(LONG, 'SC'), tints(LONG, 'SCN')].join('q ');
const saved = `q ${four}q `;
const unsaved = 'Q Q Q Q Q ';
const red = '1 0 0 rg 0 0 1 1 re f';
const reason = 'graphics-state-operands';

const page = (content: string, resources = '', objects: ReadonlyArray<TestObject> = []): LoadedDocument =>
  loadDocument(textPdfBytes({ pages: [{ content, resources, mediaBox: '0 0 1 1' }], objects }));

const render = (document: LoadedDocument) => renderPage(document, 0, { size: { kind: 'resolution', pixelsPerInch: 72 } });
const pixel = { width: 1, height: 1, pageWidth: 1, pageHeight: 1, rgba: new Uint8ClampedArray([255, 0, 0, 255]), warnings: [] };

const refused = (run: () => void): void => {
  let refusal: unknown;
  try {
    run();
  } catch (error: unknown) {
    refusal = error;
  }
  expect(refusal).toBeInstanceOf(ResourceLimitError);
  expect(refusal).toMatchObject({ reason });
};

// Builds arrays through a counter, so a test can tell an array refused before it is built from one built and then refused.
const counted = () => {
  let created = 0;
  return {
    create: (length: number) => (): ReadonlyArray<number> => {
      created++;
      return Array.from({ length }, () => 1);
    },
    created: () => created,
  };
};

// A counter holding three arrays of 16,384 values and one of `last`.
const filled = (last: number) => {
  const operands = new GraphicsStateOperands();
  const { create, created } = counted();
  for (const length of [16_384, 16_384, 16_384, last]) {
    operands.replace(undefined, length, create(length));
  }
  return { operands, create, created };
};

describe('GraphicsStateOperands', () => {
  it('keeps 65,536 values and refuses the 65,537th before creating its array', () => {
    const atBound = filled(16_379);
    atBound.operands.replace(undefined, 5, atBound.create(5));
    expect(atBound.created()).toBe(5);
    const pastBound = filled(16_380);
    refused(() => pastBound.operands.replace(undefined, 5, pastBound.create(5)));
    expect(pastBound.created()).toBe(4);
  });

  it('credits a replaced array only when no other state holds it', () => {
    const operands = new GraphicsStateOperands();
    const { create, created } = counted();
    const held = [0, 1, 2].map(() => operands.replace(undefined, 16_384, create(16_384)));
    const last = operands.replace(undefined, 16_384, create(16_384));
    const replacement = operands.replace(last, 16_384, create(16_384));
    operands.retain(replacement);
    refused(() => operands.replace(replacement, 5, create(5)));
    expect(created()).toBe(5);
    operands.release(replacement);
    operands.replace(replacement, 16_384, create(16_384));
    for (const array of held) {
      operands.release(array);
    }
    operands.replace(undefined, 49_152, create(49_152));
    expect(created()).toBe(7);
  });

  it('looks up no array of 4 values or fewer', () => {
    const operands = new GraphicsStateOperands();
    using get = vi.spyOn(WeakMap.prototype, 'get');
    using set = vi.spyOn(WeakMap.prototype, 'set');
    using remove = vi.spyOn(WeakMap.prototype, 'delete');
    const short = operands.replace(undefined, 4, () => [1, 2, 3, 4]);
    operands.retain(short);
    operands.release(short);
    operands.replace(short, 5, () => [1, 2, 3, 4, 5]);
    expect([get.mock.calls.length, set.mock.calls.length, remove.mock.calls.length]).toStrictEqual([0, 1, 0]);
  });

  it('neither counts nor credits an array of 4 values or fewer, and counts one of 5', () => {
    const operands = new GraphicsStateOperands();
    const { create } = counted();
    for (const length of [16_384, 16_384, 16_384, 16_374]) {
      operands.replace(undefined, length, create(length));
    }
    const short = [0, 4].map(length => operands.replace(undefined, length, create(length)));
    expect(short).toStrictEqual([[], [1, 1, 1, 1]]);
    for (const array of short) {
      operands.retain(array);
      operands.release(array);
      operands.release(array);
    }
    const five = operands.replace(short[1], 5, create(5));
    operands.replace(short[0], 5, create(5));
    refused(() => operands.replace(undefined, 5, create(5)));
    operands.replace(five, 4, create(4));
    operands.replace(undefined, 5, create(5));
    refused(() => operands.replace(undefined, 5, create(5)));
  });
});

const entries: ReadonlyArray<readonly [string, (document: LoadedDocument) => void]> = [
  ['renderPage', render],
  ['walkPaints', document => walkPaints(document, 0, () => undefined)],
  ['extractText', document => extractText(document, 0)],
  ['listColorants', document => listColorants(document)],
  ['listFonts', document => listFonts(document)],
];

it.each(entries)('%s accepts 65,536 live colour operands and refuses 65,537', (_, run) => {
  refused(() => {
    run(page(saved + tints(ROOM + 1) + unsaved + red));
  });
  expect(() => {
    run(page(saved + tints(ROOM) + unsaved + red));
  }).not.toThrow();
});

it('counts shared dash arrays once across saves and releases them on Q', () => {
  const hold = `q ${dash(LONG)}q ${dash(LONG)}q ${dash(LONG)}q ${dash(LONG)} ${'q '.repeat(60)}`;
  const drop = 'Q '.repeat(64);
  refused(() => render(page(hold + tints(ROOM + 1) + drop + red)));
  expect(render(page(hold + tints(ROOM) + drop + hold + tints(ROOM) + drop + red))).toStrictEqual(pixel);
});

it('replaces live dash and colour arrays on a long page without accumulating their values', () => {
  const prefix = `q ${dash(LONG)}q ${tints(LONG)}q ${tints(LONG)}q `;
  refused(() => render(page(prefix + dash(LONG) + tints(ROOM + 1) + 'Q Q Q Q ' + red)));
  const replacements = `${dash(LONG)}${tints(ROOM, 'SC')}`.repeat(8);
  expect(render(page(prefix + replacements + 'Q Q Q Q ' + red))).toStrictEqual(pixel);
});

it('counts initial DeviceN components and releases them when the colour space changes', () => {
  const resources = '/ColorSpace<</N[/DeviceN 109 0 R/DeviceGray null]>>';
  const objects = [{ number: 109, body: `[${'/Spot '.repeat(16_382)}]` }];
  const before = `q /N cs q /N CS q /N cs q /N CS q `;
  refused(() => render(page(before + tints(9) + unsaved + red, resources, objects)));
  const sequential = '/N cs /DeviceGray cs '.repeat(8);
  expect(render(page(sequential + before + tints(8) + unsaved + red, resources, objects))).toStrictEqual(pixel);
});

it.each([
  ['the lengths of a dash', dash(ROOM + 1), '', 2],
  ['the components of scn', tints(ROOM + 1, 'scn'), '', 1],
  ['the initial components of a DeviceN space', '/N cs ', `/ColorSpace<</N[/DeviceN[${'/A '.repeat(ROOM + 1)}]/DeviceGray null]>>`, 1],
])('refuses %s before building their array', (_, content, resources, value) => {
  let conversions = 0;
  const map = Array.prototype.map;
  function observed<Result>(this: Array<unknown>, mapper: (value: unknown, index: number, values: Array<unknown>) => Result, thisArg?: unknown): Array<Result> {
    const convert = map<Result>;
    const result = convert.call(this, mapper, thisArg);
    if (result.length === ROOM + 1 && result.every(item => item === value)) {
      conversions++;
    }
    return result;
  }
  const interpret = (page: string) => {
    const document = textPdf({ pages: [{ content: page, resources }] });
    using _spy = vi.spyOn(Array.prototype, 'map').mockImplementation(observed);
    return inOperation(() => interpretPage(document, 0, { draw: () => undefined }));
  };
  refused(() => interpret(saved + content));
  expect(conversions).toBe(0);
  interpret(content);
  expect(conversions).toBe(1);
});

const form = '/Type/XObject/Subtype/Form/BBox[0 0 1 1]/Resources<<>>';
const pattern = '/Type/Pattern/PatternType 1/PaintType 1/TilingType 1/BBox[0 0 1 1]/XStep 1/YStep 1/Resources<<>>';
const font =
  '<</Type/Font/Subtype/Type3/FontBBox[0 0 1 1]/FontMatrix[1 0 0 1 0 0]/CharProcs<</a 100 0 R>>/Encoding<</Differences[97/a]>>/FirstChar 97/LastChar 97/Widths[1]/Resources<<>>>>';
const nested = [
  { name: 'form', draw: '/F Do ', resources: '/XObject<</F 100 0 R>>', dictionary: form, before: '', extra: [], warnings: [] },
  {
    name: 'tiling cell',
    draw: 'q /Pattern cs /P scn 0 0 1 1 re f Q ',
    resources: '/Pattern<</P 100 0 R>>',
    dictionary: pattern,
    before: '',
    extra: [],
    warnings: [{ kind: 'pattern-approximated', detail: 'the tiling pattern /P (100 0 R) is drawn in one flat colour' }],
  },
  {
    name: 'Type 3 procedure',
    draw: 'BT /T 1 Tf (a) Tj ET ',
    resources: '/Font<</T 101 0 R>>',
    dictionary: '',
    before: '1 0 d0 ',
    extra: [{ number: 101, body: font }],
    warnings: [],
  },
  {
    name: 'soft-mask group',
    draw: 'q /M gs Q ',
    resources: '/ExtGState<</M<</SMask<</S/Alpha/G 100 0 R>>>>>>',
    dictionary: form + '/Group<</S/Transparency/CS/DeviceGray>>',
    before: '',
    extra: [],
    warnings: [],
  },
];

it.each(nested)('releases current and saved arrays at the end of a $name', ({ draw, resources, dictionary, before, extra, warnings }) => {
  const run = (content: string, child: string) => render(page(content, resources, [{ number: 100, body: streamBody(dictionary, before + child) }, ...extra]));
  const outer = `q ${tints(LONG, 'SC')} q ${tints(LONG, 'SC')} q ${tints(LONG, 'SC')} q `;
  // The first child array is saved and the next remains current when the child ends.
  const child = `${tints(LONG)}q `;
  refused(() => run(outer + draw + 'Q Q Q Q ' + red, child + tints(ROOM + 1)));
  expect(run(outer + draw + tints(LONG) + 'q ' + tints(ROOM) + unsaved + red, child + tints(ROOM))).toStrictEqual({ ...pixel, warnings });
});

it('counts no device colour and credits a replaced array only when no saved state holds it', () => {
  // At the bound a device colour is accepted; the array it replaces still counts while a saved state holds it.
  refused(() => render(page(saved + tints(ROOM) + 'q 1 0 0 rg 1 0 0 0 k ' + tints(5) + unsaved + 'Q ' + red)));
  expect(render(page(saved + tints(ROOM) + '1 0 0 rg 1 0 0 0 k ' + tints(5) + unsaved + red))).toStrictEqual(pixel);
});

// `count` saves, each keeping a distinct fill, stroke and dash of at most 4 values.
const shortSaves = (count: number): string =>
  Array.from({ length: count }, (_, index) => `q ${String(index / 100)} 0 0 1 k 0 ${String(index / 100)} 0 0 K [1 2 3 ${String(index + 1)}] 0 d `).join('');

it('holds any number of arrays of 4 values or fewer beside 65,536 counted ones', () => {
  const resources = '/XObject<</F 100 0 R>>';
  const run = (last: string) =>
    render(
      page(saved + tints(ROOM) + shortSaves(59) + '/F Do ' + last + 'Q '.repeat(64) + red, resources, [
        { number: 100, body: streamBody(form, shortSaves(64)) },
      ]),
    );
  expect(run('[1 2 3 4] 0 d ')).toStrictEqual(pixel);
  refused(() => run('[1 2 3 4 5] 0 d '));
});

it('reports no selection for unnamed colour operands where colour operators are ignored', () => {
  const document = textPdf({
    pages: [{ content: 'BT /T 1 Tf (a) Tj ET', resources: '/Font<</T 101 0 R>>' }],
    objects: [
      { number: 100, body: streamBody('', '1 0 0 0 1 1 d1 /DeviceRGB cs 0.5 0.5 0.5 sc 0 0 1 1 re f') },
      { number: 101, body: font },
    ],
  });
  const selections: Array<{ readonly target: string; readonly components: ReadonlyArray<number> }> = [];
  inOperation(() =>
    interpretPage(document, 0, {
      select: ({ target, use }) => {
        selections.push({ target, components: use.components });
      },
    }),
  );
  expect(selections).toStrictEqual([{ target: 'fill', components: [0, 0, 0] }]);
});

it('releases the array from d when gs installs an ExtGState dash', () => {
  const resources = '/ExtGState<</D<</D[[3 1]0]>>>>';
  const content = saved + dash(ROOM);
  refused(() => render(page(content + tints(5) + unsaved + red, resources)));
  expect(render(page(content + '/D gs ' + tints(5) + unsaved + red, resources))).toStrictEqual(pixel);
});

it('keeps an inherited array live after a form replaces it', () => {
  const resources = '/XObject<</F 100 0 R>>';
  const parent = 'q ' + tints(LONG);
  const child = (count: number) => (tints(LONG) + 'q ').repeat(3) + tints(count);
  const run = (count: number) => render(page(parent + '/F Do Q ' + red, resources, [{ number: 100, body: streamBody(form, child(count)) }]));
  refused(() => run(ROOM + 1));
  expect(run(ROOM)).toStrictEqual(pixel);
});

const renderAppearance = (count: number) =>
  render(
    loadDocument(
      textPdfBytes({
        pages: [{ content: red + ' ' + saved + tints(ROOM), mediaBox: '0 0 1 1', entries: '/Annots[101 0 R]' }],
        objects: [
          { number: 100, body: streamBody(form, saved + tints(count)) },
          { number: 101, body: '<</Type/Annot/Subtype/Square/F 4/Rect[0 0 1 1]/AP<</N 100 0 R>>>>' },
        ],
      }),
    ),
  );

it('releases page arrays before reading annotation appearances', () => {
  refused(() => renderAppearance(ROOM + 1));
  expect(renderAppearance(ROOM)).toStrictEqual(pixel);
});

it('releases the colour selections reported from an uncoloured Type 3 procedure', () => {
  const resources = '/Font<</T 101 0 R>>';
  const draw = 'BT /T 1 Tf (a) Tj ET ';
  const run = (count: number) =>
    render(
      page(`q ${tints(LONG, 'SC')} q ${tints(LONG, 'SC')} q ${tints(LONG, 'SC')} q ${draw} ${tints(LONG)} q ${tints(ROOM)} ${unsaved}${red}`, resources, [
        { number: 100, body: streamBody('', `1 0 0 0 1 1 d1 /Pattern cs ${'1 '.repeat(LONG)} /P scn /Pattern CS ${'1 '.repeat(count)} /P SCN`) },
        { number: 101, body: font.replace('/Resources<<>>', '/Resources<</Pattern<</P 102 0 R>>>>') },
        { number: 102, body: streamBody(pattern, 'n') },
      ]),
    );
  refused(() => run(ROOM + 1));
  expect(run(ROOM)).toStrictEqual(pixel);
});

it('releases a dash for a solid line and keeps it when a new array is invalid', () => {
  for (const invalid of ['[0 0] 0 d ', '[-1 2] 0 d ', '[/Invalid 2] 0 d ']) {
    refused(() => render(page(saved + dash(ROOM) + invalid + tints(5) + unsaved + red)));
  }
  for (const replacement of ['[] 0 d ', '[2 2 0] 0 d ']) {
    expect(render(page(saved + dash(ROOM) + replacement + tints(5) + unsaved + red))).toStrictEqual(pixel);
  }
});

it.each([
  ['Lab', '[/Lab<<>>]'],
  ['ICCBased', '[/ICCBased 109 0 R]'],
])('does not count the 3 initial components of a %s colour and releases the array they replace', (_, space) => {
  const resources = `/ColorSpace<</C ${space}>>`;
  const objects = [{ number: 109, body: streamBody('/N 3', '') }];
  refused(() => render(page(saved + tints(ROOM) + 'q /C cs ' + tints(5) + unsaved + 'Q ' + red, resources, objects)));
  expect(render(page(saved + tints(ROOM) + '/C cs ' + tints(5) + unsaved + red, resources, objects))).toStrictEqual(pixel);
});

it.each([
  ['without a family name', '[0]'],
  ['with a DeviceN colourant list that is unreadable', '[/DeviceN 0/DeviceGray null]'],
  ['with an unrecognised family name', '/Unknown'],
])('releases the previous components when selecting a colour space %s', (_, space) => {
  const resources = `/ColorSpace<</C ${space}>>`;
  refused(() => render(page(saved + tints(ROOM) + tints(ROOM, 'SC') + unsaved + red, resources)));
  expect(render(page(saved + tints(ROOM) + '/C cs ' + tints(ROOM, 'SC') + unsaved + red, resources))).toStrictEqual(pixel);
});

const drawAfterFailedRestore = (count: number) => {
  const document = textPdf({
    pages: [{ content: '/F Do ' + saved + tints(count) + unsaved + red, resources: '/XObject<</F 100 0 R>>' }],
    objects: [
      {
        number: 100,
        body: streamBody(
          '/Type/XObject/Subtype/Form/BBox[0 0 1 1]/Resources<</ExtGState<</M<</SMask<</S/Alpha/G 101 0 R>>>>>>>>',
          tints(LONG) + 'q 0 g /M gs Q',
        ),
      },
      { number: 101, body: streamBody(form + '/Group<</S/Transparency/CS/DeviceGray>>', 'n') },
    ],
  });
  return inOperation(() =>
    interpretPage(document, 0, {
      draw: event => {
        if (event.kind === 'drop-soft-mask') {
          throw new ParseError('the soft mask could not be dropped', 0);
        }
      },
    }),
  );
};

it('releases a saved array when a recoverable draw error interrupts its restore', () => {
  expect(drawAfterFailedRestore(ROOM)).toStrictEqual({
    complete: false,
    stopped: false,
    operations: 25,
    warnings: [{ code: 'content-unreadable', detail: 'the content cannot be read further: the soft mask could not be dropped' }],
  });
  refused(() => drawAfterFailedRestore(ROOM + 1));
});
