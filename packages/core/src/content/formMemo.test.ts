import type { FormDraw } from './formMemo.ts';
import type { ColorSpaceUse, GraphicsState, PatternUse } from './graphicsState.ts';

import { describe, expect, it } from 'vitest';

import { IDENTITY } from '../number/matrix.ts';
import { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import { pdfName, pdfReference } from '../object/pdfObject.ts';
import { HeldBytes } from '../operation/heldBytes.ts';
import { inOperation } from '../testing/inOperation.ts';

import { Clip, rectanglePath } from './clip.ts';
import { FORM_MEMO_LIMITS, FormMemo } from './formMemo.ts';

const gray = (value: number): ColorSpaceUse => ({ space: pdfName('DeviceGray'), resourceName: undefined, components: [value], pattern: undefined });

const components = (count: number): ColorSpaceUse => ({ ...gray(0), components: Array.from({ length: count }, () => 0.5) });

const STATE: GraphicsState = {
  ctm: IDENTITY,
  clip: Clip.NONE,
  fill: gray(0),
  stroke: gray(0),
  font: undefined,
  fontSize: 0,
  characterSpacing: 0,
  wordSpacing: 0,
  horizontalScaling: 1,
  leading: 0,
  renderMode: 0,
  rise: 0,
  fillAlpha: 1,
  strokeAlpha: 1,
  blendMode: 'Normal',
  softMask: undefined,
  strokeOverprint: false,
  fillOverprint: false,
  overprintMode: 0,
  transfer: undefined,
  line: { width: 1, cap: 0, join: 0, miterLimit: 10, dash: [], dashPhase: 0 },
  drawClip: undefined,
  group: { alpha: 1, blendMode: 'Normal', softMasked: false, transfer: undefined, plateGroup: undefined },
};

const SOURCES = [{ kind: 'page' }] as const;
const CHAIN = [new PdfDictionaryEntries()];

const draw = (changes: Partial<FormDraw> = {}): FormDraw => ({
  reference: '10.0',
  revision: 0,
  depth: 0,
  active: 0,
  sources: SOURCES,
  colour: 'used',
  resourceChain: CHAIN,
  inherited: CHAIN[0],
  hidden: false,
  markedContent: [],
  state: STATE,
  ...changes,
});

const PATTERN: PatternUse = { name: pdfName('P').bytes, reference: undefined, value: undefined, parentState: STATE, parentColour: 'used' };
const SEQUENCE = {
  id: 0,
  tag: pdfName('X').bytes,
  properties: undefined,
  optionalContent: undefined,
  hiddenFrom: undefined,
  agreedFrom: undefined,
  textObject: undefined,
};

describe('the key of a draw', () => {
  it('is the same for draws that differ only in the transformation matrix and the clip, and in no paint a later draw reports', () => {
    const memo = new FormMemo();
    const clip = inOperation(() => Clip.NONE.intersect(rectanglePath([0, 0, 1, 1], IDENTITY), 'nonzero'));
    const moved: GraphicsState = { ...STATE, ctm: [2, 0, 0, 2, 5, 5], clip };
    expect(memo.key(draw({ state: moved }))).toBe(memo.key(draw()));
  });

  // Each change leaves every other input as in `draw()`.
  it.each<[string, Partial<FormDraw>]>([
    ['the form', { reference: '11.0' }],
    ['the generation', { reference: '10.1' }],
    ['the revision', { revision: 1 }],
    ['the depth', { depth: 1 }],
    ['the streams being drawn', { active: 1 }],
    ['the sources', { sources: [{ kind: 'annotation', index: 0, printable: true }] }],
    ['whether colour operators take effect', { colour: 'd1-glyph' }],
    ['the resource chain', { resourceChain: [new PdfDictionaryEntries()] }],
    ['the inherited resources', { inherited: undefined }],
    ['hiding by optional content', { hidden: true }],
    ['hiding that renderers differ on', { hidden: 'contested' }],
    ['the open marked content', { markedContent: [SEQUENCE] }],
    ['the fill colour', { state: { ...STATE, fill: gray(0.5) } }],
    ['the stroke colour', { state: { ...STATE, stroke: gray(0.5) } }],
    ['the font size', { state: { ...STATE, fontSize: 1 } }],
    ['the character spacing', { state: { ...STATE, characterSpacing: 1 } }],
    ['the word spacing', { state: { ...STATE, wordSpacing: 1 } }],
    ['the horizontal scaling', { state: { ...STATE, horizontalScaling: 2 } }],
    ['the leading', { state: { ...STATE, leading: 1 } }],
    ['the render mode', { state: { ...STATE, renderMode: 1 } }],
    ['the rise', { state: { ...STATE, rise: 1 } }],
    ['the fill alpha', { state: { ...STATE, fillAlpha: 0.5 } }],
    ['the stroke alpha', { state: { ...STATE, strokeAlpha: 0.5 } }],
    ['the blend mode', { state: { ...STATE, blendMode: 'Multiply' } }],
    ['the soft mask', { state: { ...STATE, softMask: { dictionary: new PdfDictionaryEntries(), subtype: 'Alpha', group: undefined, ctm: IDENTITY } } }],
    ['the stroking overprint flag', { state: { ...STATE, strokeOverprint: true } }],
    ['the nonstroking overprint flag', { state: { ...STATE, fillOverprint: true } }],
    ['the overprint mode', { state: { ...STATE, overprintMode: 1 } }],
    ['the transfer function', { state: { ...STATE, transfer: pdfName('Inverse') } }],
    ['the group alpha', { state: { ...STATE, group: { ...STATE.group, alpha: 0.5 } } }],
    ['the group blend mode', { state: { ...STATE, group: { ...STATE.group, blendMode: 'Screen' } } }],
    ['the soft mask of a group', { state: { ...STATE, group: { ...STATE.group, softMasked: true } } }],
    ['the transfer function of a cell', { state: { ...STATE, group: { ...STATE.group, transfer: pdfName('Inverse') } } }],
  ])('differs where %s differs', (_name, changes) => {
    const memo = new FormMemo();
    expect(memo.key(draw(changes))).not.toBe(memo.key(draw()));
  });

  // Each pair differs in one input and nothing else.
  it.each<[string, Partial<FormDraw>, Partial<FormDraw>]>([
    ['whether the innermost open sequence is hidden', { markedContent: [SEQUENCE] }, { markedContent: [{ ...SEQUENCE, hiddenFrom: 0 }] }],
    [
      'whether it is hidden in a reading renderers agree on',
      { markedContent: [{ ...SEQUENCE, hiddenFrom: 0 }] },
      { markedContent: [{ ...SEQUENCE, hiddenFrom: 0, agreedFrom: 0 }] },
    ],
    ['the sign of a zero', { state: { ...STATE, fillAlpha: 0 } }, { state: { ...STATE, fillAlpha: -0 } }],
    ['which overprint flag is set', { state: { ...STATE, strokeOverprint: true } }, { state: { ...STATE, fillOverprint: true } }],
  ])('differs where %s differs', (_name, left, right) => {
    const memo = new FormMemo();
    expect(memo.key(draw(left))).not.toBe(memo.key(draw(right)));
  });
});

describe('colours', () => {
  it('numbers equal uses alike and others apart: the space by name or identity, the resource name, the components, the pattern and the indirect object', () => {
    const memo = new FormMemo();
    const space = [pdfName('Separation'), pdfName('Spot')] as const;
    const separation: ColorSpaceUse = { space: { kind: 'array', items: [...space] }, resourceName: pdfName('S').bytes, components: [1], pattern: undefined };
    const uses: ReadonlyArray<ColorSpaceUse> = [
      gray(0.5),
      { ...gray(0.5), resourceName: pdfName('G').bytes },
      { ...gray(0.5), pattern: PATTERN },
      { ...gray(0.5), reference: pdfReference(20, 0), revision: 0 },
      { ...gray(0.5), reference: pdfReference(20, 0), revision: 1 },
      separation,
      { ...separation, space: { kind: 'array', items: [...space] } },
    ];
    expect([memo.colour(gray(0.5)), new Set(uses.map(use => memo.colour(use))).size, memo.colour({ ...separation })]).toStrictEqual([
      memo.colour(uses[0] ?? gray(0)),
      uses.length,
      memo.colour(separation),
    ]);
  });

  it('numbers a colour of 33 components by identity, and one of 32 by value', () => {
    const memo = new FormMemo();
    const [short, shortAgain, long, longAgain] = [32, 32, 33, 33].map(count => memo.colour(components(count)));
    expect([short === shortAgain, long === longAgain]).toStrictEqual([true, false]);
  });

  it('numbers colours in two family names apart at equal components, as g and rg with three operands set them', () => {
    const memo = new FormMemo();
    const rgb: ColorSpaceUse = { space: pdfName('DeviceRGB'), resourceName: undefined, components: [0.2, 0.4, 0.6], pattern: undefined };
    expect(memo.colour({ ...rgb, space: pdfName('DeviceGray') }) === memo.colour({ ...rgb })).toBe(false);
  });
});

// A use of a Separation space whose ColorSpace resource name is `name`, a new array of its bytes at each call, as a lexer that shares no array for it gives.
const named = (name: string): ColorSpaceUse => ({ ...gray(1), resourceName: new TextEncoder().encode(name) });

// A use of `name` whose array was parsed in the read numbered `read`.
const noted = (memo: FormMemo, name: string, read: number): ColorSpaceUse => {
  const use = named(name);
  if (use.resourceName !== undefined) {
    memo.noteName(use.resourceName, read);
  }
  return use;
};

describe('long resource names', () => {
  const LONG = 'L'.repeat(65);

  const describeCarried = (unused: number) => {
    const memo = new FormMemo({ ...FORM_MEMO_LIMITS, nameBytes: 65 });
    for (let index = 0; index < unused; index++) {
      noted(memo, `${'U'.repeat(64)}${String(index)}`, 1);
    }
    const carried = new TextEncoder().encode(LONG);
    memo.noteName(carried, 1);
    memo.endReads(1, 1);
    memo.noteName(carried, 2);
    const first = memo.colour({ ...gray(1), resourceName: carried });
    const second = memo.colour(noted(memo, LONG, 2));
    return { distinct: first !== second, described: memo.described };
  };

  it('numbers equal names of more than 64 bytes alike within one read and apart across reads, and names of 64 bytes by value in any read', () => {
    const memo = new FormMemo();
    const short = 'S'.repeat(64);
    const numbers = [
      noted(memo, LONG, 1),
      noted(memo, LONG, 1),
      noted(memo, LONG, 2),
      noted(memo, `${'L'.repeat(64)}M`, 1),
      noted(memo, short, 1),
      noted(memo, short, 2),
    ].map(use => memo.colour(use));
    expect(numbers.map(number => numbers.indexOf(number))).toStrictEqual([0, 0, 2, 3, 4, 4]);
  });

  it('numbers a long name whose read was not recorded by the identity of its array', () => {
    const memo = new FormMemo();
    const use = named(LONG);
    expect([memo.colour(use) === memo.colour({ ...use }), memo.colour(use) === memo.colour(named(LONG))]).toStrictEqual([true, false]);
  });

  // Two distinct names of 65 bytes come to 130 bytes, even when the first is selected twice. The second is held at 130 and not held at 129, so a later array of it in the same read is numbered apart.
  it.each([
    [130, true],
    [129, false],
  ])('holds long names up to %i bytes, the second of two 65-byte names alike again: %s', (nameBytes, alike) => {
    const memo = new FormMemo({ ...FORM_MEMO_LIMITS, nameBytes });
    const second = `${'L'.repeat(64)}M`;
    memo.colour(noted(memo, LONG, 1));
    noted(memo, LONG, 1);
    const [first, again] = [noted(memo, second, 1), noted(memo, second, 1)].map(use => memo.colour(use));
    expect(first === again).toBe(alike);
  });

  it('leaves all the long-name bytes free when it numbers a 64-byte name', () => {
    const memo = new FormMemo({ ...FORM_MEMO_LIMITS, nameBytes: 65 });
    const short = 'S'.repeat(64);
    const first = memo.colour(noted(memo, short, 1));
    const numbers = [first, memo.colour(noted(memo, LONG, 1)), memo.colour(noted(memo, LONG, 1))];
    expect(numbers.map(number => numbers.indexOf(number))).toStrictEqual([0, 1, 1]);
  });

  it('keeps an over-bound name distinct when carried to the next read, with the same description cost regardless of unused names', () => {
    const one = describeCarried(1);
    const ten = describeCarried(10);
    expect([one.distinct, ten.distinct, ten.described]).toStrictEqual([true, true, one.described]);
  });

  it('frees the bytes of the names of reads that ended for the names of later reads, and only those', () => {
    const memo = new FormMemo({ ...FORM_MEMO_LIMITS, nameBytes: 65 });
    const other = `${'L'.repeat(64)}M`;
    memo.colour(noted(memo, LONG, 1));
    memo.endReads(2, 3);
    const kept = [noted(memo, other, 3), noted(memo, other, 3)].map(use => memo.colour(use));
    memo.endReads(0, 2);
    const freed = [noted(memo, other, 4), noted(memo, other, 4)].map(use => memo.colour(use));
    expect([kept[0] === kept[1], freed[0] === freed[1]]).toStrictEqual([false, true]);
  });
});

describe('sources', () => {
  it('numbers a nested stream from the stream drawing it, alike for equal sources and apart for others', () => {
    const memo = new FormMemo();
    const parent = [{ kind: 'page' }] as const;
    const glyph = (glyphName: string) => [...parent, { kind: 'type3-glyph', reference: pdfReference(30, 0), font: '5.0', glyphName, described: 'd0' }] as const;
    const [first, second, other] = [glyph('a'), glyph('a'), glyph('b')];
    for (const child of [first, second, other]) {
      memo.extend(parent, child);
    }
    expect([memo.sources(first) === memo.sources(second), memo.sources(first) === memo.sources(other)]).toStrictEqual([true, false]);
  });

  it('numbers apart a stream drawn by one form inside parents that end in the same group, as a soft mask and as a form', () => {
    const memo = new FormMemo();
    const page = [{ kind: 'page' }] as const;
    const masked = [...page, { kind: 'soft-mask', group: pdfReference(40, 0) }] as const;
    const drawn = [...page, { kind: 'form', reference: pdfReference(40, 0) }] as const;
    const inner = { kind: 'form', reference: pdfReference(41, 0) } as const;
    const [inMask, inForm] = [[...masked, inner] as const, [...drawn, inner] as const];
    memo.extend(page, masked);
    memo.extend(page, drawn);
    memo.extend(masked, inMask);
    memo.extend(drawn, inForm);
    expect(memo.sources(inMask) === memo.sources(inForm)).toBe(false);
  });
});

describe('bounds', () => {
  it('stores up to its entries and refuses one more as full, keeping what it stored and telling a key it holds from a full memo', () => {
    const memo = new FormMemo({ ...FORM_MEMO_LIMITS, entries: 2 });
    const run = { paints: 1, visible: 1, seen: 1, shallowest: 2 };
    const other = { paints: 2, visible: 0, seen: 2, shallowest: undefined };
    expect([memo.store('a', run), memo.store('b', run), memo.store('c', run), memo.store('a', other), memo.get('a'), memo.get('c'), memo.size]).toStrictEqual([
      'stored',
      'stored',
      'full',
      'known',
      run,
      undefined,
      2,
    ]);
  });

  it('stores keys up to its characters and refuses a key one character past them as full', () => {
    const run = { paints: 0, visible: 0, seen: 0, shallowest: undefined };
    const memo = new FormMemo({ ...FORM_MEMO_LIMITS, entries: 10, characters: 10 });
    expect([memo.store('abcde', run), memo.store('fghij', run), memo.store('k', run), memo.store('abcde', run)]).toStrictEqual([
      'stored',
      'stored',
      'full',
      'known',
    ]);
  });

  it('numbers equal colours apart once descriptions would pass its characters, so that a later draw misses rather than matches wrongly', () => {
    const memo = new FormMemo({ ...FORM_MEMO_LIMITS, entries: 10, characters: 0 });
    const [first, second] = [gray(0.5), gray(0.5)].map(use => memo.colour(use));
    expect([first === second, memo.store('k', { paints: 0, visible: 0, seen: 0, shallowest: undefined })]).toStrictEqual([false, 'full']);
  });

  // A glyph of font `5.0` whose procedure is object 30, named with `length` characters, so that its font key and name come to `length` + 3 characters; past 1,024, neither numbering builds a description of it.
  it.each([
    [1021, 1044],
    [1022, 0],
  ])('builds descriptions of the streams a glyph named with %i characters is in of %i characters, at the bound and one past it', (length, characters) => {
    const memo = new FormMemo();
    const page = [{ kind: 'page' }] as const;
    const glyph = () =>
      [...page, { kind: 'type3-glyph', reference: pdfReference(30, 0), font: '5.0', glyphName: 'a'.repeat(length), described: 'd0' }] as const;
    memo.sources(page);
    const before = memo.described;
    memo.extend(page, glyph());
    const extended = memo.described - before;
    memo.sources(glyph());
    expect([extended, memo.described - before - extended]).toStrictEqual([characters, characters]);
  });

  it('is 4,096 entries, 1,048,576 characters and 1,048,576 bytes of long names', () => {
    expect(FORM_MEMO_LIMITS).toStrictEqual({ entries: 4096, characters: 1_048_576, nameBytes: 1_048_576 });
  });
});

describe('held bytes', () => {
  it('takes 144 bytes and two a code unit for each description, long name and key it keeps, gives back the names of a read when it ends, and the rest at releaseHeld', () => {
    const account = new HeldBytes({ maxBytes: 2 ** 40, reason: 'max-held-bytes', call: 'walkPaints' }).account('The form states');
    const memo = new FormMemo({ ...FORM_MEMO_LIMITS, entries: 1 }, account);
    const taken: Array<number> = [];
    const step = (run: () => void): void => {
      run();
      taken.push(account.rawBytes);
    };
    const run = { paints: 0, visible: 0, seen: 0, shallowest: undefined };
    // The description of the colour, `cn10:DeviceGray|u|0.5|0|u`, of 25 code units, once however often it is met.
    step(() => memo.colour(gray(0.5)));
    step(() => memo.colour(gray(0.5)));
    // A name of 65 bytes, kept for read 1, and the same name again in that read, which keeps nothing more.
    step(() => noted(memo, 'L'.repeat(65), 1));
    step(() => noted(memo, 'L'.repeat(65), 1));
    // A key of 10 code units, the same key again, and another key, which the memo, full at one entry, does not keep.
    step(() => memo.store('k'.repeat(10), run));
    step(() => memo.store('k'.repeat(10), run));
    step(() => memo.store('j'.repeat(10), run));
    step(() => {
      memo.endReads(1, 1);
    });
    step(() => {
      memo.releaseHeld();
    });
    expect(taken).toStrictEqual([194, 194, 468, 468, 632, 632, 632, 358, 0]);
  });

  it('gives back at releaseHeld the names of a read that never ended', () => {
    const account = new HeldBytes({ maxBytes: 2 ** 40, reason: 'max-held-bytes', call: 'walkPaints' }).account('The form states');
    const memo = new FormMemo(FORM_MEMO_LIMITS, account);
    const taken: Array<number> = [];
    noted(memo, 'L'.repeat(65), 1);
    taken.push(account.rawBytes);
    memo.releaseHeld();
    taken.push(account.rawBytes);
    expect(taken).toStrictEqual([274, 0]);
  });
});
