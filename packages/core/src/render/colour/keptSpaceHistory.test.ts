import type { PdfObject } from '../../object/pdfObject.ts';
import type { TestObject } from '../../testing/pdfBuilder.ts';
import type { TextPdf } from '../../testing/textPdf.ts';

import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import displayP3Bytes from '../../../../../tests/fixtures/icc/DisplayP3-v4.icc?icc-bytes';
import srgbBytes from '../../../../../tests/fixtures/icc/sRGB2014.icc?icc-bytes';
import { interpretPage } from '../../content/interpreter.ts';
import { internalsOf } from '../../document/documentInternals.ts';
import { loadDocument } from '../../document/loadDocument.ts';
import { ResourceLimitError } from '../../error/resourceLimitError.ts';
import { pdfName, pdfReference } from '../../object/pdfObject.ts';
import { inOperation } from '../../testing/inOperation.ts';
import { streamBody } from '../../testing/pdfBuilder.ts';
import { textPdfBytes } from '../../testing/textPdf.ts';

import { RenderColours } from './renderColour.ts';

// What a lookup gives: the sRGB colour its components convert to, packed as 0xRRGGBB, or the kind of a space that converts none.
type Shown = number | string;

// One lookup: the space as a paint event gives it, the components converted in it, and the name its warnings give it.
interface Lookup {
  readonly space: PdfObject;
  readonly components: ReadonlyArray<number>;
  readonly name: string;
}

// What resolving `lookups` in turn with one resolver gives for each, with the bytes the resolver's kept spaces count after each, and the warnings the resolver raised, as kind, reason and detail, under the ColorSpace resources of the page of `input`, loaded with `parsedObjectCacheBytes` when given.
const resolved = (
  input: TextPdf,
  lookups: ReadonlyArray<Lookup>,
  keptStateScaleBytes?: number,
  parsedObjectCacheBytes?: number,
): { readonly shown: Array<Shown>; readonly kept: Array<number>; readonly warnings: Array<string> } =>
  inOperation(() => {
    const internals = internalsOf(loadDocument(textPdfBytes(input), parsedObjectCacheBytes === undefined ? {} : { parsedObjectCacheBytes }));
    if (internals === undefined) {
      throw new Error('the document has no internals');
    }
    const colours = new RenderColours(internals, keptStateScaleBytes === undefined ? {} : { keptStateScaleBytes });
    const shown: Array<Shown> = [];
    const kept: Array<number> = [];
    interpretPage(internals, 0, {
      paint: event => {
        for (const lookup of lookups) {
          const space = colours.resolve(lookup.space, event.resources, { name: () => lookup.name });
          shown.push(space.kind === 'colour' ? space.toSrgb(lookup.components) : space.kind);
          kept.push(colours.keptBytes);
        }
      },
    });
    return { shown, kept, warnings: colours.warnings.map(warning => `${warning.kind}:${warning.reason ?? ''} ${warning.detail}`) };
  });

// What `later` gives after `earlier`, beside what it gives alone, with the warnings of each run.
const afterAndAlone = (input: TextPdf, earlier: ReadonlyArray<Lookup>, later: Lookup, keptStateScaleBytes?: number) => {
  const after = resolved(input, [...earlier, later], keptStateScaleBytes);
  const alone = resolved(input, [later], keptStateScaleBytes);
  const before = resolved(input, earlier, keptStateScaleBytes);
  return {
    after: { shown: after.shown.at(-1), warnings: after.warnings },
    alone: { shown: alone.shown[0], warnings: [...new Set([...before.warnings, ...alone.warnings])] },
  };
};

const hex = (bytes: Uint8Array): string => Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
// An ICC profile stream of three components, object `number`, holding `bytes` under ASCIIHexDecode.
const iccObject = (number: number, bytes: Uint8Array): TestObject => ({ number, body: streamBody('/N 3/Filter/ASCIIHexDecode', `${hex(bytes)}>`) });
// The 3,024-byte sRGB2014 profile, object 103.
const SRGB = iccObject(103, srgbBytes);
const RGB = [0.2, 0.4, 0.6];
const zeros = (count: number): string => Array.from({ length: count }, () => '0').join(' ');
// A Display P3 profile of 480 bytes, three components.
const P3: TestObject = {
  number: 102,
  body: `<</N 3/Filter/ASCIIHexDecode/Length ${String(displayP3Bytes.length * 2 + 1)}>>\nstream\n${hex(displayP3Bytes)}>\nendstream`,
};

const GREY = 0x80_80_80;
// 0.5 in the CalGray space of white point D65 and gamma 1 below, through sRGB.
const CALIBRATED_GREY = 0xbb_bc_bb;
const DEVICE_GREY: Lookup = { space: pdfName('DeviceGray'), components: [0.5], name: '/G' };
const REFERENCED_GREY: Lookup = { space: pdfReference(5, 0), components: [0.5], name: '/R' };
// The warnings of a Default space refused for passing the resolver's bound, `bound`.
const refusedDefault = (bound: number): Array<string> => [
  `colour-space-unreadable:color-space-bytes colour space /DefaultGray (6 0 R): the colour space counts more than ${String(bound)} bytes`,
  'default-space-unusable: colour space /DefaultGray (6 0 R): the Default space for DeviceGray is not a colour space of 1 components',
];

// A page whose DefaultGray, 6 0 R, is a CalGray space whose array holds `extra` zeros and whose dictionary, 7 0 R, holds `padding` zeros, each counted at 160 bytes, and whose object 5 is the name /DeviceGray.
const paddedDefault = (extra: number, padding: number): TextPdf => ({
  pages: [{ content: '0 0 1 1 re f', resources: '/ColorSpace<</DefaultGray 6 0 R>>' }],
  objects: [
    { number: 5, body: '/DeviceGray' },
    { number: 6, body: `[/CalGray 7 0 R ${zeros(extra)}]` },
    { number: 7, body: `<</WhitePoint[0.9505 1 1.089]/Pad[${zeros(padding)}]>>` },
  ],
});

// A page whose DefaultGray, 6 0 R, is a CalGray space whose array ends with a string of `length` bytes, each counted at a byte, and whose object 5 is the name /DeviceGray.
const stringDefault = (length: number): TextPdf => ({
  pages: [{ content: '0 0 1 1 re f', resources: '/ColorSpace<</DefaultGray 6 0 R>>' }],
  objects: [
    { number: 5, body: '/DeviceGray' },
    { number: 6, body: `[/CalGray<</WhitePoint[0.9505 1 1.089]>>(${'x'.repeat(length)})]` },
  ],
});

describe('a device colour space given by name and through a reference', () => {
  // At the default, the Default space counts 170 bytes more read through the reference, the name object /DeviceGray beside it; the name alone uses it up to 84,846 zeros in its dictionary and the reference up to 84,845.
  it('uses or refuses the Default space for each as it does alone, whichever comes first, at the default keptStateScaleBytes', () => {
    const results = [84_845, 84_846, 84_847].map(padding => {
      const page = paddedDefault(20_000, padding);
      const name = afterAndAlone(page, [REFERENCED_GREY], DEVICE_GREY);
      const reference = afterAndAlone(page, [DEVICE_GREY], REFERENCED_GREY);
      return [name.after.shown, name.alone.shown, reference.after.shown, reference.alone.shown];
    });
    expect(results).toStrictEqual([
      [CALIBRATED_GREY, CALIBRATED_GREY, CALIBRATED_GREY, CALIBRATED_GREY],
      [CALIBRATED_GREY, CALIBRATED_GREY, GREY, GREY],
      [GREY, GREY, GREY, GREY],
    ]);
  });

  it('raises the warnings each raises alone, at the default keptStateScaleBytes', () => {
    const page = paddedDefault(20_000, 84_846);
    const name = afterAndAlone(page, [REFERENCED_GREY], DEVICE_GREY);
    const reference = afterAndAlone(page, [DEVICE_GREY], REFERENCED_GREY);
    expect([name.after.warnings, name.alone.warnings, reference.after.warnings, reference.alone.warnings]).toStrictEqual([
      refusedDefault(16_777_216),
      refusedDefault(16_777_216),
      refusedDefault(16_777_216),
      refusedDefault(16_777_216),
    ]);
  });

  // At 3,400 the bound is 1,700 bytes: the name alone uses the Default space up to a string of 51 bytes and the reference never does.
  it('uses or refuses the Default space for each as it does alone, whichever comes first, at a keptStateScaleBytes of 3,400', () => {
    const results = [51, 52].map(length => {
      const page = stringDefault(length);
      const name = afterAndAlone(page, [REFERENCED_GREY], DEVICE_GREY, 3400);
      const reference = afterAndAlone(page, [DEVICE_GREY], REFERENCED_GREY, 3400);
      return [name.after, name.alone, reference.after, reference.alone].map(({ shown, warnings }) => [shown, warnings]);
    });
    // The reference's refusal raises the same warnings as the name's, which name the Default space, so a page that refuses both raises them once.
    expect(results).toStrictEqual([
      [
        [CALIBRATED_GREY, refusedDefault(1700)],
        [CALIBRATED_GREY, refusedDefault(1700)],
        [GREY, refusedDefault(1700)],
        [GREY, refusedDefault(1700)],
      ],
      Array.from({ length: 4 }, () => [GREY, refusedDefault(1700)]),
    ]);
  });

  // Below 340 the bound holds less than the 170 bytes of the name object /DeviceGray, so the reference is refused whole, while the name, which counts nothing, draws.
  it('draws the name after the reference is refused whole, as it draws alone', () => {
    const page: TextPdf = { pages: [{ content: '0 0 1 1 re f' }], objects: [{ number: 5, body: '/DeviceGray' }] };
    const shown = (keptStateScaleBytes: number) => [
      resolved(page, [REFERENCED_GREY, DEVICE_GREY], keptStateScaleBytes).shown,
      resolved(page, [DEVICE_GREY, REFERENCED_GREY], keptStateScaleBytes).shown,
    ];
    expect([shown(339), shown(340)]).toStrictEqual([
      [
        ['unreadable', GREY],
        [GREY, 'unreadable'],
      ],
      [
        [GREY, GREY],
        [GREY, GREY],
      ],
    ]);
  });
});

describe('a colour space that shares an ICC profile with a space resolved before it', () => {
  // S is a Separation space over the Display P3 profile through the alternate 8 0 R, an ICCBased array holding `padding` zeros, with a type 2 tint transform, 6 0 R, holding `extra` zeros; T is another ICCBased array naming the profile.
  const shared = (padding: number, extra: number): TextPdf => ({
    pages: [{ content: '0 0 1 1 re f' }],
    objects: [
      { number: 5, body: '[/Separation/Spot 8 0 R 6 0 R]' },
      { number: 6, body: `<</FunctionType 2/Domain[0 1]/C0[0 0 0]/C1[1 0.5 0]/N 1/Pad[${zeros(extra)}]>>` },
      { number: 7, body: '[/ICCBased 102 0 R]' },
      { number: 8, body: `[/ICCBased 102 0 R ${zeros(padding)}]` },
      P3,
    ],
  });
  const S: Lookup = { space: pdfReference(5, 0), components: [1], name: '/S' };
  const T: Lookup = { space: pdfReference(7, 0), components: [0.2, 0.4, 0.6], name: '/T' };
  // (1, 0.5, 0) in Display P3, through sRGB.
  const ORANGE = 0xff_76_00;

  it('draws or refuses it as it does alone, at the default keptStateScaleBytes', () => {
    const results = [5807, 5808].map(extra => {
      const { after, alone } = afterAndAlone(shared(99_000, extra), [T], S);
      return [after.shown, alone.shown, after.warnings, alone.warnings];
    });
    const refused = ['colour-space-unreadable:color-space-bytes colour space /S: the colour space counts more than 16777216 bytes'];
    expect(results).toStrictEqual([
      [ORANGE, ORANGE, [], []],
      ['unreadable', 'unreadable', refused, refused],
    ]);
  });

  // S is a Separation space over the profile with a direct type 2 tint transform, T an ICCBased space naming the profile and U a CalRGB space: S alone is drawn from 15,732 and refused at 15,731.
  const small: TextPdf = {
    pages: [{ content: '0 0 1 1 re f' }],
    objects: [
      { number: 5, body: '[/Separation/Spot[/ICCBased 102 0 R]<</FunctionType 2/Domain[0 1]/C0[0 0 0]/C1[1 0.5 0]/N 1>>]' },
      { number: 7, body: '[/ICCBased 102 0 R]' },
      { number: 9, body: '[/CalRGB<</WhitePoint[0.9505 1 1.089]>>]' },
      P3,
    ],
  };
  const U: Lookup = { space: pdfReference(9, 0), components: [0.2, 0.4, 0.6], name: '/U' };

  it('draws or refuses it as it does alone, after the profile is kept and after it is kept and dropped, at lowered keptStateScaleBytes', () => {
    const results = [15_731, 15_732, 16_000].map(keptStateScaleBytes => [
      resolved(small, [S], keptStateScaleBytes).shown[0],
      resolved(small, [T, S], keptStateScaleBytes).shown.at(-1),
      resolved(small, [T, U, S], keptStateScaleBytes).shown.at(-1),
    ]);
    expect(results).toStrictEqual([
      ['unreadable', 'unreadable', 'unreadable'],
      [ORANGE, ORANGE, ORANGE],
      [ORANGE, ORANGE, ORANGE],
    ]);
  });
});

// Pattern spaces 10 0 R to 10 + levels − 1 0 R, each over the next, over DeviceGray, so that the first is levels deep.
const chain = (levels: number): TextPdf => ({
  pages: [{ content: '0 0 1 1 re f' }],
  objects: Array.from({ length: levels }, (_, index) => ({
    number: 10 + index,
    body: index === levels - 1 ? '/DeviceGray' : `[/Pattern ${String(11 + index)} 0 R]`,
  })),
});

describe('a colour space nested deeper than 32 levels', () => {
  const top: Lookup = { space: pdfReference(10, 0), components: [], name: '/P' };
  const inner: Lookup = { space: pdfReference(20, 0), components: [], name: '/Q' };
  const outcome = (levels: number, lookups: ReadonlyArray<Lookup>): string => {
    try {
      return String(resolved(chain(levels), lookups).shown.at(-1));
    } catch (error: unknown) {
      return error instanceof ResourceLimitError ? error.reason : String(error);
    }
  };

  it('throws for a chain past 32 levels whether or not a deeper link was resolved first', () => {
    // 33 spaces nest 32 levels below the first; 34 nest 33.
    expect([outcome(33, [top]), outcome(33, [inner, top]), outcome(34, [top]), outcome(34, [inner, top])]).toStrictEqual([
      'pattern',
      'pattern',
      'color-space-depth',
      'color-space-depth',
    ]);
  });
});

// ICCBased profile streams `first` to `first + levels − 1`, each of no data, so that it cannot be used, and with an Alternate naming the next, the last over DeviceRGB, so that the first nests `levels` levels below an ICCBased space naming it.
const alternateChain = (first: number, levels: number): Array<TestObject> =>
  Array.from({ length: levels }, (_, index) => ({
    number: first + index,
    body: streamBody(`/N 3/Alternate ${index === levels - 1 ? '/DeviceRGB' : `[/ICCBased ${String(first + index + 1)} 0 R]`}`, ''),
  }));

// What `lookups` give in turn, the last one's result or the reason of the ResourceLimitError it throws.
const lastOrThrown = (input: TextPdf, lookups: ReadonlyArray<Lookup>, keptStateScaleBytes?: number): Shown => {
  try {
    return resolved(input, lookups, keptStateScaleBytes).shown.at(-1) ?? 'none';
  } catch (error: unknown) {
    if (error instanceof ResourceLimitError) {
      return error.reason;
    }
    throw error;
  }
};

describe('a space found kept, met deeper than it was built', () => {
  const inner: Lookup = { space: pdfReference(10, 0), components: [0.5], name: '/K' };
  const outer: Lookup = { space: pdfReference(12, 0), components: [], name: '/P' };

  it('throws for nesting past 32 levels below a Pattern space over a Pattern space, as alone, when the space was kept at the top', () => {
    // K is an ICCBased space whose unusable profiles nest 31 levels of Alternates below it, and P a Pattern space over a Pattern space over K, 33 levels deep.
    const page: TextPdf = {
      pages: [{ content: '0 0 1 1 re f' }],
      objects: [
        { number: 10, body: '[/ICCBased 200 0 R]' },
        ...alternateChain(200, 31),
        { number: 11, body: '[/Pattern 10 0 R]' },
        { number: 12, body: '[/Pattern 11 0 R]' },
      ],
    };
    expect([lastOrThrown(page, [outer]), lastOrThrown(page, [inner, outer])]).toStrictEqual(['color-space-depth', 'color-space-depth']);
  });

  it('throws for nesting past 32 levels as alone when the space was refused at the top', () => {
    // K is a Separation space over an ICCBased space whose unusable profiles nest 30 levels of Alternates, with a tint transform that 100,000 bytes of keptStateScaleBytes refuse, and P a Pattern space over a Pattern space over K.
    const page: TextPdf = {
      pages: [{ content: '0 0 1 1 re f' }],
      objects: [
        { number: 10, body: '[/Separation/Spot[/ICCBased 200 0 R]13 0 R]' },
        { number: 13, body: `<</FunctionType 2/Domain[0 1]/C0[0 0 0]/C1[1 0.5 0]/N 1/Pad[${zeros(1500)}]>>` },
        ...alternateChain(200, 30),
        { number: 11, body: '[/Pattern 10 0 R]' },
        { number: 12, body: '[/Pattern 11 0 R]' },
      ],
    };
    expect([lastOrThrown(page, [inner], 100_000), lastOrThrown(page, [outer], 100_000), lastOrThrown(page, [inner, outer], 100_000)]).toStrictEqual([
      'unreadable',
      'color-space-depth',
      'color-space-depth',
    ]);
  });
});

describe('a space over another kept on its own', () => {
  // A, an ICCBased space over the Display P3 profile, kept on its own beneath S, a Separation space over it, and beneath I, an Indexed space over it, which P, a Pattern space, reads; S and P each hold 25 zeros of their own.
  const page: TextPdf = {
    pages: [{ content: '0 0 1 1 re f' }],
    objects: [
      { number: 7, body: '[/ICCBased 102 0 R]' },
      { number: 8, body: `[/Separation/Spot 7 0 R<</FunctionType 2/Domain[0 1]/C0[0 0 0]/C1[1 0.5 0]/N 1>> ${zeros(25)}]` },
      { number: 11, body: '[/Indexed 7 0 R 1<ff000000ff00>]' },
      { number: 13, body: `[/Pattern 11 0 R ${zeros(25)}]` },
      P3,
    ],
  };
  const S: Lookup = { space: pdfReference(8, 0), components: [1], name: '/S' };
  const P: Lookup = { space: pdfReference(13, 0), components: [], name: '/P' };

  // Each counts the profile once while the space beneath it is kept, and does not count it beside what it read once that space's profile is dropped as it reads on: S is drawn from 15,732 and P from 10,894, recorded from a resolver that kept nothing before.
  it('counts the profile it reaches as a resolver that kept nothing would', () => {
    expect([15_731, 15_732].map(keptStateScaleBytes => lastOrThrown(page, [S], keptStateScaleBytes))).toStrictEqual(['unreadable', 0xff_76_00]);
    expect([10_893, 10_894].map(keptStateScaleBytes => lastOrThrown(page, [P], keptStateScaleBytes))).toStrictEqual(['unreadable', 'pattern']);
  });
});

// T and S name the sRGB2014 profile, kept at 6,048 bytes, through arrays of their own, and L, an Indexed space whose array holds `padding` zeros, fills the kept spaces: at 655,360 bytes of keptStateScaleBytes they hold at most 327,680 bytes in 5 spaces.
const profileHeldPage = (padding: number): TextPdf => ({
  pages: [{ content: '0 0 1 1 re f' }],
  objects: [
    { number: 7, body: '[/ICCBased 103 0 R]' },
    { number: 8, body: '[/ICCBased 103 0 R]' },
    { number: 9, body: `[/Indexed/DeviceRGB 0 10 0 R ${zeros(padding)}]` },
    { number: 10, body: streamBody('/Filter/ASCIIHexDecode', '336699>') },
    SRGB,
  ],
});

describe('a colour space whose ICC profile the kept spaces hold', () => {
  const T: Lookup = { space: pdfReference(7, 0), components: RGB, name: '/T' };
  const S: Lookup = { space: pdfReference(8, 0), components: RGB, name: '/S' };
  const L: Lookup = { space: pdfReference(9, 0), components: [0], name: '/L' };

  // S, which finds the profile T kept, adds to the kept spaces only what it read beside the profile, 1,539 bytes, and drops them only once those bytes would take them past their bound, from 1,991 zeros, not for the profile's decoded bytes, which it counts for its own decisions alone.
  it('drops the kept spaces for what it read beside the profile, not for the profile they hold', () => {
    expect([1990, 1991].map(padding => resolved(profileHeldPage(padding), [T, L, S, L], 655_360).kept)).toStrictEqual([
      [6048, 326_093, 327_632, 327_632],
      [6048, 326_253, 6048, 326_253],
    ]);
  });
});

describe('an object a colour space reads again after the document parsed it again', () => {
  // X is a Separation space over DeviceRGB whose colorant is object 9, the name ASCIIHexDecode, which the Filter of its tint transform names too; the DefaultRGB space's array holds 200,000 spaces, and parsing it while X is built pushes object 9 out of the document's 65,536 bytes of parsed objects before the transform reads it again. After DeviceRGB, which keeps the Default space, nothing is parsed between the two reads.
  const page: TextPdf = {
    pages: [{ content: '0 0 1 1 re f', resources: '/ColorSpace<</DefaultRGB 20 0 R>>' }],
    objects: [
      { number: 5, body: `[/Separation 9 0 R/DeviceRGB 10 0 R ${zeros(23)} (${'x'.repeat(104)})]` },
      { number: 9, body: '/ASCIIHexDecode' },
      // The calculator program {dup dup}.
      { number: 10, body: streamBody('/FunctionType 4/Domain[0 1]/Range[0 1 0 1 0 1]/Filter 9 0 R', '7b647570206475707d>') },
      { number: 20, body: `[/CalRGB 21 0 R${' '.repeat(200_000)}]` },
      { number: 21, body: '<</WhitePoint[0.9505 1 1.089]>>' },
    ],
  };
  const X: Lookup = { space: pdfReference(5, 0), components: [1], name: '/X' };
  const DEVICE_RGB: Lookup = { space: pdfName('DeviceRGB'), components: RGB, name: '/D' };

  // X counts object 9 once either way, and is drawn from 15,658 bytes of keptStateScaleBytes and refused at 15,657, recorded from a resolver that kept nothing before.
  it('draws or refuses it as alone', () => {
    const results = [15_657, 15_658].map(keptStateScaleBytes => [
      resolved(page, [X], keptStateScaleBytes, 65_536).shown[0],
      resolved(page, [DEVICE_RGB, X], keptStateScaleBytes, 65_536).shown.at(-1),
    ]);
    expect(results).toStrictEqual([
      ['unreadable', 'unreadable'],
      [0xff_f9_f4, 0xff_f9_f4],
    ]);
  });
});

describe('a space kept after a deeper one was resolved', () => {
  // Pattern spaces 10 0 R to 42 0 R, each over the next, over DeviceGray, nest 32 levels below the first; X, a CalRGB space, is kept at the top after them, and Y, a Pattern space over X, meets it one level down.
  const page: TextPdf = {
    pages: [{ content: '0 0 1 1 re f' }],
    objects: [
      ...Array.from({ length: 33 }, (_, index) => ({ number: 10 + index, body: index === 32 ? '/DeviceGray' : `[/Pattern ${String(11 + index)} 0 R]` })),
      { number: 50, body: '[/CalRGB<</WhitePoint[0.9505 1 1.089]>>]' },
      { number: 51, body: '[/Pattern 50 0 R]' },
    ],
  };
  const top: Lookup = { space: pdfReference(10, 0), components: [], name: '/P' };
  const X: Lookup = { space: pdfReference(50, 0), components: RGB, name: '/X' };
  const Y: Lookup = { space: pdfReference(51, 0), components: [], name: '/Y' };

  it('gives a space over it what it gives alone', () => {
    expect([lastOrThrown(page, [Y]), lastOrThrown(page, [X, Y]), lastOrThrown(page, [top, X, Y])]).toStrictEqual(['pattern', 'pattern', 'pattern']);
  });
});

describe('a space over a part found kept', () => {
  // A, an ICCBased space over the Display P3 profile, and S, a Separation space over A holding 25 zeros of its own: S met after A finds A kept.
  const page: TextPdf = {
    pages: [{ content: '0 0 1 1 re f' }],
    objects: [
      { number: 7, body: '[/ICCBased 102 0 R]' },
      { number: 8, body: `[/Separation/Spot 7 0 R<</FunctionType 2/Domain[0 1]/C0[0 0 0]/C1[1 0.5 0]/N 1>> ${zeros(25)}]` },
      P3,
    ],
  };
  const A: Lookup = { space: pdfReference(7, 0), components: RGB, name: '/A' };
  const S: Lookup = { space: pdfReference(8, 0), components: [1], name: '/S' };

  // What the last of `lookups` gives, with the bytes the kept spaces count after it.
  const last = (lookups: ReadonlyArray<Lookup>, keptStateScaleBytes?: number) => {
    const { shown, kept } = resolved(page, lookups, keptStateScaleBytes);
    return [shown.at(-1), kept.at(-1)];
  };

  // At the default keptStateScaleBytes, and at 18,908, where one space is kept at a time, the kept spaces count as much after A and S as after S alone, which keeps A beneath it.
  it('leaves the kept spaces counting what resolving it alone leaves', () => {
    expect([undefined, 18_908].map(keptStateScaleBytes => last([A, S], keptStateScaleBytes))).toStrictEqual(
      [undefined, 18_908].map(keptStateScaleBytes => last([S], keptStateScaleBytes)),
    );
  });

  // X, an Indexed space over a Separation space over A2, the sRGB2014 profile's ICCBased space, each array holding 40 zeros: X alone is drawn from 31,774 bytes of keptStateScaleBytes and refused at 31,773, and so after A2.
  it('draws or refuses an Indexed space over a Separation space over it as alone', () => {
    const indexed: TextPdf = {
      pages: [{ content: '0 0 1 1 re f' }],
      objects: [
        { number: 7, body: '[/ICCBased 103 0 R]' },
        { number: 8, body: `[/Indexed 9 0 R 1<ff000000ff00> ${zeros(40)}]` },
        { number: 9, body: `[/Separation/Spot 7 0 R<</FunctionType 2/Domain[0 1]/C0[0 0 0]/C1[1 0.5 0]/N 1>> ${zeros(40)}]` },
        SRGB,
      ],
    };
    const A2: Lookup = { space: pdfReference(7, 0), components: RGB, name: '/A' };
    const X: Lookup = { space: pdfReference(8, 0), components: [1], name: '/X' };
    expect(
      [31_773, 31_774].map(keptStateScaleBytes => [lastOrThrown(indexed, [X], keptStateScaleBytes), lastOrThrown(indexed, [A2, X], keptStateScaleBytes)]),
    ).toStrictEqual([
      ['unreadable', 'unreadable'],
      [0, 0],
    ]);
  });
});

describe('a space refused for what it keeps, met again deeper', () => {
  // K, a Separation space over an ICCBased array naming the Display P3 profile, is refused at 15,731 bytes of keptStateScaleBytes for what it keeps, its alternate one level below it; Pattern spaces 60 0 R to 91 0 R, each over the next, the last over K, meet K 32 levels down, so that its alternate is 33.
  const page: TextPdf = {
    pages: [{ content: '0 0 1 1 re f' }],
    objects: [
      { number: 5, body: '[/Separation/Spot[/ICCBased 102 0 R]<</FunctionType 2/Domain[0 1]/C0[0 0 0]/C1[1 0.5 0]/N 1>>]' },
      ...Array.from({ length: 32 }, (_, index) => ({ number: 60 + index, body: `[/Pattern ${index === 31 ? '5' : String(61 + index)} 0 R]` })),
      P3,
    ],
  };
  const K: Lookup = { space: pdfReference(5, 0), components: [1], name: '/K' };
  const top: Lookup = { space: pdfReference(60, 0), components: [], name: '/P' };

  it('throws for the chain over it as alone', () => {
    expect([lastOrThrown(page, [K], 15_731), lastOrThrown(page, [top], 15_731), lastOrThrown(page, [K, top], 15_731)]).toStrictEqual([
      'unreadable',
      'color-space-depth',
      'color-space-depth',
    ]);
  });
});

describe('a device space refused by name, met again deeper', () => {
  // DeviceRGB under a DefaultRGB that is a DeviceN space over the Display P3 profile, which 13,000 bytes of keptStateScaleBytes refuse with it for what it keeps, the Default space one level below the name and its alternate two; Pattern spaces 60 0 R to 91 0 R, each over the next, the last over the name DeviceRGB, meet the name 32 levels down.
  const page: TextPdf = {
    pages: [{ content: '0 0 1 1 re f', resources: '/ColorSpace<</DefaultRGB 7 0 R>>' }],
    objects: [
      { number: 7, body: '[/DeviceN[/a/b/c][/ICCBased 102 0 R]8 0 R]' },
      { number: 8, body: streamBody('/FunctionType 4/Domain[0 1 0 1 0 1]/Range[0 1 0 1 0 1]', '{}') },
      ...Array.from({ length: 32 }, (_, index) => ({ number: 60 + index, body: `[/Pattern ${index === 31 ? '/DeviceRGB' : `${String(61 + index)} 0 R`}]` })),
      P3,
    ],
  };
  const name: Lookup = { space: pdfName('DeviceRGB'), components: RGB, name: '/N' };
  const top: Lookup = { space: pdfReference(60, 0), components: [], name: '/P' };

  it('throws for the chain over it as alone', () => {
    expect([lastOrThrown(page, [name], 13_000), lastOrThrown(page, [top], 13_000), lastOrThrown(page, [name, top], 13_000)]).toStrictEqual([
      'unreadable',
      'color-space-depth',
      'color-space-depth',
    ]);
  });
});

describe('an Indexed space over DeviceRGB under a DefaultRGB naming a profile', () => {
  // X, an Indexed space over the name DeviceRGB holding 10 zeros, under a DefaultRGB over the Display P3 profile: drawn from 5,036 bytes of keptStateScaleBytes, refused at 5,035, and kept at 2,518 bytes.
  const page: TextPdf = {
    pages: [{ content: '0 0 1 1 re f', resources: '/ColorSpace<</DefaultRGB 7 0 R>>' }],
    objects: [{ number: 7, body: '[/ICCBased 102 0 R]' }, { number: 8, body: `[/Indexed/DeviceRGB 1<ff000000ff00> ${zeros(10)}]` }, P3],
  };
  const X: Lookup = { space: pdfReference(8, 0), components: [1], name: '/X' };

  it('draws it from 5,036 bytes of keptStateScaleBytes', () => {
    expect(
      [5035, 5036].map(keptStateScaleBytes => {
        const { shown, kept } = resolved(page, [X], keptStateScaleBytes);
        return [shown[0], kept[0]];
      }),
    ).toStrictEqual([
      ['unreadable', 0],
      [0x00_ff_00, 2518],
    ]);
  });
});

describe('properties', () => {
  // Spaces that share profiles, kept parts and names: an ICCBased space, a Separation space over it and one over its own array naming the profile, an Indexed space over the ICCBased space, DeviceGray by name and through a reference with a CalGray Default space, a CalRGB space, a Pattern space over the Indexed space, and an Indexed space over a Separation space over an ICCBased space naming the sRGB2014 profile, each array of the last two holding 40 zeros, with that ICCBased space.
  const pool: TextPdf = {
    pages: [{ content: '0 0 1 1 re f', resources: '/ColorSpace<</DefaultGray[/CalGray<</WhitePoint[0.9505 1 1.089]>>(padding)]>>' }],
    objects: [
      { number: 5, body: '/DeviceGray' },
      { number: 7, body: '[/ICCBased 102 0 R]' },
      { number: 8, body: '[/Separation/Spot 7 0 R<</FunctionType 2/Domain[0 1]/C0[0 0 0]/C1[1 0.5 0]/N 1>>]' },
      { number: 9, body: '[/Separation/Ink[/ICCBased 102 0 R]<</FunctionType 2/Domain[0 1]/C0[0 0 0]/C1[0 0.5 1]/N 1>>]' },
      { number: 11, body: '[/Indexed 7 0 R 1<ff000000ff00>]' },
      { number: 12, body: '[/CalRGB<</WhitePoint[0.9505 1 1.089]>>]' },
      { number: 13, body: '[/Pattern 11 0 R]' },
      { number: 14, body: `[/Indexed 15 0 R 1<ff000000ff00> ${zeros(40)}]` },
      { number: 15, body: `[/Separation/Spot 16 0 R<</FunctionType 2/Domain[0 1]/C0[0 0 0]/C1[1 0.5 0]/N 1>> ${zeros(40)}]` },
      { number: 16, body: '[/ICCBased 103 0 R]' },
      P3,
      SRGB,
    ],
  };
  const lookups: ReadonlyArray<Lookup> = [
    { space: pdfReference(7, 0), components: [0.2, 0.4, 0.6], name: '/A' },
    { space: pdfReference(8, 0), components: [0.7], name: '/B' },
    { space: pdfReference(9, 0), components: [0.3], name: '/C' },
    { space: pdfReference(11, 0), components: [1], name: '/D' },
    DEVICE_GREY,
    REFERENCED_GREY,
    { space: pdfReference(12, 0), components: [0.2, 0.4, 0.6], name: '/E' },
    { space: pdfReference(13, 0), components: [], name: '/F' },
    { space: pdfReference(14, 0), components: [1], name: '/G' },
    { space: pdfReference(16, 0), components: RGB, name: '/H' },
  ];

  it('gives each lookup what it gives alone, whatever was resolved before it, at any keptStateScaleBytes', async () => {
    await fc.assert(
      fc.property(
        fc.array(fc.integer({ min: 0, max: lookups.length - 1 }), { minLength: 1, maxLength: 8 }),
        fc.integer({ min: 0, max: 40_000 }),
        (order, keptStateScaleBytes) => {
          const sequence = order.map(index => lookups[index]).filter(lookup => lookup !== undefined);
          const alone = sequence.map(lookup => resolved(pool, [lookup], keptStateScaleBytes).shown[0]);
          expect(resolved(pool, sequence, keptStateScaleBytes).shown).toStrictEqual(alone);
        },
      ),
    );
  });
});

// A names the 480-byte Display P3 profile, kept at 960 bytes. X is an Indexed space of 256 entries over a base of its own naming the profile, padded by a string of `padding` bytes: the base finds the profile kept and is kept, X's lookup and palette drop the kept spaces, and X keeps the profile afresh. At 16,000 bytes of keptStateScaleBytes the bound is 8,000 bytes in one space; X is drawn up to 3,933 bytes of padding, counting the bound exactly, and refused from 3,934.
const indexedOverHeldProfilePage = (padding: number): TextPdf => ({
  pages: [{ content: '0 0 1 1 re f' }],
  objects: [
    { number: 7, body: '[/ICCBased 103 0 R]' },
    { number: 9, body: `[/Indexed[/ICCBased 103 0 R(${'A'.repeat(padding)})]255 10 0 R]` },
    { number: 10, body: streamBody('', 'A'.repeat(768)) },
    iccObject(103, displayP3Bytes),
  ],
});

describe('an Indexed space over a base that found its ICC profile kept, past the kept spaces', () => {
  const A: Lookup = { space: pdfReference(7, 0), components: RGB, name: '/A' };
  const X: Lookup = { space: pdfReference(9, 0), components: [0], name: '/X' };
  it('keeps no more than the bound at the last padding drawn and refuses one past it', () => {
    expect(
      [3933, 3934].map(padding => resolved(indexedOverHeldProfilePage(padding), [A, X], 16_000)).map(({ shown, kept }) => [shown.slice(1), kept]),
    ).toStrictEqual([
      [[0x41_41_41], [2019, 8000]],
      [['unreadable'], [2019, 0]],
    ]);
  });
});

// T, an ICCBased space over the sRGB2014 profile, which the kept spaces count at 6,048 bytes once T is kept.
const HOLDS_PROFILE: Lookup = { space: pdfReference(7, 0), components: RGB, name: '/T' };
const DEVICE_RGB_NAME: Lookup = { space: pdfName('DeviceRGB'), components: RGB, name: '/D' };

// DeviceRGB under a DefaultRGB, 6 0 R, an Indexed space of one component over 12 0 R, which names the profile, whose lookup, 13 0 R, is a string of `length` bytes.
const indexedDefaultPage = (length: number): TextPdf => ({
  pages: [{ content: '0 0 1 1 re f', resources: '/ColorSpace<</DefaultRGB 6 0 R>>' }],
  objects: [
    { number: 6, body: '[/Indexed 12 0 R 1 13 0 R]' },
    { number: 7, body: '[/ICCBased 103 0 R]' },
    { number: 12, body: '[/ICCBased 103 0 R]' },
    { number: 13, body: `(${'x'.repeat(length)})` },
    SRGB,
  ],
});

describe('a space that reads, beside other objects, a profile the kept spaces hold', () => {
  // DeviceRGB, whose DefaultRGB, 6 0 R, names the profile: the Default space's part adds to the kept spaces only what it read beside the profile, 1,539 bytes, as the space alone counts.
  it('counts toward them what a Default space read beside the profile', () => {
    const page: TextPdf = {
      pages: [{ content: '0 0 1 1 re f', resources: '/ColorSpace<</DefaultRGB 6 0 R>>' }],
      objects: [{ number: 6, body: '[/ICCBased 103 0 R]' }, { number: 7, body: '[/ICCBased 103 0 R]' }, SRGB],
    };
    expect([resolved(page, [HOLDS_PROFILE, DEVICE_RGB_NAME]).kept, resolved(page, [DEVICE_RGB_NAME]).kept]).toStrictEqual([[6048, 7587], [6048]]);
  });

  // B, 8 0 R, names the profile through an array of its own, kept beneath P, a Pattern space, I, an Indexed space, and S, a Separation space: each counts toward the kept spaces what B counts there, 1,539 bytes, not what B counts alone, nothing.
  it('counts toward them what a space over a base that finds it kept holds', () => {
    const page: TextPdf = {
      pages: [{ content: '0 0 1 1 re f' }],
      objects: [
        { number: 7, body: '[/ICCBased 103 0 R]' },
        { number: 8, body: '[/ICCBased 103 0 R]' },
        { number: 9, body: '[/Indexed 8 0 R 1<ff000000ff00>]' },
        { number: 10, body: '[/Pattern 8 0 R]' },
        { number: 11, body: '[/Separation/Spot 8 0 R<</FunctionType 2/Domain[0 1]/C0[0 0 0]/C1[1 0.5 0]/N 1>>]' },
        SRGB,
      ],
    };
    const P: Lookup = { space: pdfReference(10, 0), components: [], name: '/P' };
    const I: Lookup = { space: pdfReference(9, 0), components: [1], name: '/I' };
    const S: Lookup = { space: pdfReference(11, 0), components: [1], name: '/S' };
    expect([resolved(page, [HOLDS_PROFILE, P]).kept, resolved(page, [HOLDS_PROFILE, I]).kept, resolved(page, [HOLDS_PROFILE, S]).kept]).toStrictEqual([
      [6048, 9126],
      [6048, 9140],
      [6048, 14_973],
    ]);
  });

  // P, a Pattern space over B, whose array holds 600 zeros: alone, the kept spaces hold P without B below 390,156 bytes of keptStateScaleBytes, 100,563 bytes, and both from there, 195,078; after T, up to 402,251, P with what B holds there passes the bound beside T and B and drops them, leaving P's 100,563 bytes, and from 402,252 T stays kept beside B and P, 201,126.
  it('drops them for what a Pattern space over a base that finds it kept holds', () => {
    const page: TextPdf = {
      pages: [{ content: '0 0 1 1 re f' }],
      objects: [
        { number: 7, body: '[/ICCBased 103 0 R]' },
        { number: 8, body: `[/ICCBased 103 0 R ${zeros(600)}]` },
        { number: 10, body: '[/Pattern 8 0 R]' },
        SRGB,
      ],
    };
    const P: Lookup = { space: pdfReference(10, 0), components: [], name: '/P' };
    expect(
      [390_155, 390_156, 402_251, 402_252].map(keptStateScaleBytes => [
        resolved(page, [HOLDS_PROFILE, P], keptStateScaleBytes).kept,
        resolved(page, [P], keptStateScaleBytes).kept,
      ]),
    ).toStrictEqual([
      [[6048, 100_563], [100_563]],
      [[6048, 100_563], [195_078]],
      [[6048, 100_563], [195_078]],
      [[6048, 201_126], [195_078]],
    ]);
  });

  // The Default space, with a lookup of 14,380 bytes, counts 20,006 bytes with the profile, which T holds: it is refused for the bound at 40,011 bytes of keptStateScaleBytes and read whole from 40,012, after T as alone, and either way ignored as a space of one component, DeviceRGB drawn as sRGB.
  it('refuses a Default space that passes the bound with the profile as it does alone', () => {
    const unusable = 'default-space-unusable: colour space /DefaultRGB (6 0 R): the Default space for DeviceRGB is not a colour space of 3 components';
    const refused = ['colour-space-unreadable:color-space-bytes colour space /DefaultRGB (6 0 R): the colour space counts more than 20005 bytes', unusable];
    expect(
      [40_011, 40_012].map(keptStateScaleBytes => afterAndAlone(indexedDefaultPage(14_380), [HOLDS_PROFILE], DEVICE_RGB_NAME, keptStateScaleBytes)),
    ).toStrictEqual([
      { after: { shown: 0x33_66_99, warnings: refused }, alone: { shown: 0x33_66_99, warnings: refused } },
      { after: { shown: 0x33_66_99, warnings: [unusable] }, alone: { shown: 0x33_66_99, warnings: [unusable] } },
    ]);
  });
});

describe('a space that reads its own object again after the document parsed it again', () => {
  // X, 5 0 R, and the DefaultRGB, 6 0 R, are each an Indexed space whose lookup is its own reference, read again after their base, 20 0 R, whose 200,000 spaces push it out of the document's 65,536 bytes of parsed objects; each counts its own object once, 807 bytes, and is refused at 1,613 bytes of keptStateScaleBytes and kept from 1,614.
  const page: TextPdf = {
    pages: [{ content: '0 0 1 1 re f', resources: '/ColorSpace<</DefaultRGB 6 0 R>>' }],
    objects: [
      { number: 5, body: '[/Indexed 20 0 R 0 5 0 R]' },
      { number: 6, body: '[/Indexed 20 0 R 0 6 0 R]' },
      { number: 20, body: `[/CalRGB 21 0 R${' '.repeat(200_000)}]` },
      { number: 21, body: '<</WhitePoint[0.9505 1 1.089]>>' },
    ],
  };
  const X: Lookup = { space: pdfReference(5, 0), components: [0], name: '/X' };

  it('counts it once', () => {
    expect(
      [1613, 1614].flatMap(keptStateScaleBytes => [
        resolved(page, [X], keptStateScaleBytes, 65_536).kept[0],
        resolved(page, [DEVICE_RGB_NAME], keptStateScaleBytes, 65_536).kept[0],
      ]),
    ).toStrictEqual([0, 0, 807, 807]);
  });
});

describe('a DeviceN space over a base that finds kept the profile the kept spaces hold', () => {
  // N, 11 0 R, a DeviceN space of one colorant over B, which names the profile through an array of its own.
  const page: TextPdf = {
    pages: [{ content: '0 0 1 1 re f' }],
    objects: [
      { number: 7, body: '[/ICCBased 103 0 R]' },
      { number: 8, body: '[/ICCBased 103 0 R]' },
      { number: 11, body: '[/DeviceN[/Spot] 8 0 R<</FunctionType 2/Domain[0 1]/C0[0 0 0]/C1[1 0.5 0]/N 1>>]' },
      SRGB,
    ],
  };
  const N: Lookup = { space: pdfReference(11, 0), components: [1], name: '/N' };

  // N counts toward the kept spaces what B counts there beside T, not what B counts alone.
  it('counts toward them what its alternate holds there', () => {
    expect([resolved(page, [HOLDS_PROFILE, N]).kept, resolved(page, [N]).kept]).toStrictEqual([[6048, 14_973], [11_895]]);
  });
});

describe('a part refused after its base found kept a profile the kept spaces hold', () => {
  // DeviceRGB under a DefaultRGB, 6 0 R, an Indexed space over 8 0 R, an Indexed space over the profile, whose lookup, 10 0 R, is refused for the bound after its base found the profile kept; 6 0 R then reads 12 0 R and is refused for 13 0 R. The profile's decoded bytes the refused part counted leave the count with it, so that 12 0 R drops T below a bound of 136,615 bytes: T stays kept from 273,230 bytes of keptStateScaleBytes, whose bound that is.
  it('drops the kept spaces for what the part counted beside the profile as for anything else it counted', () => {
    const page: TextPdf = {
      pages: [{ content: '0 0 1 1 re f', resources: '/ColorSpace<</DefaultRGB 6 0 R>>' }],
      objects: [
        { number: 6, body: `[/Indexed 8 0 R 12 0 R 13 0 R ${zeros(10)}]` },
        { number: 7, body: '[/ICCBased 103 0 R]' },
        { number: 8, body: '[/Indexed[/ICCBased 103 0 R]1 10 0 R]' },
        { number: 10, body: `[${zeros(3000)}]` },
        { number: 12, body: `[${zeros(800)}]` },
        { number: 13, body: `[${zeros(3000)}]` },
        SRGB,
      ],
    };
    expect(
      [267_180, 267_182, 273_228, 273_230].map(keptStateScaleBytes => resolved(page, [HOLDS_PROFILE, DEVICE_RGB_NAME], keptStateScaleBytes).kept),
    ).toStrictEqual([
      [6048, 0],
      [6048, 0],
      [6048, 0],
      [6048, 6048],
    ]);
  });
});

// B, 8 0 R, names the profile T holds through an array of its own holding `basePadding` zeros, and X, 9 0 R, a space `space` over B, holds `padding`.
const spaceOverPaddedBase = (space: string, basePadding: number, padding: number): TextPdf => ({
  pages: [{ content: '0 0 1 1 re f' }],
  objects: [
    { number: 7, body: '[/ICCBased 103 0 R]' },
    { number: 8, body: `[/ICCBased 103 0 R ${zeros(basePadding)}]` },
    { number: 9, body: `[${space} ${zeros(padding)}]` },
    SRGB,
  ],
});

describe('a space whose build drops the kept spaces after its part found the profile they hold', () => {
  // Below 262,144 bytes of keptStateScaleBytes one space is kept: after T, building or keeping B drops T, and X's build or its keep drops B, so that X, kept on its own, counts what it counts alone wherever the kept spaces are dropped. At the default, T and B stay kept beside X, which counts what it read beside the profile T holds.
  const X: Lookup = { space: pdfReference(9, 0), components: [1], name: '/X' };
  // The bytes the kept spaces count after T and X, and after X alone, at each keptStateScaleBytes, undefined for the default.
  const afterAndAloneKept = (input: TextPdf, keptStateScaleBytes: ReadonlyArray<number | undefined>) =>
    keptStateScaleBytes.map(bytes => [resolved(input, [HOLDS_PROFILE, X], bytes).kept, resolved(input, [X], bytes).kept]);

  // With 20 zeros in B and 40 in X, the kept spaces count X alone at 14,119 bytes with the profile: it is refused at 28,236 bytes of keptStateScaleBytes and drawn from 28,238, its lookup and palette dropping B as they are counted up to 28,586 and keeping it dropping B from 28,588. With 60 zeros in B and none in X, they count it at 15,955 bytes, and it is refused at 31,908 and drawn from 31,910, and its lookup and palette drop B up to 54,186 and keeping it from 54,188.
  it('counts an Indexed space whose lookup and palette drop them as it counts alone', () => {
    const indexed = `/Indexed 8 0 R 255<${'00'.repeat(768)}>`;
    expect([
      afterAndAloneKept(spaceOverPaddedBase(indexed, 20, 40), [28_236, 28_238, 28_586, 28_588, undefined]),
      afterAndAloneKept(spaceOverPaddedBase(indexed, 60, 0), [31_908, 31_910, 54_186, 54_188, undefined]),
    ]).toStrictEqual([
      [
        [[6048, 0], [0]],
        [[6048, 14_119], [14_119]],
        [[6048, 14_119], [14_119]],
        [[6048, 14_119], [14_119]],
        [[6048, 18_858], [15_834]],
      ],
      [
        [[6048, 0], [0]],
        [[6048, 15_955], [15_955]],
        [[6048, 15_955], [15_955]],
        [[6048, 15_955], [15_955]],
        [[6048, 30_118], [24_070]],
      ],
    ]);
  });

  // With 30 zeros in B and 60 in X, the kept spaces count X alone at 19,077 bytes with the profile: it is refused at 38,152 bytes of keptStateScaleBytes and drawn from 38,154, its tint transform dropping B as it is counted up to 43,096 and keeping it dropping B from 43,098. With 100 zeros in B and none in X, they count it at 26,410 bytes, and it is refused at 52,818 and drawn from 52,820, and its tint transform drops B up to 87,896 and keeping it from 87,898.
  it('counts a Separation space whose tint transform drops them as it counts alone', () => {
    const separation = '/Separation/Spot 8 0 R<</FunctionType 2/Domain[0 1]/C0[0 0 0]/C1[1 0.5 0]/N 1>>';
    expect([
      afterAndAloneKept(spaceOverPaddedBase(separation, 30, 60), [38_152, 38_154, 43_096, 43_098, undefined]),
      afterAndAloneKept(spaceOverPaddedBase(separation, 100, 0), [52_818, 52_820, 87_896, 87_898, undefined]),
    ]).toStrictEqual([
      [
        [[6048, 0], [0]],
        [[6048, 19_077], [19_077]],
        [[6048, 19_077], [19_077]],
        [[6048, 19_077], [19_077]],
        [[6048, 25_416], [22_392]],
      ],
      [
        [[6048, 0], [0]],
        [[6048, 26_410], [26_410]],
        [[6048, 26_410], [26_410]],
        [[6048, 26_410], [26_410]],
        [[6048, 46_973], [40_925]],
      ],
    ]);
  });

  // With 30 zeros in B and 60 in X, the kept spaces count X alone at 19,234 bytes with the profile: it is refused at 38,466 bytes of keptStateScaleBytes and drawn from 38,468, its tint transform dropping B as it is counted up to 43,096 and keeping it dropping B from 43,098. With 100 zeros in B and none in X, they count it at 26,410 bytes, and it is refused at 52,818 and drawn from 52,820, and its tint transform drops B up to 87,896 and keeping it from 87,898.
  it('counts a DeviceN space whose tint transform drops them as it counts alone', () => {
    const deviceN = '/DeviceN[/Spot] 8 0 R<</FunctionType 2/Domain[0 1]/C0[0 0 0]/C1[1 0.5 0]/N 1>>';
    expect([
      afterAndAloneKept(spaceOverPaddedBase(deviceN, 30, 60), [38_466, 38_468, 43_096, 43_098, undefined]),
      afterAndAloneKept(spaceOverPaddedBase(deviceN, 100, 0), [52_818, 52_820, 87_896, 87_898, undefined]),
    ]).toStrictEqual([
      [
        [[6048, 0], [0]],
        [[6048, 19_234], [19_234]],
        [[6048, 19_234], [19_234]],
        [[6048, 19_234], [19_234]],
        [[6048, 25_573], [22_549]],
      ],
      [
        [[6048, 0], [0]],
        [[6048, 26_410], [26_410]],
        [[6048, 26_410], [26_410]],
        [[6048, 26_410], [26_410]],
        [[6048, 46_973], [40_925]],
      ],
    ]);
  });

  // P, 10 0 R, a Pattern space over I, 9 0 R, an Indexed space over B, whose array holds 300 zeros. From 262,144 bytes of keptStateScaleBytes two spaces are kept: after T, B is kept beside T and keeping I drops them, so that I counts what it counts alone, 48,307 bytes beside its base (100,870 less 52,563), and P, whose build began before that drop, counts what it counts alone, 54,355 bytes with the profile, beside I: 102,662 in all, up to 393,214. Below 262,144 one space is kept, and from 393,216 three are and keeping P drops T, B and I; either way P is left on its own.
  it('counts a Pattern space over a space whose keep drops them as it counts alone', () => {
    const pattern: TextPdf = {
      pages: [{ content: '0 0 1 1 re f' }],
      objects: [
        { number: 7, body: '[/ICCBased 103 0 R]' },
        { number: 8, body: `[/ICCBased 103 0 R ${zeros(300)}]` },
        { number: 9, body: `[/Indexed 8 0 R 255<${'00'.repeat(768)}>]` },
        { number: 10, body: '[/Pattern 9 0 R]' },
        SRGB,
      ],
    };
    const B: Lookup = { space: pdfReference(8, 0), components: RGB, name: '/B' };
    const I: Lookup = { space: pdfReference(9, 0), components: [1], name: '/I' };
    const P: Lookup = { space: pdfReference(10, 0), components: [], name: '/P' };
    expect(
      [262_142, 262_144, 393_214, 393_216].map(bytes => [resolved(pattern, [HOLDS_PROFILE, P], bytes).kept, resolved(pattern, [B, I, P], bytes).kept]),
    ).toStrictEqual([
      [
        [6048, 54_355],
        [52_563, 54_355, 54_355],
      ],
      [
        [6048, 102_662],
        [52_563, 100_870, 54_355],
      ],
      [
        [6048, 102_662],
        [52_563, 100_870, 54_355],
      ],
      [
        [6048, 54_355],
        [52_563, 100_870, 149_177],
      ],
    ]);
  });
});

// P, 10 0 R, a Pattern space over I, 9 0 R, an Indexed space over B, 8 0 R, which names the profile T holds through an array holding `basePadding` zeros.
const patternOverIndexed = (basePadding: number): TextPdf => ({
  pages: [{ content: '0 0 1 1 re f' }],
  objects: [
    { number: 7, body: '[/ICCBased 103 0 R]' },
    { number: 8, body: `[/ICCBased 103 0 R ${zeros(basePadding)}]` },
    { number: 9, body: `[/Indexed 8 0 R 255<${'00'.repeat(768)}>]` },
    { number: 10, body: '[/Pattern 9 0 R]' },
    SRGB,
  ],
});

describe('a space over one kept after the kept spaces were dropped as it was built or kept', () => {
  const B: Lookup = { space: pdfReference(8, 0), components: RGB, name: '/B' };
  const I: Lookup = { space: pdfReference(9, 0), components: [1], name: '/I' };
  const P: Lookup = { space: pdfReference(10, 0), components: [], name: '/P' };

  // From 262,144 bytes of keptStateScaleBytes two spaces are kept: after T and B, keeping I drops them when B holds 300 zeros, and I's lookup and palette drop them as they are counted when B holds 380, so that I counts what it counts alone; P, built over I, which it finds kept, then counts from it what I counts alone, and the kept spaces end where they end after T and P, whose build reads I, up to 393,214. Below 262,144 one space is kept, and from 393,216 three are and keeping P drops T, B and I.
  it('counts from it what it counts alone', () => {
    expect(
      [300, 380].map(basePadding =>
        [262_142, 262_144, 393_214, 393_216].map(keptStateScaleBytes => [
          resolved(patternOverIndexed(basePadding), [HOLDS_PROFILE, B, I, P], keptStateScaleBytes).kept,
          resolved(patternOverIndexed(basePadding), [HOLDS_PROFILE, P], keptStateScaleBytes).kept,
        ]),
      ),
    ).toStrictEqual([
      [
        [
          [6048, 52_563, 54_355, 54_355],
          [6048, 54_355],
        ],
        [
          [6048, 55_587, 54_355, 102_662],
          [6048, 102_662],
        ],
        [
          [6048, 55_587, 54_355, 102_662],
          [6048, 102_662],
        ],
        [
          [6048, 55_587, 106_918, 54_355],
          [6048, 54_355],
        ],
      ],
      [
        [
          [6048, 65_363, 67_155, 67_155],
          [6048, 67_155],
        ],
        [
          [6048, 68_387, 67_155, 128_262],
          [6048, 128_262],
        ],
        [
          [6048, 68_387, 67_155, 128_262],
          [6048, 128_262],
        ],
        [
          [6048, 68_387, 132_518, 67_155],
          [6048, 67_155],
        ],
      ],
    ]);
  });
});

// A Separation space over the space `base` whose array holds `padding` zeros after its tint transform.
const separationOver = (base: number, padding: number): string =>
  `[/Separation/Spot ${String(base)} 0 R<</FunctionType 2/Domain[0 1]/C0[0 0 0]/C1[1 0.5 0]/N 1>> ${zeros(padding)}]`;

describe('a space built over kept spaces that a resolver keeping nothing would hold or drop', () => {
  const W: Lookup = { space: pdfReference(8, 0), components: [1], name: '/W' };
  // What W gives alone at each keptStateScaleBytes, with the bytes the kept spaces count after it and the warnings.
  const alone = (page: TextPdf, keptStateScaleBytes: ReadonlyArray<number>) => keptStateScaleBytes.map(bytes => resolved(page, [W], bytes));

  // Y, 7 0 R, an ICCBased space whose array holds 100 zeros, is kept at 20,563 bytes with the profile; W, an Indexed space over Y whose array holds 150 zeros, reads 24,909 bytes, and its lookup and palette, with what Y holds, count 14,529. At 70,184 bytes of keptStateScaleBytes, a bound of 35,092, Y and the lookup and palette reach the bound exactly and Y stays, so that W counts what it read beside the profile Y holds and is kept on its own with the profile at 30,957 bytes; at 70,182 they pass the bound and Y is dropped, so that W counts what it read without the profile it adds, 24,909 bytes with it. W is drawn at both.
  it('counts an Indexed space whose lookup and palette reach the bound beside its base as a resolver that keeps nothing would', () => {
    const page: TextPdf = {
      pages: [{ content: '0 0 1 1 re f' }],
      objects: [{ number: 7, body: `[/ICCBased 103 0 R ${zeros(100)}]` }, { number: 8, body: `[/Indexed 7 0 R 1<ff000000ff00> ${zeros(150)}]` }, SRGB],
    };
    expect(alone(page, [70_182, 70_184])).toStrictEqual([
      { shown: [0x00_ff_00], kept: [24_909], warnings: [] },
      { shown: [0x00_ff_00], kept: [30_957], warnings: [] },
    ]);
  });

  // The same pair with W's array holding 180 zeros, so that W reads 29,709 bytes: at 70,182 Y is dropped and W is kept at 29,709, within the bound of 35,091; at 70,184 Y stays, and W, counted with the profile Y holds at 6,048 bytes more, passes the bound of 35,092 and is refused. Whether a space is refused is therefore not monotone in keptStateScaleBytes.
  it('refuses an Indexed space at a keptStateScaleBytes above one that draws it when only the larger keeps its base', () => {
    const page: TextPdf = {
      pages: [{ content: '0 0 1 1 re f' }],
      objects: [{ number: 7, body: `[/ICCBased 103 0 R ${zeros(100)}]` }, { number: 8, body: `[/Indexed 7 0 R 1<ff000000ff00> ${zeros(180)}]` }, SRGB],
    };
    expect(alone(page, [70_182, 70_184])).toStrictEqual([
      { shown: [0x00_ff_00], kept: [29_709], warnings: [] },
      {
        shown: ['unreadable'],
        kept: [0],
        warnings: ['colour-space-unreadable:color-space-bytes colour space /W: the colour space counts more than 35092 bytes'],
      },
    ]);
  });

  // Y, 7 0 R, an ICCBased space whose array holds 360 zeros, is kept at 62,163 bytes with the profile, X, a Separation space over Y, at 61,962 beside it, and W, an Indexed space over X whose array holds 600 zeros, reads 96,905 bytes, its lookup and palette counting 61,972 with what X holds. Below 262,144 bytes of keptStateScaleBytes one space is kept: keeping X drops Y, leaving X at 68,010 bytes with the profile, which with W's lookup and palette stays within the bound of 131,071 at 262,142, so that W counts what it read beside the profile X holds, 102,953 bytes with it. From 262,144 two are kept: Y stays beside X, 124,125 bytes, and W's lookup and palette pass the bound of 131,072 beside them and drop them, so that W counts what it read without the profile it adds, 96,905 bytes with it. W is drawn at both.
  it('counts an Indexed space over two kept levels as a resolver that keeps one space and one that keeps two would', () => {
    const page: TextPdf = {
      pages: [{ content: '0 0 1 1 re f' }],
      objects: [
        { number: 7, body: `[/ICCBased 103 0 R ${zeros(360)}]` },
        { number: 9, body: separationOver(7, 0) },
        { number: 8, body: `[/Indexed 9 0 R 1<00ff> ${zeros(600)}]` },
        SRGB,
      ],
    };
    expect(alone(page, [262_142, 262_144])).toStrictEqual([
      { shown: [0xff_80_00], kept: [102_953], warnings: [] },
      { shown: [0xff_80_00], kept: [96_905], warnings: [] },
    ]);
  });

  // Y, 7 0 R, an ICCBased space whose array holds 420 zeros, is kept at 71,763 bytes with the profile, X, a Separation space over Y, at 71,562 beside it, V, an Indexed space over X whose array holds 447 zeros, at 72,425, and W, an Indexed space over V whose array holds 1,290 zeros, reads 207,305 bytes, its lookup and palette counting 72,435 with what V holds; three spaces are kept. V's base being Indexed is outside ISO 32000-1:2008, 8.6.6.3, which the resolver reads all the same: no space the clause allows nests three kept levels below a space that counts its lookup or tint transform after its base, which a bound reached by keeping the third level needs. At 431,500 bytes of keptStateScaleBytes, a bound of 215,750, keeping V beside Y and X reaches the bound exactly and they stay, and W's lookup and palette pass it beside them and drop them, so that W counts what it read without the profile it adds, 207,305 bytes with it; at 431,498 keeping V passes the bound and drops Y and X, leaving V at 78,473 bytes, beside which W's lookup and palette stay within the bound, so that W counts what it read beside the profile V holds, 213,353 bytes with it. W is drawn at both.
  it('counts an Indexed space over three kept levels whose third reaches the bound as a resolver that keeps nothing would', () => {
    const page: TextPdf = {
      pages: [{ content: '0 0 1 1 re f' }],
      objects: [
        { number: 7, body: `[/ICCBased 103 0 R ${zeros(420)}]` },
        { number: 9, body: separationOver(7, 0) },
        { number: 10, body: `[/Indexed 9 0 R 1<00ff> ${zeros(447)}]` },
        { number: 8, body: `[/Indexed 10 0 R 1<0001> ${zeros(1290)}]` },
        SRGB,
      ],
    };
    expect(alone(page, [431_498, 431_500])).toStrictEqual([
      { shown: [0], kept: [213_353], warnings: [] },
      { shown: [0], kept: [207_305], warnings: [] },
    ]);
  });
});

describe('a space over a base that finds kept the profile the kept spaces hold, at the bound where a resolver keeping nothing drops that base', () => {
  // I, 10 0 R, an Indexed space of 256 entries over X, a Separation space whose array holds 766 zeros, over B, which names the profile through an array of its own holding 385 zeros. A resolver that keeps nothing keeps B at 66,163 bytes with the profile, and X's tint transform with what B holds counts 65,962: together they reach the bound at 264,250 bytes of keptStateScaleBytes, where B stays and X counts what it read, 125,989 bytes, beside the profile, and pass it at 264,248, where B is dropped as X is built and X counts what it read without the profile it adds. After T, B finds the profile kept, which the kept spaces count from what they hold, and I is drawn or refused, with its warnings, as alone at both.
  it('draws or refuses it as alone', () => {
    const page: TextPdf = {
      pages: [{ content: '0 0 1 1 re f' }],
      objects: [
        { number: 7, body: '[/ICCBased 103 0 R]' },
        { number: 8, body: `[/ICCBased 103 0 R ${zeros(385)}]` },
        { number: 9, body: separationOver(8, 766) },
        { number: 10, body: `[/Indexed 9 0 R 255<${'00'.repeat(256)}>]` },
        SRGB,
      ],
    };
    const I: Lookup = { space: pdfReference(10, 0), components: [0], name: '/I' };
    const results = [264_248, 264_250].map(keptStateScaleBytes => afterAndAlone(page, [HOLDS_PROFILE], I, keptStateScaleBytes));
    expect(results.map(result => result.after)).toStrictEqual(results.map(result => result.alone));
  });
});
