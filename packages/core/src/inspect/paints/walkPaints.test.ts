import type { InspectWarning } from '../../content/inspectWarning.ts';
import type { LoadedDocument, LoadOptions } from '../../document/loadDocument.ts';
import type { TestObject } from '../../testing/pdfBuilder.ts';
import type { TestPage } from '../../testing/textPdf.ts';
import type { PagePaint, PaintColour, PaintWalk, WalkPaintsOptions } from './walkPaints.ts';

import * as fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';

import { createBudget } from '../../document/budget.ts';
import { gray } from '../../document/color.ts';
import { internalsOf } from '../../document/documentInternals.ts';
import { loadDocument } from '../../document/loadDocument.ts';
import { createDocument } from '../../document/pdfDocument.ts';
import { rect } from '../../document/rect.ts';
import { InvalidArgumentError } from '../../error/invalidArgumentError.ts';
import { ParseError } from '../../error/parseError.ts';
import { ResourceLimitError } from '../../error/resourceLimitError.ts';
import { MAX_FONT_CACHE_BYTES } from '../../font/boundedFonts.ts';
import { pt } from '../../length/length.ts';
import { pdfDictionary, pdfName, pdfReference } from '../../object/pdfObject.ts';
import { currentMeter, withOperation } from '../../operation/operation.ts';
import { buildPdf, latin1Bytes, latin1Text, streamBody } from '../../testing/pdfBuilder.ts';
import { textPdfBytes } from '../../testing/textPdf.ts';
import {
  UNREADABLE_CONTENT_WARNINGS,
  UNREADABLE_RESOURCES_WARNINGS,
  unreadableContentDocument,
  unreadableResourcesDocument,
} from '../../testing/unreadableContent.ts';
import { listColorants } from '../colorants/listColorants.ts';
import { listFonts } from '../fonts/listFonts.ts';
import { listOptionalContent } from '../optionalContent/listOptionalContent.ts';
import { extractText } from '../text/extractText.ts';

import { walkPaints } from './walkPaints.ts';

// Group Off (object 10) is off in the default configuration.
const CATALOG = '/OCProperties<</OCGs[10 0 R]/D<</OFF[10 0 R]>>>>';
const GROUPS: ReadonlyArray<TestObject> = [{ number: 10, body: '<</Type/OCG/Name(Off)>>' }];
const PROPERTIES = '/Properties<</Off 10 0 R>>';
// Groups Off (10) and Off2 (12) off, On (11) on.
const ALL_GROUPS = '/OCProperties<</OCGs[10 0 R 11 0 R 12 0 R]/D<</OFF[10 0 R 12 0 R]>>>>';

const FILL = '0 0 10 10 re f';

// Text as ASCIIHexDecode data.
const hex = (text: string): string => `${[...latin1Bytes(text)].map(byte => byte.toString(16).padStart(2, '0')).join('')}>`;

interface Walked {
  readonly paints: ReadonlyArray<PagePaint>;
  readonly walk: PaintWalk;
}

const walkOnce = (bytes: Uint8Array, options: WalkPaintsOptions): Walked => {
  const paints: Array<PagePaint> = [];
  const result = walkPaints(
    loadDocument(bytes),
    0,
    paint => {
      paints.push(paint);
      return undefined;
    },
    options,
  );
  return { paints, walk: result };
};

// What a caller judging a page reads from a walk: the paints as a set, without what only a paint at its place carries, whether the walk is complete and the codes of its warnings.
const POSITIONAL: ReadonlySet<string> = new Set(['sequence', 'transform', 'sources', 'markedContent', 'optionalContentGroups']);
interface Judgement {
  readonly paints: ReadonlyArray<string>;
  readonly complete: boolean;
  readonly stopped: boolean;
  readonly warnings: ReadonlyArray<string>;
}
const judged = ({ paints, walk: result }: Walked): Judgement => ({
  paints: [...new Set(paints.map(paint => JSON.stringify(Object.entries(paint).filter(([key]) => !POSITIONAL.has(key)))))].toSorted(),
  complete: result.complete,
  stopped: result.stopped,
  warnings: [...new Set(result.warnings.map(warning => warning.code))].toSorted(),
});

// Walks the page, and, unless `options` choose how forms are walked, walks it again walking each form once for each state and expects the same judgement.
const walk = (page: TestPage, objects: ReadonlyArray<TestObject> = [], options: WalkPaintsOptions = {}, catalog = CATALOG): Walked => {
  const bytes = textPdfBytes({ pages: [page], objects: [...GROUPS, ...objects], catalog });
  const walked = walkOnce(bytes, options);
  if (options.forms === undefined) {
    expect(judged(walkOnce(bytes, { ...options, forms: 'once-per-state' }))).toStrictEqual(judged(walked));
  }
  return walked;
};

const inspectRunLengthMask = (width: number, runLengthData: string): PaintWalk => {
  const content = `BI /IM true /W ${String(width)} /H 1 /F /RL ID ${runLengthData}\nEI`;
  return walkPaints(loadDocument(textPdfBytes({ pages: [{ content, resources: '' }] }), { maxDecodedBytes: 128 }), 0, () => undefined);
};

const round = (value: number): number => Math.round(value * 1e4) / 1e4;

// A colour as its family, with its colorants, and its components, then its alternate after an arrow.
const colourOf = ({ space, components, alternate }: PaintColour): string => {
  let family: string = space.family;
  if (space.family === 'Separation') {
    family = `Separation(${space.colorant ?? '(invalid UTF-8)'})`;
  } else if (space.family === 'DeviceN') {
    family = `DeviceN(${space.colorants.map(name => name ?? '(invalid UTF-8)').join(',')})`;
  }
  const own = `${family} ${components.map(value => String(round(value))).join(' ')}`;
  return alternate === undefined ? own : `${own} -> ${colourOf(alternate)}`;
};

// A paint as its operation, its mark, and its colour or reason.
const describePaint = (paint: PagePaint): string => {
  if (paint.mark === 'none') {
    return `${paint.operation} none ${paint.noMarkBecause}`;
  }
  if (paint.mark === 'unknown') {
    return `${paint.operation} unknown ${paint.unknownBecause}${paint.colour === undefined ? '' : ` [${colourOf(paint.colour)}]`}`;
  }
  return `${paint.operation} ${colourOf(paint.colour)}`;
};

const described = (page: TestPage, objects: ReadonlyArray<TestObject> = [], options: WalkPaintsOptions = {}): Array<string> =>
  walk(page, objects, options).paints.map(paint => describePaint(paint));

const form = (number: number, content: string, dictionary = ''): TestObject => ({
  number,
  body: streamBody(`/Type/XObject/Subtype/Form/BBox[0 0 100 100]/Resources<<>>${dictionary}`, content),
});

// A Type 3 font, object 100, whose glyphs a and b have the procedures given.
const TYPE3 = (procedures: string): TestObject => ({
  number: 100,
  body: `<</Type/Font/Subtype/Type3/FontBBox[0 0 1000 1000]/FontMatrix[0.001 0 0 0.001 0 0]/CharProcs<<${procedures}>>/Encoding<</Differences[97/a/b]>>/FirstChar 97/LastChar 98/Widths[1000 1000]/Resources<<>>>>`,
});

describe('the paints of a page', () => {
  it('reports a fill and stroke as two paints, fill first, each in its own colour', () => {
    expect(described({ content: `0 0 1 RG 1 0 0 rg ${FILL.replace(' f', ' B')}` })).toStrictEqual(['fill DeviceRGB 1 0 0', 'stroke DeviceRGB 0 0 1']);
  });

  it('reports the paints of a form each time it is drawn, under the transform where it is drawn', () => {
    const { paints } = walk({ content: '/F Do 2 0 0 2 0 0 cm /F Do', resources: '/XObject<</F 100 0 R>>' }, [form(100, `1 g ${FILL}`, '/Matrix[1 0 0 1 5 0]')]);
    expect(paints.map(paint => [describePaint(paint), paint.transform, paint.sources, paint.sequence])).toStrictEqual([
      ['fill DeviceGray 1', [1, 0, 0, 1, 5, 0], [{ kind: 'page' }, { kind: 'form', objectNumber: 100 }], 0],
      ['fill DeviceGray 1', [2, 0, 0, 2, 10, 0], [{ kind: 'page' }, { kind: 'form', objectNumber: 100 }], 1],
    ]);
  });

  it('gives text that fills and strokes a fill and a stroke paint, in mode 2 fill first', () => {
    const page: TestPage = { content: 'BT /F1 10 Tf 0 0 1 RG 1 0 0 rg 2 Tr (A) Tj 1 Tr (A) Tj 3 Tr (A) Tj ET', resources: '/Font<</F1 100 0 R>>' };
    expect(described(page, [{ number: 100, body: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>' }])).toStrictEqual([
      'text-fill DeviceRGB 1 0 0',
      'text-stroke DeviceRGB 0 0 1',
      'text-stroke DeviceRGB 0 0 1',
    ]);
  });

  it('paints in the initial colour of a selected space, a Default space for a device space, and an Indexed space through its palette', () => {
    const spaces =
      '/ColorSpace<</DefaultGray[/Separation/Spot/DeviceCMYK 100 0 R]/I1[/Indexed/DeviceRGB 1<000000FF0000>]/I2[/Indexed/DeviceRGB 1<0000000000FF>]/Lab[/Lab<</WhitePoint[0.9505 1 1.089]/Range[-50 50 10 80]>>]>>';
    const content = [
      '/DeviceCMYK cs',
      FILL,
      '1 g',
      FILL,
      '/I1 cs 1 sc',
      FILL,
      '/I2 cs 1 sc',
      FILL,
      '/I1 cs 0.6 sc',
      FILL,
      '/I1 cs 2 sc',
      FILL,
      '/Lab cs',
      FILL,
    ].join(' ');
    const { paints } = walk({ content, resources: spaces }, [{ number: 100, body: '<</FunctionType 2/Domain[0 1]/C0[0 0 0 0]/C1[0 0.5 1 0]/N 1>>' }]);
    // ISO 32000-1:2008, 8.6.8, Table 74: a CMYK space starts at [0 0 0 1]; 8.6.5.6: DefaultGray replaces DeviceGray; 8.6.6.3: an index selects a palette entry, rounded, and one past hival is not resolved; Table 65 clamps a Lab space's initial 0 into its Range.
    expect([paints.map(paint => describePaint(paint)), paints.map(paint => (paint.mark === 'colour' ? paint.colour.substituted : undefined))]).toStrictEqual([
      [
        'fill DeviceCMYK 0 0 0 1',
        'fill unknown default-colour-space [Separation(Spot) 1 -> DeviceCMYK 0 0.5 1 0]',
        'fill DeviceRGB 1 0 0',
        'fill DeviceRGB 0 0 1',
        'fill DeviceRGB 1 0 0',
        'fill unknown colour-unresolved',
        'fill Lab 0 0 10',
      ],
      [false, undefined, false, false, false, undefined, false],
    ]);
  });

  it('resolves an Indexed colour only when the paint supplies one index', () => {
    // ISO 32000-1:2008, 8.6.6.3 and Table 74: an Indexed colour takes a single integer index into its lookup table.
    const resources = '/ColorSpace<</I[/Indexed/DeviceRGB 1<000000FF0000>]>>';
    const content = `/I cs 1 sc ${FILL} 1 0 sc ${FILL}`;
    expect(described({ content, resources })).toStrictEqual(['fill DeviceRGB 1 0 0', 'fill unknown colour-unresolved']);
  });

  it('evaluates the tint transform of a spot colour at tint 0, which can be black', () => {
    const spaces =
      '/ColorSpace<</Ink[/Separation/Ink/DeviceGray<</FunctionType 2/Domain[0 1]/C0[0]/C1[1]/N 1>>]/Pair[/DeviceN[/A/B]/DeviceCMYK<</FunctionType 2/Domain[0 1 0 1]/C0[0 0 0 0]/C1[1 0 0 0]/N 1>>]>>';
    expect(described({ content: `/Ink cs 0 sc ${FILL} /Pair cs 0 0 sc ${FILL}`, resources: spaces })).toStrictEqual([
      'fill Separation(Ink) 0 -> DeviceGray 0',
      'fill unknown colour-unresolved [DeviceN(A,B) 0 0]',
    ]);
  });
});

// A Separation whose tint transform stitches object 100 alone over the Domain and with the Encode given.
const stitchedSpot = (domain: string, encode: string): string =>
  `/ColorSpace<</S[/Separation/Spot/DeviceGray<</FunctionType 3/Domain${domain}/Bounds[]/Encode${encode}/Functions[100 0 R]>>]>>`;

describe('tint transforms outside the regular class', () => {
  // Ghostscript 10.05.1 and Poppler 25.03 paint each of these spots at tint 0 black, where clipping, integer and real comparison, number syntax, stitching scale or range reduction would give white.
  it.each([
    ['an input below the Domain', '<</FunctionType 4/Domain[0.5 1]/Range[0 1]', '{ 0.5 lt { 0 } { 1 } ifelse }'],
    ['an integer compared with a real', '<</FunctionType 4/Domain[0 1]/Range[0 1]', '{ pop 16777217 16777216.0 gt { 1 } { 0 } ifelse }'],
    ['a number with an exponent', '<</FunctionType 4/Domain[0 1]/Range[0 1]', '{ pop 1e0 }'],
    ['the sine of 2^70', '<</FunctionType 4/Domain[0 1]/Range[0 1]', '{ pop 1073741824.0 dup mul 1024.0 mul sin 0 lt { 1 } { 0 } ifelse }'],
  ])('leaves the colour of a spot through %s unresolved', (_name, dictionary, program) => {
    const objects: ReadonlyArray<TestObject> = [{ number: 100, body: streamBody(dictionary.slice(2), program) }];
    expect(described({ content: `/S cs 0 sc ${FILL}`, resources: '/ColorSpace<</S[/Separation/Spot/DeviceGray 100 0 R]>>' }, objects)).toStrictEqual([
      'fill unknown colour-unresolved [Separation(Spot) 0]',
    ]);
  });

  it('leaves the colour of a spot through a stitching function that scales its Domain unresolved, and gives it through one that does not', () => {
    const objects: ReadonlyArray<TestObject> = [{ number: 100, body: streamBody('/FunctionType 4/Domain[-49 1]/Range[0 1]', '{ pop 1 }') }];
    expect([
      described({ content: `/S cs 0 sc ${FILL}`, resources: stitchedSpot('[-49 0]', '[0 1]') }, objects),
      described({ content: `/S cs 0 sc ${FILL}`, resources: stitchedSpot('[-49 0]', '[-49 0]') }, objects),
    ]).toStrictEqual([['fill unknown colour-unresolved [Separation(Spot) 0]'], ['fill Separation(Spot) 0 -> DeviceGray 1']]);
  });
});

describe('Default colour spaces', () => {
  // ISO 32000-1:2008, 8.6.5.6 reads the Default space from "the current resource dictionary"; Ghostscript 10.05.1 takes the nearest of the streams drawing the content, Poppler 25.03 that of the stream that selected the colour, and MuPDF 1.25.1 ignores one that is not CIE-based.
  const SPOT = '[/Separation/Spot/DeviceCMYK<</FunctionType 2/Domain[0 1]/C0[0 0 0 0]/C1[0 0 0 1]/N 1>>]';
  const ICC: TestObject = { number: 110, body: streamBody('/N 1', '') };
  const page = (content: string, resources = ''): TestPage => ({
    content,
    resources: `/ColorSpace<</DefaultGray ${SPOT}>>/XObject<</A 100 0 R/I 103 0 R>>/Font<</T3 102 0 R>>${resources}`,
    entries: '/Annots[104 0 R]',
  });
  const objects: ReadonlyArray<TestObject> = [
    form(100, `1 g ${FILL}`),
    { ...TYPE3('/a 105 0 R'), number: 102 },
    { number: 103, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 100 100]/Resources<</ColorSpace<</DefaultGray 111 0 R>>>>', `1 g ${FILL}`) },
    { number: 104, body: '<</Type/Annot/Subtype/Square/Rect[0 0 10 10]/F 4/AP<</N 100 0 R>>>>' },
    { number: 105, body: streamBody('', '1000 0 0 0 750 750 d1 0 0 750 750 re f') },
    ICC,
    { number: 111, body: '[/ICCBased 110 0 R]' },
  ];

  it('reports a device colour that a Default space replaces with a space other than ICCBased as unknown, carrying the replaced colour', () => {
    expect(described(page(`0 g ${FILL}`), objects)).toStrictEqual(['fill unknown default-colour-space [Separation(Spot) 0 -> DeviceCMYK 0 0 0 0]']);
  });

  it('reports a device colour as unknown where the Default spaces of the streams drawing it differ', () => {
    // The form, the annotation appearance and the d1 glyph procedure have Resources of their own without DefaultGray, which the page sets.
    expect(described(page('/A Do 1 g BT /T3 10 Tf (a) Tj ET'), objects, { annotations: 'printable' })).toStrictEqual([
      'fill unknown default-colour-space [DeviceGray 1]',
      'fill unknown default-colour-space [DeviceGray 1]',
      'fill unknown default-colour-space [DeviceGray 1]',
    ]);
  });

  it.each([
    ['the operator g', `1 g ${FILL}`],
    ['cs in an array of its name alone (8.6.3)', `/S cs 1 sc ${FILL}`],
  ])('reports a device colour set by %s as unknown where the ColorSpace resources repeat a key, of which Ghostscript reads the first', (_name, content) => {
    expect(described({ content, resources: `/ColorSpace<</S[/DeviceGray]/DefaultGray ${SPOT}/DefaultGray null>>` })).toStrictEqual([
      'fill unknown default-colour-space [DeviceGray 1]',
    ]);
  });

  it('reports a device colour that every stream drawing it replaces with one ICCBased space as that space', () => {
    const { paints } = walk({ content: '/I Do', resources: '/ColorSpace<</DefaultGray 111 0 R>>/XObject<</I 103 0 R>>' }, objects);
    expect(paints.map(paint => [describePaint(paint), paint.mark === 'colour' && paint.colour.substituted])).toStrictEqual([['fill ICCBased 1', true]]);
  });
});

// Each warning as its code, then, for a note on an optional content group or membership dictionary, the object and whether printing could change its state or OCGs does not list it.
const groupNotes = (warnings: ReadonlyArray<InspectWarning>): Array<string> =>
  warnings.map(({ code, detail }) => {
    const note = /^the (?:optional content group|membership dictionary) (\d+ \d+ R) .*(printing could change|does not list)/u.exec(detail);
    return note === null ? `${code} ${detail}` : `${code} ${note[1] ?? ''} ${note[2] ?? ''}`;
  });

// Each paint as describePaint gives it, with the visibility of each marked-content sequence open at it.
const markedPaints = ({ paints }: Walked): Array<[string, Array<string | undefined>]> =>
  paints.map(paint => [describePaint(paint), paint.markedContent.map(sequence => sequence.optionalContent)]);

describe('paints that leave no mark', () => {
  it.each([
    ['in hidden optional content', `/OC /Off BDC 1 0 0 rg ${FILL} EMC`, 'fill none optional-content'],
    ['at alpha 0', `/Clear gs 1 0 0 rg ${FILL}`, 'fill none alpha'],
    // Table 58 gives the alpha constants no range; renderers paint nothing below 0.
    ['at alpha -1', `/Below gs 1 0 0 rg ${FILL}`, 'fill none alpha'],
    ['in a Pattern space with no pattern', `/Pattern cs ${FILL}`, 'fill none empty-pattern'],
  ])('reports a paint %s', (_name, content, expected) => {
    const resources = `${PROPERTIES}/ExtGState<</Clear<</ca 0>>/Below<</ca -1>>>>/ColorSpace<</None[/Separation/None/DeviceGray<</FunctionType 2/Domain[0 1]/C0[1]/C1[0]/N 1>>]>>`;
    expect(described({ content, resources })).toStrictEqual([expected]);
  });

  // Renderers paint a d1 glyph at the fill alpha in modes 0 and 4, and Ghostscript 10.05.1 or MuPDF 1.25.1 at the stroke alpha in each of the others; all of them paint a d0 glyph's own operators at their own alpha.
  it.each([
    ['ca 0 in mode 0', '/ca 0', 0, ['fill none alpha', 'fill none alpha', 'stroke DeviceRGB 1 0 0', 'text-fill none alpha']],
    ['ca 0 in mode 1', '/ca 0', 1, ['fill DeviceRGB 1 0 0', 'fill none alpha', 'stroke DeviceRGB 1 0 0', 'text-fill unknown colour-unresolved']],
    ['ca 0 in mode 4', '/ca 0', 4, ['fill none alpha', 'fill none alpha', 'stroke DeviceRGB 1 0 0', 'text-fill none alpha']],
    ['ca 0 in mode 7', '/ca 0', 7, ['fill DeviceRGB 1 0 0', 'fill none alpha', 'stroke DeviceRGB 1 0 0', 'text-fill unknown colour-unresolved']],
    ['CA 0 in mode 1', '/CA 0', 1, ['fill DeviceRGB 1 0 0', 'fill DeviceRGB 1 0 0', 'stroke none alpha', 'text-fill unknown colour-unresolved']],
    ['ca 0 and CA 0 in mode 1', '/ca 0/CA 0', 1, ['fill none alpha', 'fill none alpha', 'stroke none alpha', 'text-fill none alpha']],
  ])('reports a d1 glyph, a d0 glyph that fills and strokes and a glyph without a procedure at %s', (_, state, mode, expected) => {
    const font = TYPE3('/a 101 0 R/b 102 0 R');
    const objects = [
      { ...font, body: font.body.replace('/a/b]', '/a/b/c]').replace('/LastChar 98/Widths[1000 1000]', '/LastChar 99/Widths[1000 1000 1000]') },
      { number: 101, body: streamBody('', `1000 0 0 0 750 750 d1 ${FILL}`) },
      { number: 102, body: streamBody('', `1000 0 d0 ${FILL.replace(' f', ' B')}`) },
    ];
    const page = {
      content: `/State gs BT /T3 10 Tf ${String(mode)} Tr 1 0 0 rg 1 0 0 RG (abc) Tj ET`,
      resources: `/Font<</T3 100 0 R>>/ExtGState<</State<<${state}>>>>`,
    };
    expect(described(page, objects)).toStrictEqual(expected);
  });

  // Ghostscript 10.05.1 ignores VE and an annotation's OC when printing, MuPDF 1.25.1 VE, the AllOn policy and null OCGs entries, and Poppler 25.03 reads an unknown policy otherwise; all three hide content that a group, or a membership dictionary whose OCGs array lists only groups under AnyOn, AnyOff or AllOff, hides.
  it.each([
    ['a group', '10 0 R', 'fill none optional-content'],
    ['a membership dictionary with AnyOn over its groups', '<</Type/OCMD/OCGs[10 0 R 12 0 R]>>', 'fill none optional-content'],
    ['a membership dictionary with AllOff', '<</Type/OCMD/OCGs[11 0 R 10 0 R]/P/AllOff>>', 'fill none optional-content'],
    ['a membership dictionary with AllOn', '<</Type/OCMD/OCGs[11 0 R 10 0 R]/P/AllOn>>', 'fill unknown optional-content [DeviceRGB 1 0 0]'],
    ['a membership dictionary with an unknown policy', '<</Type/OCMD/OCGs[10 0 R]/P/Most>>', 'fill unknown optional-content [DeviceRGB 1 0 0]'],
    ['a membership dictionary with a null OCGs entry', '<</Type/OCMD/OCGs[null 10 0 R]>>', 'fill unknown optional-content [DeviceRGB 1 0 0]'],
    ['a membership dictionary whose OCGs is one group', '<</Type/OCMD/OCGs 10 0 R/P/AllOn>>', 'fill unknown optional-content [DeviceRGB 1 0 0]'],
    ['a visibility expression', '<</Type/OCMD/VE[/Not 11 0 R]>>', 'fill unknown optional-content [DeviceRGB 1 0 0]'],
    ['a membership dictionary that repeats a key', '<</Type/OCMD/OCGs[10 0 R]/P/AllOff/P/AnyOn>>', 'fill unknown optional-content [DeviceRGB 1 0 0]'],
  ])('reports a paint that %s hides as leaving no mark only where every renderer hides it', (_name, membership, expected) => {
    const objects: ReadonlyArray<TestObject> = [
      { number: 11, body: '<</Type/OCG/Name(On)>>' },
      { number: 12, body: '<</Type/OCG/Name(Off2)>>' },
      { number: 13, body: membership.startsWith('<<') ? membership : '<</Type/OCMD/OCGs[10 0 R]>>' },
    ];
    const name = membership.startsWith('<<') ? '13 0 R' : membership;
    const { paints } = walk({ content: `/OC /M BDC 1 0 0 rg ${FILL} EMC`, resources: `/Properties<</M ${name}>>` }, objects, {}, ALL_GROUPS);
    expect(paints.map(paint => describePaint(paint))).toStrictEqual([expected]);
  });

  it('reports the paints of an annotation its OC entry hides as unknown, and those that a group also hides inside it as leaving no mark', () => {
    const page: TestPage = { content: '', entries: '/Annots[100 0 R]', resources: PROPERTIES };
    const objects = [
      { number: 100, body: '<</Type/Annot/Subtype/Square/Rect[0 0 10 10]/F 4/OC 10 0 R/AP<</N 101 0 R>>>>' },
      { number: 101, body: streamBody(`/Type/XObject/Subtype/Form/BBox[0 0 10 10]/Resources<<${PROPERTIES}>>`, `1 0 0 rg ${FILL} /OC /Off BDC ${FILL} EMC`) },
      { number: 102, body: '<</Type/Annot/Subtype/Square/Rect[0 0 10 10]/F 4/OC 10 0 R>>' },
    ];
    expect(
      walk({ ...page, entries: '/Annots[100 0 R 102 0 R]' }, objects, { annotations: 'printable' }).paints.map(paint => describePaint(paint)),
    ).toStrictEqual(['fill unknown optional-content [DeviceRGB 1 0 0]', 'fill none optional-content', 'annotation unknown optional-content']);
  });

  it('reads an image and an image mask at alpha 0 as painted, since Ghostscript draws a downsampled one regardless, and at a group alpha of 0 as leaving no mark', () => {
    const objects: ReadonlyArray<TestObject> = [
      { number: 100, body: streamBody('/Type/XObject/Subtype/Image/Width 2/Height 1/ColorSpace/DeviceGray/BitsPerComponent 8', '\u0000\u0000') },
      { number: 101, body: streamBody('/Type/XObject/Subtype/Image/Width 8/Height 1/ImageMask true', '\u0000') },
      { number: 102, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 100 100]/Group<</S/Transparency>>/Resources<</XObject<</Im 100 0 R>>>>', '/Im Do') },
    ];
    const resources = '/ExtGState<</Clear<</ca 0>>>>/XObject<</Im 100 0 R/Mask 101 0 R/G 102 0 R>>';
    const content = '/Clear gs 1 0 0 rg /Im Do /Mask Do BI /IM true /W 8 /H 1 ID \u0000 EI /G Do';
    const { paints } = walk({ content, resources }, objects);
    expect(paints.map(paint => [describePaint(paint), paint.inline])).toStrictEqual([
      ['image unknown image-samples', false],
      ['image-mask DeviceRGB 1 0 0', false],
      ['image-mask DeviceRGB 1 0 0', true],
      ['image none alpha', false],
    ]);
  });

  it('reads hidden content as visible when optional content is ignored', () => {
    expect(described({ content: `/OC /Off BDC 1 0 0 rg ${FILL} EMC`, resources: PROPERTIES }, [], { optionalContent: 'ignore' })).toStrictEqual([
      'fill DeviceRGB 1 0 0',
    ]);
  });

  it('applies the own PrintState of each listed group over the default configuration in print mode', () => {
    // ISO 32000-1:2008, Table 102: group 130 is on by D and prints OFF, 131 is off by D and prints ON, 132 has no usage; 133 prints OFF but OCGs does not list it, so it has no effect (Table 100).
    const objects: ReadonlyArray<TestObject> = [
      { number: 130, body: '<</Type/OCG/Name(PrintOff)/Usage<</Print<</PrintState/OFF>>>>>>' },
      { number: 131, body: '<</Type/OCG/Name(PrintOn)/Usage<</Print<</PrintState/ON>>>>>>' },
      { number: 132, body: '<</Type/OCG/Name(Plain)>>' },
      { number: 133, body: '<</Type/OCG/Name(Unlisted)/Usage<</Print<</PrintState/OFF>>>>>>' },
    ];
    const page: TestPage = {
      content: `/OC /A BDC 1 0 0 rg ${FILL} EMC /OC /B BDC 0 1 0 rg ${FILL} EMC /OC /C BDC 0 0 1 rg ${FILL} EMC /OC /D BDC 1 1 0 rg ${FILL} EMC`,
      resources: '/Properties<</A 130 0 R/B 131 0 R/C 132 0 R/D 133 0 R>>',
    };
    const catalog = '/OCProperties<</OCGs[130 0 R 131 0 R 132 0 R]/D<</OFF[131 0 R]>>>>';
    const walked = (optionalContent: 'default' | 'print'): Walked => walk(page, objects, { optionalContent }, catalog);
    const [defaults, printed] = [walked('default'), walked('print')];
    expect([markedPaints(defaults), markedPaints(printed)]).toStrictEqual([
      [
        ['fill DeviceRGB 1 0 0', ['visible']],
        ['fill none optional-content', ['hidden']],
        ['fill DeviceRGB 0 0 1', ['visible']],
        ['fill DeviceRGB 1 1 0', [undefined]],
      ],
      [
        ['fill none optional-content', ['hidden']],
        ['fill DeviceRGB 0 1 0', ['visible']],
        ['fill DeviceRGB 0 0 1', ['visible']],
        ['fill DeviceRGB 1 1 0', [undefined]],
      ],
    ]);
    // The default mode notes the two groups whose state printing could change; the print mode applies that state, and notes the group it turns on, which renderers that apply only a PrintState of OFF leave off.
    expect([groupNotes(defaults.walk.warnings), groupNotes(printed.walk.warnings)]).toStrictEqual([
      ['optional-content 130 0 R printing could change', 'optional-content 131 0 R printing could change', 'optional-content 133 0 R does not list'],
      ['optional-content 131 0 R printing could change', 'optional-content 133 0 R does not list'],
    ]);
  });

  it('reports as unknown what print mode hides only through a PrintState of ON over an OFF of the default configuration', () => {
    // Group 130 is off by D and prints ON, which Ghostscript 10.05.1 with -dPrinted and pdf.js leave off; 131 is on by D and prints ON, 132 on by D and prints OFF, 133 on by D with a View usage OFF that a usage application dictionary with Event Print names (ISO 32000-1:2008, 8.11.4.5); the second such dictionary names 131 and 132 for Print, which agrees with their PrintState.
    const objects: ReadonlyArray<TestObject> = [
      { number: 130, body: '<</Type/OCG/Name(PrintOn)/Usage<</Print<</PrintState/ON>>>>>>' },
      { number: 131, body: '<</Type/OCG/Name(AlreadyOn)/Usage<</Print<</PrintState/ON>>>>>>' },
      { number: 132, body: '<</Type/OCG/Name(PrintOff)/Usage<</Print<</PrintState/OFF>>>>>>' },
      { number: 133, body: '<</Type/OCG/Name(ViewOff)/Usage<</View<</ViewState/OFF>>>>>>' },
      { number: 140, body: '<</Type/OCMD/OCGs[130 0 R]/P/AllOff>>' },
      { number: 141, body: '<</Type/OCMD/OCGs[131 0 R]/P/AllOff>>' },
      { number: 142, body: '<</Type/OCMD/OCGs[132 0 R]>>' },
    ];
    const page: TestPage = {
      content: `/OC /A BDC 1 0 0 rg ${FILL} EMC /OC /B BDC 0 1 0 rg ${FILL} EMC /OC /C BDC 0 0 1 rg ${FILL} EMC /OC /G BDC 1 1 0 rg ${FILL} EMC /OC /V BDC 0 1 1 rg ${FILL} EMC`,
      resources: '/Properties<</A 140 0 R/B 141 0 R/C 142 0 R/G 130 0 R/V 133 0 R>>',
    };
    const catalog =
      '/OCProperties<</OCGs[130 0 R 131 0 R 132 0 R 133 0 R]/D<</OFF[130 0 R]/AS[<</Event/Print/Category[/View]/OCGs[133 0 R]>><</Event/Print/Category[/Print]/OCGs[131 0 R 132 0 R]>>]>>>>';
    const walked = (optionalContent: 'default' | 'print'): Walked => walk(page, objects, { optionalContent }, catalog);
    const [defaults, printed] = [walked('default'), walked('print')];
    expect([markedPaints(defaults), markedPaints(printed)]).toStrictEqual([
      [
        ['fill DeviceRGB 1 0 0', ['visible']],
        ['fill none optional-content', ['hidden']],
        ['fill DeviceRGB 0 0 1', ['visible']],
        ['fill none optional-content', ['hidden']],
        ['fill DeviceRGB 0 1 1', ['visible']],
      ],
      [
        ['fill unknown optional-content [DeviceRGB 1 0 0]', ['hidden']],
        ['fill none optional-content', ['hidden']],
        ['fill none optional-content', ['hidden']],
        ['fill DeviceRGB 1 1 0', ['visible']],
        ['fill DeviceRGB 0 1 1', ['visible']],
      ],
    ]);
    // Print mode notes the group a renderer printing could leave off and the group the usage application dictionary turns off, but not the groups whose state every reading that applies PrintState shares.
    expect([groupNotes(defaults.walk.warnings), groupNotes(printed.walk.warnings)]).toStrictEqual([
      [
        'optional-content 140 0 R printing could change',
        'optional-content 142 0 R printing could change',
        'optional-content 130 0 R printing could change',
        'optional-content 133 0 R printing could change',
      ],
      ['optional-content 140 0 R printing could change', 'optional-content 130 0 R printing could change', 'optional-content 133 0 R printing could change'],
    ]);
  });

  it('reports the paints of a soft mask group as leaving no mark', () => {
    const group = form(100, `0 g ${FILL}`, '/Group<</S/Transparency/CS/DeviceGray>>');
    const { paints } = walk({ content: `/M gs 1 g ${FILL}`, resources: '/ExtGState<</M<</SMask<</S/Luminosity/G 100 0 R>>>>>>' }, [group]);
    expect(paints.map(paint => [describePaint(paint), paint.sources])).toStrictEqual([
      ['fill none soft-mask-group', [{ kind: 'page' }, { kind: 'soft-mask', objectNumber: 100 }]],
      ['fill DeviceGray 1', [{ kind: 'page' }]],
    ]);
  });

  it('reports the soft mask applied to an enclosing transparency group', () => {
    // ISO 32000-1:2008, Table 52: SMask resets inside the group, and the enclosing soft mask applies when the group is composited.
    const objects = [form(100, '', '/Group<</S/Transparency/CS/DeviceGray>>'), form(101, `0.25 g ${FILL}`, '/Group<</S/Transparency/CS/DeviceGray>>')];
    const resources = '/ExtGState<</M<</SMask<</S/Luminosity/G 100 0 R>>>>>>/XObject<</G 101 0 R>>';
    const { paints } = walk({ content: '/G Do /M gs /G Do', resources }, objects);
    expect(paints.map(paint => [describePaint(paint), paint.softMasked])).toStrictEqual([
      ['fill DeviceGray 0.25', false],
      ['fill DeviceGray 0.25', true],
    ]);
  });
});

// Groups A (130), B (131) and C (132, generation 2) are on; D (133) has only the intent Design, which the default configuration does not use, so it has no effect (ISO 32000-1:2008, 8.11.2.3). Membership dictionary M (140) has OCGs only, V (141) a valid VE naming other groups than its OCGs.
const LAYER_CATALOG = '/OCProperties<</OCGs[130 0 R 131 0 R 132 2 R 133 0 R]/D<<>>>>';
const LAYERS: ReadonlyArray<TestObject> = [
  { number: 130, body: '<</Type/OCG/Name(A)>>' },
  { number: 131, body: '<</Type/OCG/Name(B)>>' },
  { number: 132, generation: 2, body: '<</Type/OCG/Name(C)>>' },
  { number: 133, body: '<</Type/OCG/Name(D)/Intent/Design>>' },
  { number: 140, body: '<</Type/OCMD/OCGs[130 0 R 133 0 R 131 0 R]>>' },
  { number: 141, body: '<</Type/OCMD/OCGs[130 0 R]/VE[/Or 132 2 R [/Not 131 0 R]]>>' },
];
const LAYER_PROPERTIES = '/Properties<</A 130 0 R/B 131 0 R/C 132 2 R/U 133 0 R/M 140 0 R/V 141 0 R>>';
const [GROUP_A, GROUP_B, GROUP_C] = [pdfReference(130, 0), pdfReference(131, 0), pdfReference(132, 2)];

// The groups of each paint, and of each marked-content sequence open at it.
const paintGroups = ({ paints }: Walked): ReadonlyArray<unknown> =>
  paints.map(paint => [paint.operation, paint.optionalContentGroups, paint.markedContent.map(sequence => sequence.optionalContentGroups)]);

const layered = (page: TestPage, objects: ReadonlyArray<TestObject>, options: WalkPaintsOptions = {}): Walked =>
  walk(page, [...LAYERS, ...objects], options, LAYER_CATALOG);

// Form F (100) is under B and opens C, then A again, inside it; image Im (101) is under A; annotation 102 is under A and its appearance (103) opens B.
const NESTED_OBJECTS: ReadonlyArray<TestObject> = [
  {
    number: 100,
    body: streamBody(
      '/Type/XObject/Subtype/Form/BBox[0 0 100 100]/OC 131 0 R/Resources<</Properties<</A 130 0 R/C 132 2 R>>>>',
      `/OC /C BDC /OC /A BDC ${FILL} EMC EMC`,
    ),
  },
  { number: 101, body: streamBody('/Type/XObject/Subtype/Image/Width 1/Height 1/ColorSpace/DeviceGray/BitsPerComponent 8/OC 130 0 R', '\u0000') },
  { number: 102, body: '<</Type/Annot/Subtype/Square/Rect[0 0 10 10]/F 4/OC 130 0 R/AP<</N 103 0 R>>>>' },
  { number: 103, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 10 10]/Resources<</Properties<</B 131 0 R>>>>', '/OC /B BDC 0 0 10 10 re S EMC') },
];
const NESTED_PAGE: TestPage = {
  content: '/OC /A BDC /F Do EMC /OC /C BDC q 10 0 0 10 0 0 cm /Im Do Q EMC',
  resources: `${LAYER_PROPERTIES}/XObject<</F 100 0 R/Im 101 0 R>>`,
  entries: '/Annots[102 0 R]',
};

// OCProperties OCGs, its ON array and M's OCGs, read once for its visibility and again for its groups, count 1 + on + 2 × copies; with B listed and opened inside M, OCGs counts 2, and merging M's list with B's counts both, 2 more.
const entriesWalked = (copies: number, on: number, nested: boolean): ReadonlyArray<string> => {
  const objects: ReadonlyArray<TestObject> = [
    { number: 130, body: '<</Type/OCG/Name(A)>>' },
    { number: 131, body: '<</Type/OCG/Name(B)>>' },
    { number: 140, body: `<</Type/OCMD/OCGs[${'130 0 R '.repeat(copies)}]>>` },
  ];
  const page: TestPage = {
    content: nested ? `/OC /M BDC /OC /B BDC ${FILL} EMC EMC` : `/OC /M BDC ${FILL} EMC`,
    resources: '/Properties<</M 140 0 R/B 131 0 R>>',
  };
  const catalog = `/OCProperties<</OCGs[130 0 R${nested ? ' 131 0 R' : ''}]/D<</ON[${'130 0 R '.repeat(on)}]>>>>`;
  return paintsUntilRefused(loadDocument(textPdfBytes({ pages: [page], objects, catalog }), { maxObjectValues: 1_000_000 }), {});
};

const nestedGroups = (optionalContent: NonNullable<WalkPaintsOptions['optionalContent']>): ReadonlyArray<unknown> =>
  paintGroups(layered(NESTED_PAGE, NESTED_OBJECTS, { annotations: 'printable', optionalContent }));

describe('the optional content groups of each paint', () => {
  it('names the groups of each named property list, as listOptionalContent reports them, and none for an inline list', () => {
    const page: TestPage = {
      content: `/OC /A BDC ${FILL} EMC /OC /M BDC ${FILL} EMC /OC /V BDC ${FILL} EMC /OC <</Type/OCG/Name(I)>> BDC ${FILL} EMC /OC /U BDC ${FILL} EMC ${FILL}`,
      resources: LAYER_PROPERTIES,
    };
    const bytes = textPdfBytes({ pages: [page], objects: LAYERS, catalog: LAYER_CATALOG });
    // ISO 32000-1:2008, 8.11.2.2, Table 99: a valid VE is used in preference to OCGs; 8.11.3.2: only a named property list is optional content.
    expect([listOptionalContent(loadDocument(bytes), { pages: [] }).groups.map(group => group.reference), paintGroups(layered(page, []))]).toStrictEqual([
      [GROUP_A, GROUP_B, GROUP_C, pdfReference(133, 0)],
      [
        ['fill', [GROUP_A], [[GROUP_A]]],
        ['fill', [GROUP_A, GROUP_B], [[GROUP_A, GROUP_B]]],
        ['fill', [GROUP_C, GROUP_B], [[GROUP_C, GROUP_B]]],
        ['fill', [], [[]]],
        ['fill', [], [[]]],
        ['fill', [], []],
      ],
    ]);
  });

  it('names the groups of the OC entries of forms, images and annotations, one whose appearance is missing included', () => {
    const objects: ReadonlyArray<TestObject> = [
      form(100, FILL, '/OC 130 0 R'),
      { number: 101, body: streamBody('/Type/XObject/Subtype/Image/Width 1/Height 1/ColorSpace/DeviceGray/BitsPerComponent 8/OC 131 0 R', '\u0000') },
      { number: 102, body: '<</Type/Annot/Subtype/Square/Rect[0 0 10 10]/F 4/OC 132 2 R/AP<</N 103 0 R>>>>' },
      form(103, '0 0 10 10 re S'),
      { number: 104, body: '<</Type/Annot/Subtype/Square/Rect[0 0 10 10]/F 4/OC 140 0 R>>' },
    ];
    const page: TestPage = {
      content: '/F Do q 10 0 0 10 0 0 cm /Im Do Q',
      resources: '/XObject<</F 100 0 R/Im 101 0 R>>',
      entries: '/Annots[102 0 R 104 0 R]',
    };
    expect(paintGroups(layered(page, objects, { annotations: 'printable' }))).toStrictEqual([
      ['fill', [GROUP_A], []],
      ['image', [GROUP_B], []],
      ['stroke', [GROUP_C], []],
      ['annotation', [GROUP_A, GROUP_B], []],
    ]);
  });

  it('lists the groups outermost first, each once, whichever of a sequence and a form, image or annotation encloses the other', () => {
    expect(paintGroups(layered(NESTED_PAGE, NESTED_OBJECTS, { annotations: 'printable' }))).toStrictEqual([
      ['fill', [GROUP_A, GROUP_B, GROUP_C], [[GROUP_A], [GROUP_C], [GROUP_A]]],
      ['image', [GROUP_C, GROUP_A], [[GROUP_C]]],
      ['stroke', [GROUP_A, GROUP_B], [[GROUP_B]]],
    ]);
  });

  it('names the same groups in print mode and under a selection, and none when optional content is ignored', () => {
    expect([nestedGroups('print'), nestedGroups({ on: [] }), nestedGroups('ignore')]).toStrictEqual([
      nestedGroups('default'),
      nestedGroups('default'),
      [
        ['fill', [], [[], [], []]],
        ['image', [], [[]]],
        ['stroke', [], [[]]],
      ],
    ]);
  });

  it('shares one frozen list between the paints under the same sequences and entries', () => {
    const { paints } = layered({ content: `/OC /M BDC ${FILL} ${FILL} EMC`, resources: LAYER_PROPERTIES }, []);
    const [first, second] = paints;
    expect([
      first?.optionalContentGroups,
      first?.optionalContentGroups === second?.optionalContentGroups,
      Object.isFrozen(first?.optionalContentGroups),
    ]).toStrictEqual([[GROUP_A, GROUP_B], true, true]);
    expect(() => {
      Object.assign(first?.optionalContentGroups[0] ?? {}, { objectNumber: 1 });
    }).toThrow(TypeError);
    expect(() => {
      Object.assign(first?.markedContent[0]?.optionalContentGroups ?? [], [GROUP_C]);
    }).toThrow(TypeError);
  });

  it('builds the lists once for each value and each nesting of values, whatever sequences without optional content open inside them', () => {
    // M names A and B; A inside M adds no group, so the nesting shares M's list.
    const content = `/OC /M BDC /P BMC ${FILL} EMC /Q BMC ${FILL} EMC /OC /M BDC /OC /A BDC ${FILL} EMC EMC /OC /A BDC ${FILL} EMC EMC`;
    const { paints } = layered({ content, resources: LAYER_PROPERTIES }, []);
    const [first, second, third, fourth] = paints;
    expect([
      paints.map(paint => paint.optionalContentGroups),
      first?.optionalContentGroups === second?.optionalContentGroups,
      first?.optionalContentGroups === third?.optionalContentGroups,
      first?.optionalContentGroups === fourth?.optionalContentGroups,
      first?.markedContent[0] === second?.markedContent[0],
      first?.markedContent[0]?.optionalContentGroups === third?.markedContent[1]?.optionalContentGroups,
      third?.markedContent[2]?.optionalContentGroups === fourth?.markedContent[1]?.optionalContentGroups,
    ]).toStrictEqual([
      [
        [GROUP_A, GROUP_B],
        [GROUP_A, GROUP_B],
        [GROUP_A, GROUP_B],
        [GROUP_A, GROUP_B],
      ],
      true,
      true,
      true,
      true,
      true,
      true,
    ]);
  });

  it('merges each pair of lists once, so paints under different sequences that nest the same values share the merged list', () => {
    // C inside M adds C to M's A and B; P and Q make the paints' sequences differ.
    const content = `/OC /M BDC /OC /C BDC /P BMC ${FILL} EMC /Q BMC ${FILL} EMC EMC EMC`;
    const [first, second] = layered({ content, resources: LAYER_PROPERTIES }, []).paints;
    expect([[first?.optionalContentGroups, second?.optionalContentGroups], first?.optionalContentGroups === second?.optionalContentGroups]).toStrictEqual([
      [
        [GROUP_A, GROUP_B, GROUP_C],
        [GROUP_A, GROUP_B, GROUP_C],
      ],
      true,
    ]);
  });

  it(
    'counts the arrays it reads again for the groups, and the groups of each pair of lists it merges, against the 1,000,000 entries of optional-content-entries',
    { timeout: 60_000 },
    () => {
      expect([
        entriesWalked(499_999, 1, false),
        entriesWalked(499_999, 2, false),
        entriesWalked(499_998, 0, true),
        entriesWalked(499_998, 1, true),
      ]).toStrictEqual([['fill DeviceGray 0'], ['optional-content-entries'], ['fill DeviceGray 0'], ['optional-content-entries']]);
    },
  );
});

describe('paints whose colour is unknown', () => {
  it('reports images, shadings and shading patterns as unknown, and an image mask in the fill colour', () => {
    const objects: ReadonlyArray<TestObject> = [
      { number: 100, body: streamBody('/Type/XObject/Subtype/Image/Width 1/Height 1/ColorSpace/DeviceGray/BitsPerComponent 8', 'ÿ') },
      { number: 101, body: streamBody('/Type/XObject/Subtype/Image/Width 1/Height 1/ImageMask true', '\u0000') },
    ];
    const shading = '<</ShadingType 2/ColorSpace/DeviceGray/Coords[0 0 1 0]/Function<</FunctionType 2/Domain[0 1]/C0[1]/C1[1]/N 1>>>>';
    const resources = `/XObject<</Im 100 0 R/Mask 101 0 R>>/Shading<</Sh ${shading}>>/Pattern<</SP<</PatternType 2/Shading ${shading}>>>>`;
    const content = `/Im Do 0 1 0 rg /Mask Do /Sh sh BI /W 1 /H 1 /CS /G /BPC 8 ID ÿ EI /Pattern cs /SP scn ${FILL}`;
    const { paints } = walk({ content, resources }, objects);
    expect(paints.map(paint => [describePaint(paint), paint.inline])).toStrictEqual([
      ['image unknown image-samples', false],
      ['image-mask DeviceRGB 0 1 0', false],
      ['shading unknown shading', false],
      ['image unknown image-samples', true],
      ['fill unknown shading', false],
    ]);
  });

  it('reports a blend mode other than Normal and a transfer function as unknown, with the colour', () => {
    const resources =
      '/ExtGState<</Diff<</BM/Difference>>/Inv<</TR<</FunctionType 2/Domain[0 1]/C0[1]/C1[0]/N 1>>>>/Second<</TR/Identity/TR2<</FunctionType 2/Domain[0 1]/C0[1]/C1[0]/N 1>>>>>>';
    expect(described({ content: `1 g q /Diff gs ${FILL} Q q /Inv gs ${FILL} Q q /Second gs ${FILL} Q ${FILL}`, resources })).toStrictEqual([
      'fill unknown blend-mode [DeviceGray 1]',
      'fill unknown transfer-function [DeviceGray 1]',
      'fill unknown transfer-function [DeviceGray 1]',
      'fill DeviceGray 1',
    ]);
  });

  it('reports a None separation and a DeviceN space of None colorants only as unknown, which some renderers paint in the alternate space', () => {
    const resources =
      '/ColorSpace<</N[/DeviceN[/None]/DeviceGray<</FunctionType 2/Domain[0 1]/C0[1]/C1[0]/N 1>>]/S[/Separation/None/DeviceGray<</FunctionType 2/Domain[0 1]/C0[1]/C1[0]/N 1>>]/M[/DeviceN[/None/Ink]/DeviceGray 100 0 R]>>';
    // Object 100 gives 1 − Ink: the None colorant paints nothing.
    const objects = [{ number: 100, body: streamBody('/FunctionType 4/Domain[0 1 0 1]/Range[0 1]', '{ exch pop 1 exch sub }') }];
    expect(described({ content: `/N cs 1 sc ${FILL} /S cs 1 sc ${FILL} /M cs 1 0 sc ${FILL}`, resources }, objects)).toStrictEqual([
      'fill unknown none-colorant [DeviceN(None) 1 -> DeviceGray 0]',
      'fill unknown none-colorant [Separation(None) 1 -> DeviceGray 0]',
      'fill DeviceN(None,Ink) 1 0 -> DeviceGray 1',
    ]);
  });

  it('reports a chosen annotation whose appearance is missing, and walks the appearance of one that has it', () => {
    const objects: ReadonlyArray<TestObject> = [
      { number: 100, body: '<</Type/Annot/Subtype/Square/Rect[0 0 10 10]/F 4/AP<</N 101 0 R>>>>' },
      form(101, `1 0 0 rg ${FILL}`),
      { number: 102, body: '<</Type/Annot/Subtype/Square/Rect[0 0 10 10]/F 4/C[1 0 0]>>' },
    ];
    const page: TestPage = { content: '', entries: '/Annots[100 0 R 102 0 R]' };
    const printable = walk(page, objects, { annotations: 'printable' });
    expect([described(page, objects), printable.paints.map(paint => [describePaint(paint), paint.sources])]).toStrictEqual([
      [],
      [
        ['fill DeviceRGB 1 0 0', [{ kind: 'annotation', index: 0, printable: true }]],
        ['annotation unknown no-appearance', [{ kind: 'annotation', index: 1, printable: true }]],
      ],
    ]);
  });
});

// `cm` operands below 2^31 whose product passes the largest double: 2 × 10^9 to the 33rd power is about 8.6 × 10^306, to the 34th it is infinite, and later products make NaN from 0 × infinity.
const overflowing = (count: number): string => '2000000000 0 0 2000000000 0 0 cm '.repeat(count);
const overflowingFill = (count: number): Walked => walk({ content: `${overflowing(count)}1 0 0 rg ${FILL}` });
// ISO 32000-1:2008, 8.3.4: `cm` premultiplies the CTM by its operand.
const concatenated = (chain: ReadonlyArray<readonly [number, number, number, number, number, number]>): ReadonlyArray<number> =>
  chain.reduce<ReadonlyArray<number>>(
    ([a2 = 0, b2 = 0, c2 = 0, d2 = 0, e2 = 0, f2 = 0], [a, b, c, d, e, f]) => [
      a * a2 + b * c2,
      a * b2 + b * d2,
      c * a2 + d * c2,
      c * b2 + d * d2,
      e * a2 + f * c2 + e2,
      e * b2 + f * d2 + f2,
    ],
    [1, 0, 0, 1, 0, 0],
  );

describe('transformation matrices that are not finite', () => {
  const RED: PaintColour = { space: { family: 'DeviceRGB' }, components: [1, 0, 0], substituted: false, alternate: undefined };
  const COMMON = {
    inline: false,
    alpha: 1,
    blendMode: 'Normal',
    softMasked: false,
    transfer: false,
    overprint: false,
    overprintMode: 0,
    sources: [{ kind: 'page' }],
    optionalContentGroups: [],
  } as const;

  it('reports a paint under a NaN matrix without its transform, as unknown, and one optional content hides as leaving no mark', () => {
    const { paints, walk: result } = walk({ content: `${overflowing(40)}1 0 0 rg ${FILL} /OC /Off BDC ${FILL} EMC`, resources: PROPERTIES });
    expect([paints, result.complete, result.warnings.map(warning => warning.code)]).toStrictEqual([
      [
        {
          ...COMMON,
          sequence: 0,
          operation: 'fill',
          hidden: false,
          transform: undefined,
          markedContent: [],
          mark: 'unknown',
          unknownBecause: 'geometry-not-finite',
          colour: RED,
        },
        {
          ...COMMON,
          sequence: 1,
          operation: 'fill',
          hidden: true,
          transform: undefined,
          markedContent: [{ tag: 'OC', mcid: undefined, optionalContent: 'hidden', optionalContentGroups: [pdfReference(10, 0)] }],
          optionalContentGroups: [pdfReference(10, 0)],
          mark: 'none',
          noMarkBecause: 'optional-content',
        },
      ],
      false,
      ['bad-operands', 'bad-operands'],
    ]);
  });

  it('reports the largest finite matrix the fixture reaches, and refuses an infinite one', () => {
    const finite = overflowingFill(33);
    const infinite = overflowingFill(34);
    expect([
      [finite.paints, finite.walk.complete, finite.walk.warnings],
      [infinite.paints, infinite.walk.complete, infinite.walk.warnings.map(warning => warning.code)],
    ]).toStrictEqual([
      [
        [
          {
            ...COMMON,
            sequence: 0,
            operation: 'fill',
            hidden: false,
            transform: [8.589934592000001e306, 0, 0, 8.589934592000001e306, 0, 0],
            markedContent: [],
            mark: 'colour',
            colour: RED,
          },
        ],
        true,
        [],
      ],
      [
        [
          {
            ...COMMON,
            sequence: 0,
            operation: 'fill',
            hidden: false,
            transform: undefined,
            markedContent: [],
            mark: 'unknown',
            unknownBecause: 'geometry-not-finite',
            colour: RED,
          },
        ],
        false,
        ['bad-operands'],
      ],
    ]);
  });

  it('reports the cell of a tiling pattern drawn under a matrix that is not finite without its transform, and the next cell drawn where it is finite with it', () => {
    // ISO 32000-1:2008, 8.7.3.1: the cell is placed by the pattern matrix, which is finite here, but replicated over an area the paint's matrix gives no position.
    const objects = [
      { number: 100, body: streamBody('/PatternType 1/PaintType 1/TilingType 1/BBox[0 0 10 10]/XStep 10/YStep 10/Resources<<>>', `1 0 0 rg ${FILL}`) },
    ];
    const cells = (count: number): ReadonlyArray<unknown> => {
      const { paints, walk: result } = walk(
        { content: `q ${overflowing(count)}/Pattern cs /C scn ${FILL} Q /Pattern cs /C scn ${FILL}`, resources: '/Pattern<</C 100 0 R>>' },
        objects,
      );
      return [paints, result.complete, result.warnings.map(warning => warning.code)];
    };
    const cell = {
      ...COMMON,
      operation: 'fill',
      hidden: false,
      sources: [{ kind: 'page' }, { kind: 'tiling-pattern', objectNumber: 100, coloured: true }],
      markedContent: [],
    } as const;
    const placed = { ...cell, transform: [1, 0, 0, 1, 0, 0], mark: 'colour', colour: RED } as const;
    expect([cells(33), cells(34)]).toStrictEqual([
      [
        [
          { ...placed, sequence: 0 },
          { ...placed, sequence: 1 },
        ],
        true,
        [],
      ],
      [
        [
          { ...cell, sequence: 0, transform: undefined, mark: 'unknown', unknownBecause: 'geometry-not-finite', colour: RED },
          { ...placed, sequence: 1 },
        ],
        false,
        ['bad-operands', 'bad-operands'],
      ],
    ]);
  });

  it('reports a form drawn in the cell of a tiling pattern under a matrix that is not finite as every-draw does in once-per-state, in either order', () => {
    const red = 'fill DeviceRGB 1 0 0';
    const overflowed = 'fill unknown geometry-not-finite [DeviceRGB 1 0 0]';
    // `walk` expects once-per-state to give every-draw's judgement. Both cells run at the finite pattern matrix (ISO 32000-1:2008, 8.7.3.1), so only the matrix of the paint drawing the cell tells them apart.
    const objects = [
      {
        number: 100,
        body: streamBody('/PatternType 1/PaintType 1/TilingType 1/BBox[0 0 10 10]/XStep 10/YStep 10/Resources<</XObject<</A 101 0 R>>>>', '/A Do'),
      },
      form(101, `1 0 0 rg ${FILL}`),
    ];
    const drawn = (content: string): ReadonlyArray<unknown> => {
      const { paints, walk: result } = walk({ content, resources: '/Pattern<</C 100 0 R>>' }, objects);
      return [paints.map(paint => [describePaint(paint), paint.transform]), result.complete, result.warnings.map(warning => warning.code)];
    };
    const unplaced = `q ${overflowing(34)}/Pattern cs /C scn ${FILL} Q`;
    const placed = `/Pattern cs /C scn ${FILL}`;
    expect([drawn(`${unplaced} ${placed}`), drawn(`${placed} ${unplaced}`)]).toStrictEqual([
      [
        [
          [overflowed, undefined],
          [red, [1, 0, 0, 1, 0, 0]],
        ],
        false,
        ['bad-operands', 'bad-operands'],
      ],
      [
        [
          [red, [1, 0, 0, 1, 0, 0]],
          [overflowed, undefined],
        ],
        false,
        ['bad-operands', 'bad-operands'],
      ],
    ]);
  });

  it('reports a form drawn under a matrix that is not finite as every-draw does in once-per-state, before or after a draw under a finite one', () => {
    const red = 'fill DeviceRGB 1 0 0';
    const overflowed = 'fill unknown geometry-not-finite [DeviceRGB 1 0 0]';
    // `walk` expects once-per-state to give every-draw's judgement: here every draw is walked, since the draws under a matrix that is not finite, and the run of form B that made a paint under one, are not kept.
    const drawn = (content: string): ReadonlyArray<unknown> => {
      const { paints, walk: result } = walk({ content, resources: '/XObject<</A 100 0 R/B 101 0 R>>' }, [
        form(100, `1 0 0 rg ${FILL}`),
        form(101, `${overflowing(17)}1 0 0 rg ${FILL}`),
      ]);
      return [paints.map(paint => [describePaint(paint), paint.transform]), result.complete, result.warnings.map(warning => warning.code)];
    };
    // Form B's own 17 `cm` operators overflow under 17 more and stay finite alone.
    const inner = concatenated(Array.from({ length: 17 }, () => [2_000_000_000, 0, 0, 2_000_000_000, 0, 0] as const));
    expect([drawn(`/A Do q ${overflowing(34)}/A Do Q`), drawn(`q ${overflowing(34)}/A Do Q /A Do`), drawn(`q ${overflowing(17)}/B Do Q /B Do`)]).toStrictEqual([
      [
        [
          [red, [1, 0, 0, 1, 0, 0]],
          [overflowed, undefined],
        ],
        false,
        ['bad-operands'],
      ],
      [
        [
          [overflowed, undefined],
          [red, [1, 0, 0, 1, 0, 0]],
        ],
        false,
        ['bad-operands'],
      ],
      [
        [
          [overflowed, undefined],
          [red, inner],
        ],
        false,
        ['bad-operands'],
      ],
    ]);
  });

  describe('properties', () => {
    // Operands up to the largest magnitude the interpreter accepts, and ones that keep a product small, in chains long enough to overflow.
    const operand = fc.oneof(fc.integer({ min: -2_147_483_647, max: 2_147_483_647 }), fc.constantFrom(0, 1, -1, 2_147_483_647, -2_147_483_647));
    const matrix = fc.tuple(operand, operand, operand, operand, operand, operand);
    const numbersIn = (value: unknown): Array<number> =>
      typeof value === 'number' ? [value] : typeof value === 'object' && value !== null ? Object.values(value).flatMap(numbersIn) : [];

    it('reports the concatenated matrix where it is finite, and no number that is not finite', async () => {
      await fc.assert(
        fc.property(fc.array(matrix, { maxLength: 48, size: 'max' }), chain => {
          const content = `${chain.map(operands => `${operands.join(' ')} cm`).join(' ')} 1 0 0 rg ${FILL}`;
          const { paints, walk: result } = walkOnce(textPdfBytes({ pages: [{ content }] }), {});
          const ctm = concatenated(chain);
          const finite = ctm.every(value => Number.isFinite(value));
          expect([paints.map(paint => paint.transform), result.complete, numbersIn(paints).every(value => Number.isFinite(value))]).toStrictEqual([
            [finite ? ctm : undefined],
            finite,
            true,
          ]);
        }),
      );
    });
  });
});

// A page that sets ca to 10^`exponent`, written in full, and draws form 100, a transparency group, which sets it again and fills in red: the paint's alpha is the group's ca times its own (ISO 32000-1:2008, 11.6.4.4), 10^(2 × `exponent`). Ghostscript refuses a ca above 1 and the number passes 32 characters, which each give a renderers-differ warning, so the walk is never complete.
const alphaGroupPage = (exponent: number): TestPage & { readonly objects: ReadonlyArray<TestObject> } => {
  const resources = '/ExtGState<</G 101 0 R>>';
  return {
    content: '/G gs /A Do',
    resources: `${resources}/XObject<</A 100 0 R>>`,
    objects: [
      {
        number: 100,
        body: streamBody(`/Type/XObject/Subtype/Form/BBox[0 0 100 100]/Group<</S/Transparency>>/Resources<<${resources}>>`, `/G gs 1 0 0 rg ${FILL}`),
      },
      { number: 101, body: `<</Type/ExtGState/ca 1${'0'.repeat(exponent)}.0>>` },
    ],
  };
};

describe('alpha constants whose product is not finite', () => {
  it('reports the alpha below the largest double, and a paint whose alpha passes it without its alpha', () => {
    const walked = [154, 155].map(exponent => {
      const { objects, ...page } = alphaGroupPage(exponent);
      const { paints, walk: result } = walk(page, objects);
      return [paints, result.complete, result.warnings.map(warning => warning.code)];
    });
    const paint = {
      sequence: 0,
      operation: 'fill',
      inline: false,
      blendMode: 'Normal',
      softMasked: false,
      transfer: false,
      overprint: false,
      overprintMode: 0,
      hidden: false,
      transform: [1, 0, 0, 1, 0, 0],
      sources: [{ kind: 'page' }, { kind: 'form', objectNumber: 100 }],
      markedContent: [],
      optionalContentGroups: [],
      mark: 'colour',
      colour: { space: { family: 'DeviceRGB' }, components: [1, 0, 0], substituted: false, alternate: undefined },
    } as const;
    expect(walked).toStrictEqual([
      [[{ ...paint, alpha: 1e308 }], false, ['renderers-differ', 'renderers-differ', 'renderers-differ']],
      [[{ ...paint, alpha: undefined }], false, ['bad-operands', 'renderers-differ', 'renderers-differ', 'renderers-differ']],
    ]);
  });
});

// Each paint of the page as its operation, its overprint flag and its overprint mode.
const overprints = (page: TestPage, objects: ReadonlyArray<TestObject> = [], options: WalkPaintsOptions = {}): Array<string> =>
  walk(page, objects, options).paints.map(({ operation, overprint, overprintMode }) => `${operation} ${String(overprint)} ${String(overprintMode)}`);

describe('overprint', () => {
  const BOTH = '0 0 10 10 re B';

  // ISO 32000-1:2008, 8.4.5, Table 58: OP sets both flags unless op is in the same dictionary, which sets the nonstroking one; Table 52: both start false.
  it.each<[string, string, ReadonlyArray<string>]>([
    ['nothing', '', ['fill false 0', 'stroke false 0']],
    ['OP alone', '/OP true', ['fill true 0', 'stroke true 0']],
    ['op alone', '/op true', ['fill true 0', 'stroke false 0']],
    ['OP false and op true', '/OP false/op true', ['fill true 0', 'stroke false 0']],
    ['OP true and op false', '/OP true/op false', ['fill false 0', 'stroke true 0']],
  ])('reports the flags of a fill and stroke where the graphics state sets %s', (_name, entries, expected) => {
    expect(overprints({ content: `/S gs ${BOTH}`, resources: `/ExtGState<</S<<${entries}>>>>` })).toStrictEqual(expected);
  });

  it('reports the overprint mode OPM sets, 0 at the start (Table 52)', () => {
    const page: TestPage = { content: `${FILL} /M1 gs ${FILL} /M0 gs ${FILL}`, resources: '/ExtGState<</M1<</OPM 1>>/M0<</OPM 0>>>>' };
    expect(overprints(page)).toStrictEqual(['fill false 0', 'fill false 1', 'fill false 0']);
  });

  it('keeps a flag op leaves unset where OP is absent, and an OPM that a later dictionary leaves out', () => {
    const page: TestPage = { content: `/A gs /B gs ${BOTH}`, resources: '/ExtGState<</A<</OP true/OPM 1>>/B<</op false>>>>' };
    expect(overprints(page)).toStrictEqual(['fill false 1', 'stroke true 1']);
  });

  it('ignores an OP or op that is not a boolean and an OPM other than 0 or 1, keeping what was set before', () => {
    const page: TestPage = {
      content: `/N gs ${FILL} /A gs /B gs ${BOTH}`,
      resources: '/ExtGState<</N<</OP 1/op 1/OPM 2>>/A<</OP true/OPM 1>>/B<</OP 0/op 0/OPM 2>>>>',
    };
    expect(overprints(page)).toStrictEqual(['fill false 0', 'fill true 1', 'stroke true 1']);
  });

  it('restores the flags and mode at Q', () => {
    const page: TestPage = { content: `q /S gs ${BOTH} Q ${BOTH}`, resources: '/ExtGState<</S<</OP true/OPM 1>>>>' };
    expect(overprints(page)).toStrictEqual(['fill true 1', 'stroke true 1', 'fill false 0', 'stroke false 0']);
  });

  it('applies the flags of a graphics state read before when gs selects it again', () => {
    const page: TestPage = { content: `/A gs ${FILL} /Z gs ${FILL} /A gs ${FILL}`, resources: '/ExtGState<</A 101 0 R/Z<</op false/OPM 0>>>>' };
    expect(overprints(page, [{ number: 101, body: '<</Type/ExtGState/op true/OPM 1>>' }])).toStrictEqual(['fill true 1', 'fill false 0', 'fill true 1']);
  });

  it('gives a form, an image, a shading and text the flags of the state they are drawn in, the stroking one to a text stroke', () => {
    const page: TestPage = {
      content: '/S gs /F Do /Im Do /Sh sh BT /F1 10 Tf 2 Tr (A) Tj ET',
      resources: '/ExtGState<</S<</OP false/op true/OPM 1>>>>/XObject<</F 100 0 R/Im 101 0 R>>/Shading<</Sh 102 0 R>>/Font<</F1 103 0 R>>',
    };
    const objects: ReadonlyArray<TestObject> = [
      form(100, `0 0 1 RG ${BOTH}`),
      { number: 101, body: streamBody('/Type/XObject/Subtype/Image/Width 1/Height 1/ColorSpace/DeviceGray/BitsPerComponent 8', '\u0000') },
      { number: 102, body: '<</ShadingType 2/ColorSpace/DeviceGray/Coords[0 0 10 0]/Function<</FunctionType 2/Domain[0 1]/C0[0]/C1[1]/N 1>>>>' },
      { number: 103, body: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>' },
    ];
    expect(overprints(page, objects)).toStrictEqual([
      'fill true 1',
      'stroke false 1',
      'image true 1',
      'shading true 1',
      'text-fill true 1',
      'text-stroke false 1',
    ]);
  });

  // 8.7.4.1, Table 76: a shading pattern's ExtGState is "put into effect temporarily while the shading pattern is painted", so its entries apply to the space the pattern is the colour of, and OP and op to it as Table 58 sets them.
  const SHADING = '<</ShadingType 2/ColorSpace/DeviceGray/Coords[0 0 10 0]/Function<</FunctionType 2/Domain[0 1]/C0[0]/C1[1]/N 1>>>>';
  it.each<[string, string, string, ReadonlyArray<string>]>([
    ['a fill sets op and OPM', '/Pattern cs /P scn 0 0 1 RG', '/op true/OPM 1', ['fill true 1', 'stroke false 0']],
    ['a stroke sets op and OPM', '/Pattern CS /P SCN 0 0 1 rg', '/op true/OPM 1', ['fill false 0', 'stroke false 1']],
    ['a stroke sets OP', '/Pattern CS /P SCN 0 0 1 rg', '/OP true', ['fill false 0', 'stroke true 0']],
  ])("reports the overprint a shading pattern's ExtGState sets where %s, for the pattern's space only", (_name, colours, entries, expected) => {
    const page: TestPage = { content: `${colours} ${BOTH}`, resources: `/Pattern<</P<</PatternType 2/Shading ${SHADING}/ExtGState<<${entries}>>>>>>` };
    expect(overprints(page)).toStrictEqual(expected);
  });

  it("keeps the paint's overprint where a shading pattern's ExtGState leaves it unset, and the state's after the pattern is painted", () => {
    const page: TestPage = {
      content: `/S gs /Pattern cs /P scn ${FILL} 0 g ${FILL}`,
      resources: `/ExtGState<</S<</op true/OPM 1>>>>/Pattern<</P<</PatternType 2/Shading ${SHADING}/ExtGState<</OPM 0>>>>>>`,
    };
    expect(overprints(page)).toStrictEqual(['fill true 0', 'fill true 1']);
  });

  it('walks both draws of a form whose states differ only in op under once-per-state', () => {
    const page: TestPage = {
      content: '/On gs /F Do /Off gs /F Do /On gs /F Do',
      resources: '/ExtGState<</On<</op true>>/Off<</op false>>>>/XObject<</F 100 0 R>>',
    };
    const { paints, walk: result } = walk(page, [form(100, `1 g ${FILL}`)], { forms: 'once-per-state' });
    expect([paints.map(({ overprint }) => overprint), result.formReuse]).toStrictEqual([[true, false], { skipped: 1, pastBounds: 0 }]);
  });
});

describe('patterns and Type 3 glyphs', () => {
  // ISO 32000-1:2008, 7.3.10: an indirect object may be used wherever an object of its type may, the family name of a colour space included.
  it.each(['/Pattern', '102 0 R'])(
    'reports whether each tiling pattern in the paint sources is coloured, in Pattern spaces whose family is written %s',
    family => {
      // ISO 32000-1:2008, 8.7.3.3: PaintType 1 sets colours in its cell, while PaintType 2 takes the colour of the paint that draws it.
      const cell = '/PatternType 1/TilingType 1/BBox[0 0 5 5]/XStep 5/YStep 5/Resources<<>>';
      const objects = [
        { number: 100, body: streamBody(`${cell}/PaintType 1`, `0.25 g ${FILL}`) },
        { number: 101, body: streamBody(`${cell}/PaintType 2`, FILL) },
        { number: 102, body: '/Pattern' },
      ];
      const resources = `/ColorSpace<</Coloured[${family}]/Base[${family}/DeviceGray]>>/Pattern<</C 100 0 R/U 101 0 R>>`;
      const { paints, walk: result } = walk({ content: `/Coloured cs /C scn ${FILL} /Base cs 0.75 /U scn ${FILL}`, resources }, objects);
      expect([result.complete, result.warnings]).toStrictEqual([true, []]);
      expect(paints.map(paint => [describePaint(paint), paint.sources])).toStrictEqual([
        ['fill DeviceGray 0.25', [{ kind: 'page' }, { kind: 'tiling-pattern', objectNumber: 100, coloured: true }]],
        ['fill DeviceGray 0.75', [{ kind: 'page' }, { kind: 'tiling-pattern', objectNumber: 101, coloured: false }]],
      ]);
    },
  );

  it('reports a transfer function on the paint that draws a tiling cell', () => {
    // ISO 32000-1:2008, 11.6.7: the tiling cell is implicitly enclosed in a group drawn with the paint's graphics state.
    const cell = {
      number: 100,
      body: streamBody(
        '/PatternType 1/PaintType 1/TilingType 1/BBox[0 0 5 5]/XStep 5/YStep 5/Resources<</ExtGState<</Identity<</TR/Identity>>>>>>',
        `/Identity gs 0.25 g ${FILL}`,
      ),
    };
    const resources = '/Pattern<</C 100 0 R>>/ExtGState<</Inv<</TR<</FunctionType 2/Domain[0 1]/C0[1]/C1[0]/N 1>>>>>>';
    const content = `/Pattern cs /C scn ${FILL} /Inv gs ${FILL}`;
    const { paints } = walk({ content, resources }, [cell]);
    expect(paints.map(paint => [describePaint(paint), paint.transfer])).toStrictEqual([
      ['fill DeviceGray 0.25', false],
      ['fill unknown transfer-function [DeviceGray 0.25]', true],
    ]);
  });

  it("paints an uncoloured tiling pattern's cell in the colour scn gave, whatever colour its cell sets", () => {
    const pattern: TestObject = {
      number: 100,
      body: streamBody('/PatternType 1/PaintType 2/TilingType 1/BBox[0 0 5 5]/XStep 5/YStep 5/Resources<<>>', `0 0 1 rg ${FILL} 0 0 1 1 re S`),
    };
    const { paints } = walk({ content: `/P0 cs 1 0 0 /U scn ${FILL}`, resources: '/ColorSpace<</P0[/Pattern/DeviceRGB]>>/Pattern<</U 100 0 R>>' }, [pattern]);
    expect(paints.map(paint => [describePaint(paint), paint.sources.at(-1)?.kind])).toStrictEqual([
      ['fill DeviceRGB 1 0 0', 'tiling-pattern'],
      ['stroke DeviceRGB 1 0 0', 'tiling-pattern'],
    ]);
  });

  it('paints the procedure of a d1 glyph in the fill colour of the text, unknown where a stroking mode has another stroke colour or one that cannot be read, and unmarked only where both alphas are 0', () => {
    // Table 113: a d1 glyph's colour "shall be determined by the graphics state in effect each time this glyph is painted"; a renderer strokes it at the stroke alpha in a stroking mode, and MuPDF 1.25.1 in the stroke colour.
    const objects = [TYPE3('/a 101 0 R'), { number: 101, body: streamBody('', '1000 0 0 0 750 750 d1 0 0 1 rg 0 0 750 750 re f 0 0 10 10 re S') }];
    const resources = '/Font<</T3 100 0 R>>/ExtGState<</Fill0<</ca 0/CA 1>>/Both0<</ca 0/CA 0>>>>';
    const content = 'BT /T3 10 Tf 1 0 0 rg 0 1 0 RG (a) Tj 1 Tr (a) Tj 1 0 0 RG /Fill0 gs (a) Tj /Both0 gs (a) Tj ET';
    expect(described({ content, resources }, objects)).toStrictEqual([
      'fill DeviceRGB 1 0 0',
      'stroke DeviceRGB 1 0 0',
      'fill unknown type3-stroke-colour',
      'stroke unknown type3-stroke-colour',
      'fill DeviceRGB 1 0 0',
      'stroke DeviceRGB 1 0 0',
      'fill none alpha',
      'stroke none alpha',
    ]);
    // A stroke colour in a space the resources lack cannot be compared with the fill colour.
    expect(described({ content: 'BT /T3 10 Tf 1 0 0 rg /Missing CS 1 SC 1 Tr (a) Tj ET', resources }, objects)).toStrictEqual([
      'fill unknown colour-unresolved',
      'stroke unknown colour-unresolved',
    ]);
  });

  // The fill is in the DeviceN space [/Gold/#ff#01] whose second name is not UTF-8, at 1 0.5; the stroke in the space given, written apart from it.
  it.each([
    ['the same names and tints', '[/DeviceN[/Gold/#ff#01]/DeviceGray 102 0 R]', '1 0.5', 'colour'],
    ['another name that is not UTF-8', '[/DeviceN[/Gold/#ff#02]/DeviceGray 102 0 R]', '1 0.5', 'type3-stroke-colour'],
    ['the names in another order', '[/DeviceN[/#ff#01/Gold]/DeviceGray 102 0 R]', '1 0.5', 'type3-stroke-colour'],
    ['another tint', '[/DeviceN[/Gold/#ff#01]/DeviceGray 102 0 R]', '1 0.25', 'type3-stroke-colour'],
    ['one name fewer', '[/DeviceN[/Gold]/DeviceGray 103 0 R]', '1', 'type3-stroke-colour'],
    ['another family', '[/Separation/Gold/DeviceGray 103 0 R]', '1', 'type3-stroke-colour'],
  ])('compares the stroke colour of a d1 glyph with the fill colour by %s', (_, stroke, tints, expected) => {
    const program = { number: 102, body: streamBody('/FunctionType 4/Domain[0 1 0 1]/Range[0 1]', '{ pop }') };
    const single = { number: 103, body: streamBody('/FunctionType 4/Domain[0 1]/Range[0 1]', '{ }') };
    const objects = [TYPE3('/a 101 0 R'), { number: 101, body: streamBody('', `1000 0 0 0 750 750 d1 ${FILL}`) }, program, single];
    const resources = `/Font<</T3 100 0 R>>/ColorSpace<</F[/DeviceN[/Gold/#ff#01]/DeviceGray 102 0 R]/S${stroke}>>`;
    const { paints } = walk({ content: `BT /T3 10 Tf 2 Tr /F cs 1 0.5 scn /S CS ${tints} SCN (a) Tj ET`, resources }, objects);
    expect(paints.map(paint => (paint.mark === 'unknown' ? paint.unknownBecause : paint.mark))).toStrictEqual([expected]);
  });

  it('compares the stroke and fill colours of d1 glyphs once for all their paints', () => {
    // Spaces F and S name 60 components alike; the padding gives every procedure one length, so that only its paints differ.
    const names = Array.from({ length: 60 }, (_, index) => `/C${String(index + 10)}`).join('');
    const space = `[/DeviceN[${names}]/DeviceGray 102 0 R]`;
    const spent = (paints: number, mode: number): number => {
      const objects = [
        TYPE3('/a 101 0 R'),
        { number: 101, body: streamBody('', `1000 0 0 0 750 750 d1 ${'0 0 1 1 re f '.repeat(paints)}`.padEnd(200)) },
        { number: 102, body: streamBody(`/FunctionType 4/Domain[${'0 1 '.repeat(60)}]/Range[0 1]`, `{ ${'pop '.repeat(59)}}`) },
      ];
      const page = {
        content: `BT /T3 10 Tf ${String(mode)} Tr /F cs /S CS (a) Tj (a) Tj ET`,
        resources: `/Font<</T3 100 0 R>>/ColorSpace<</F ${space}/S ${space}>>`,
      };
      return resolved(textPdfBytes({ pages: [page], objects })).spent;
    };
    expect([spent(10, 2), spent(10, 0)]).toStrictEqual([spent(1, 2), spent(1, 0)]);
    // Render mode 2 also reads the stroke's space, selects its colour and compares the colours, 7,680 bytes each for 60 components, looks 60 tints up and compares the 180 bytes of the names and, at 128 bytes, the component of the alternate colours.
    expect(spent(1, 2) - spent(1, 0)).toBe(3 * 7680 + 60 + 180 + 128);
  });

  it('reports the paints of a glyph procedure that begins with neither d0 nor d1 as unknown', () => {
    // Table 112: the procedure's "first operator" is "either d0 or d1"; renderers paint such a glyph in differing colours.
    const objects = [TYPE3('/a 101 0 R'), { number: 101, body: streamBody('', '1 g 1000 0 0 0 1000 1000 d1 0 0 1000 1000 re f') }];
    expect(described({ content: 'BT /T3 10 Tf 0 g (a) Tj ET', resources: '/Font<</T3 100 0 R>>' }, objects)).toStrictEqual(['fill unknown colour-unresolved']);
  });

  it("counts a tiling cell's own alpha, whatever the paint's", () => {
    // 11.6.7 composites the cell at the paint's alpha, but MuPDF 1.25.1 and Poppler 25.03 draw a pattern stroked at a stroke alpha of 0.
    const pattern: TestObject = {
      number: 100,
      body: streamBody(
        '/PatternType 1/PaintType 1/TilingType 1/BBox[0 0 5 5]/XStep 5/YStep 5/Resources<</ExtGState<</One<</ca 1>>/Zero<</ca 0>>>>>>',
        `/One gs 1 0 0 rg ${FILL} /Zero gs ${FILL}`,
      ),
    };
    const resources = '/Pattern<</C 100 0 R>>/ExtGState<</Clear<</ca 0>>>>';
    expect(described({ content: `/Clear gs /Pattern cs /C scn ${FILL}`, resources }, [pattern])).toStrictEqual(['fill DeviceRGB 1 0 0', 'fill none alpha']);
  });

  it('names the glyph procedure a paint is in by its object number, glyph name and first operator', () => {
    const objects = [TYPE3('/a 101 0 R'), { number: 101, body: streamBody('', '1000 0 d0 0 0 1 rg 0 0 750 750 re f') }];
    const { paints } = walk({ content: 'BT /T3 10 Tf (a) Tj ET', resources: '/Font<</T3 100 0 R>>' }, objects);
    expect(paints.map(paint => paint.sources)).toStrictEqual([[{ kind: 'page' }, { kind: 'type3-glyph', objectNumber: 101, glyphName: 'a', described: 'd0' }]]);
  });

  it('reports a Type 3 glyph whose procedure is missing as unknown, and a d0 glyph by its own paints', () => {
    const objects = [TYPE3('/a 101 0 R'), { number: 101, body: streamBody('', '1000 0 d0 0 0 1 rg 0 0 750 750 re f') }];
    expect(described({ content: `BT /T3 10 Tf 1 0 0 rg (ab) Tj ET 0.75 g ${FILL}`, resources: '/Font<</T3 100 0 R>>' }, objects)).toStrictEqual([
      'fill DeviceRGB 0 0 1',
      'text-fill unknown colour-unresolved',
      'fill DeviceGray 0.75',
    ]);
  });
});

// A form without Resources, and form 101 with the ExtGState entries given that draws form 102 as B.
const bare = (number: number, content: string): TestObject => ({ number, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 100 100]', content) });
const drawing = (states: string): TestObject => ({
  number: 101,
  body: streamBody(`/Type/XObject/Subtype/Form/BBox[0 0 100 100]/Resources<</XObject<</B 102 0 R>>/ExtGState<<${states}>>>>`, '/B Do'),
});

// Whether the walk is complete, and its renderers-differ warnings, where form 102 sets the page's ExtGState Z, ca 0, from inside form 101, whose own Z has the entries given.
const inheritedWalk = (states: string): readonly [boolean, number] => {
  const { walk: walked } = walk({ content: '/A Do', resources: '/XObject<</A 101 0 R/B 102 0 R>>/ExtGState<</Z 103 0 R>>' }, [
    drawing(states),
    bare(102, `/Z gs 1 0 0 rg ${FILL}`),
    { number: 103, body: '<</ca 0>>' },
  ]);
  return [walked.complete, walked.warnings.filter(warning => warning.code === 'renderers-differ').length];
};

describe('content renderers draw differently', () => {
  it.each([
    ['a render mode that is not an integer', `BT /F1 10 Tf 0.5 Tr (A) Tj ET`],
    ['a render mode past 7', `BT /F1 10 Tf 8 Tr (A) Tj ET`],
    ['operands past those an operator takes', `0 1 g ${FILL}`],
    ['an XObject that is neither a form nor an image', '/X Do'],
    ['an image mask of 8 bits a sample', '/M Do'],
    ['an inline image mask of 8 bits a sample', 'BI /IM true /W 1 /H 1 /BPC 8 ID x EI'],
    ['an EMC in a form that would end the hidden sequence drawing it', `/OC /Off BDC /E Do 0 g ${FILL} EMC`],
  ])('marks the walk incomplete for %s', (_name, content) => {
    const objects: ReadonlyArray<TestObject> = [
      { number: 100, body: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>' },
      { number: 101, body: streamBody('/Type/XObject/BBox[0 0 10 10]/Resources<<>>', FILL) },
      { number: 102, body: streamBody('/Type/XObject/Subtype/Image/Width 1/Height 1/ImageMask true/BitsPerComponent 8', '\u00ff') },
      form(103, 'EMC'),
    ];
    const resources = `${PROPERTIES}/Font<</F1 100 0 R>>/XObject<</X 101 0 R/M 102 0 R/E 103 0 R>>`;
    const { walk: result } = walk({ content, resources }, objects);
    expect([result.complete, result.warnings.filter(warning => warning.code === 'renderers-differ').length]).toStrictEqual([false, 1]);
  });

  const resources =
    '/ExtGState<</D<</BM/Difference>>/U<</BM/Foo>>/UA<</BM[/Foo]>>>>/ColorSpace<</DeviceRGB[/DeviceN[/A/B/C]/DeviceGray 100 0 R]/DeviceCMYK/DeviceCMYK>>/XObject<</F 101 0 R>>/Pattern<</C 102 0 R>>';
  const objects: ReadonlyArray<TestObject> = [
    { number: 100, body: streamBody('/FunctionType 4/Domain[0 1 0 1 0 1]/Range[0 1]', '{ pop pop pop 0 }') },
    form(101, `Q 1 g ${FILL}`),
    { number: 102, body: streamBody('/PatternType 1/PaintType 1/TilingType 1/BBox[0 0 10 10]/XStep 10/YStep 10/Resources<<>>', `Q 1 g ${FILL}`) },
  ];
  // Ghostscript 10.05.1 and Poppler 25.03 ignore a Q with no state to restore, and MuPDF 1.25.1 resets the state in page content, a tiling cell and a glyph procedure; Ghostscript and Poppler keep the blend mode for a BM name they do not know, and MuPDF sets Normal; Poppler reads a ColorSpace resource named like a device family.
  it.each([
    ['a Q with no state to restore in page content', `1 g Q ${FILL}`, false],
    ['a Q with no state to restore in a tiling cell', `/Pattern cs /C scn ${FILL}`, false],
    ['a Q with no state to restore in a form, which renderers all ignore', '/F Do', true],
    ['a blend mode name renderers do not know, after another blend mode', `/D gs /U gs 1 g ${FILL}`, false],
    ['a blend mode name renderers do not know, after Normal', `/U gs 1 g ${FILL}`, true],
    ['an array of blend modes none of which is known, which 11.3.5 reads as Normal', `/D gs /UA gs 1 g ${FILL}`, true],
    ['a ColorSpace resource named DeviceRGB', `/DeviceRGB cs 1 1 1 sc ${FILL}`, false],
    ['a ColorSpace resource named DeviceCMYK that is DeviceCMYK', `/DeviceCMYK cs 0 0 0 0 sc ${FILL}`, true],
    // Table C.1 bounds integers at 2^31 - 1; Ghostscript and MuPDF paint a gray of 2147483648.5 black.
    ['an operand past the 32-bit integers of Table C.1', `2147483648.5 Tc ${FILL}`, false],
    ['an operand at the largest 32-bit integer', `2147483647 Tc ${FILL}`, true],
    ['an operand one above the smallest 32-bit integer', `-2147483647 Tc ${FILL}`, true],
    ['an operand of -2^31, which Ghostscript and MuPDF read otherwise as a real', `-2147483648.0 Tc ${FILL}`, false],
  ])('reads %s', (_name, content, complete) => {
    const { walk: result } = walk({ content, resources }, objects);
    expect([result.complete, result.warnings.filter(warning => warning.code === 'renderers-differ').length]).toStrictEqual([complete, complete ? 0 : 1]);
  });

  it('marks the walk incomplete where a stream without Resources names a resource the stream drawing it gives another value', () => {
    // 7.8.3 gives a form without Resources the page's; Ghostscript 10.05.1, MuPDF 1.25.1 and Poppler 25.03 give it those of the stream that draws it.
    expect([inheritedWalk('/Z<</ca 1>>'), inheritedWalk('/Z 103 0 R')]).toStrictEqual([
      [false, 1],
      [true, 0],
    ]);
  });

  it('marks the walk incomplete where a tiling pattern without Resources names a resource, which renderers do not find', () => {
    const pattern: TestObject = {
      number: 101,
      body: streamBody('/PatternType 1/PaintType 1/TilingType 1/BBox[0 0 10 10]/XStep 10/YStep 10', `/Z gs 1 0 0 rg ${FILL}`),
    };
    const { walk: walked } = walk({ content: `/Pattern cs /P scn ${FILL}`, resources: '/Pattern<</P 101 0 R>>/ExtGState<</Z<</ca 0>>>>' }, [pattern]);
    expect([walked.complete, walked.warnings.filter(warning => warning.code === 'renderers-differ').length]).toStrictEqual([false, 1]);
  });

  // Ghostscript 10.05.1 drops a graphics state parameter dictionary with an entry of a type or value it refuses, its alpha constants with it, where MuPDF 1.25.1, Poppler 25.03 and the walk ignore the entry alone.
  it.each([
    ['OP 1', '<</OP 1/ca 0>>', false],
    ['TR null', '<</TR null/ca 0>>', false],
    ['TR with three functions', '<</TR[/Identity/Identity/Identity]/ca 0>>', false],
    ['ML 0', '<</ML 0/ca 0>>', false],
    ['LJ 9', '<</LJ 9/ca 0>>', false],
    ['a dash of zeros', '<</D[[0 0]0]/ca 0>>', false],
    ['HT /Foo', '<</HT/Foo/ca 0>>', false],
    ['Font 5', '<</Font 5/ca 0>>', false],
    ['SMask /Foo', '<</SMask/Foo/ca 0>>', false],
    ['BM /Foo', '<</BM/Foo/ca 0>>', false],
    ['ca past 2^31', '<</ca -3000000000.0>>', false],
    ['ca written twice, of which Ghostscript reads the first', '<</ca 1/ca 0>>', false],
    ['only BM /Foo, which changes nothing', '<</BM/Foo>>', true],
    [
      'entries Ghostscript accepts',
      '<</OP true/op false/OPM 1/ML 10/LJ 1/LC 3/D[[3]0]/HT/Default/SMask/None/BM/Multiply/TR/Identity/RI/Foo/AIS 0/ca 0>>',
      true,
    ],
  ])('reads a graphics state with %s', (_name, state, complete) => {
    const { walk: result } = walk({ content: `/S gs 1 0 0 rg ${FILL}`, resources: `/ExtGState<</S ${state}>>` });
    expect([result.complete, result.warnings.filter(warning => warning.code === 'renderers-differ').length]).toStrictEqual([complete, complete ? 0 : 1]);
  });

  // MuPDF 1.25.1 reads a stream's dictionary where a dictionary is required, and Ghostscript 10.05.1 or Poppler 25.03 ignore it; Poppler looks a family name up in the resources of every stream drawing the content; Ghostscript reads the first of a repeated key, the others the last.
  it.each([
    ['an ExtGState that is a stream', { content: `/S gs 1 0 0 rg ${FILL}`, resources: '/ExtGState<</S 104 0 R>>' }],
    ['a resource category that is a stream', { content: `/S gs 1 0 0 rg ${FILL}`, resources: '/ExtGState 105 0 R' }],
    ['a transparency Group that is a stream', { content: '/G Do', resources: '/XObject<</G 106 0 R>>' }],
    ['a resource name written twice', { content: `/S gs 1 0 0 rg ${FILL}`, resources: '/ExtGState<</S<</ca 1>>/S<</ca 0>>>>' }],
    [
      'a family name a stream drawing the content defines as a ColorSpace resource',
      { content: '/E Do', resources: '/XObject<</E 107 0 R>>/ColorSpace<</DeviceGray/DeviceRGB>>' },
    ],
  ])('marks the walk incomplete for %s', (_name, page) => {
    const objects: ReadonlyArray<TestObject> = [
      { number: 104, body: streamBody('/ca 0', '') },
      { number: 105, body: streamBody('/S<</ca 0>>', '') },
      { number: 106, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 100 100]/Resources<<>>/Group 108 0 R', FILL) },
      form(107, `/DeviceGray cs 1 sc ${FILL}`),
      { number: 108, body: streamBody('/S/Transparency', '') },
    ];
    const { walk: result } = walk(page, objects);
    expect([result.complete, result.warnings.filter(warning => warning.code === 'renderers-differ').length]).toStrictEqual([false, 1]);
  });

  // Table 74 allows names in SCN and scn only, in a Pattern space, and numbers in SC and sc only outside one; 7.8.2 joins content streams, through a comment in MuPDF 1.25.1 and Poppler 25.03; Ghostscript 10.05.1 reads the first of a repeated key and paints an image mask with a ColorSpace as an image; Poppler reads a PaintType of 2.0 as coloured and applies colour operators in a d1 glyph it does not cache.
  it.each([
    ['a name operand to sc', { content: `/DeviceGray cs 1 /P sc ${FILL}` }, false],
    ['a name operand to scn outside a Pattern space', { content: `/DeviceGray cs 1 /P scn ${FILL}` }, false],
    ['sc in a Pattern space', { content: `/UP cs 0 /U scn 1 sc ${FILL}` }, false],
    ['scn with a pattern in a Pattern space', { content: `/UP cs 0 /U scn ${FILL}` }, true],
    ['sc with numbers in DeviceGray', { content: `/DeviceGray cs 1 sc ${FILL}` }, true],
    ['a comment ending a content stream', { content: ['0 g %c', `1 g\n${FILL}`] }, false],
    ['a comment ended before the next content stream', { content: ['0 g %c\n', `1 g ${FILL}`] }, true],
    ['an inline image writing ImageMask twice', { content: `1 g BI /W 8 /H 1 /IM true /ImageMask false /BPC 1 ID \u0000 EI` }, false],
    ['an image that repeats a key', { content: '1 g /R Do' }, false],
    ['an image mask with a ColorSpace', { content: '1 g /C Do' }, false],
    ['a tiling pattern whose PaintType is 2.0', { content: `/UP cs 1 /T scn ${FILL}` }, false],
    ['a colour operator in a d1 glyph procedure', { content: 'BT /T3 10 Tf 1 g (b) Tj ET' }, false],
    ['a d1 glyph procedure without colour operators', { content: 'BT /T3 10 Tf 1 g (a) Tj ET' }, true],
    ['a page dictionary that repeats a key', { content: FILL, entries: '/Rotate 0/Rotate 90' }, false],
    ['an Indexed index written as a real', { content: `/I cs 0.49999999 sc ${FILL}` }, false],
    ['an Indexed index written as an integer', { content: `/I cs 1 sc ${FILL}` }, true],
    ['a glued fill and restore', { content: `q 0 g ${FILL}Q` }, false],
    ['an operator Annex A does not define between BX and EX', { content: `BX 0 g ${FILL} foo EX` }, false],
    ['a gray outside 0 to 1', { content: `1.5 g ${FILL}` }, false],
  ])('reads %s', (_name, page, complete) => {
    const objects: ReadonlyArray<TestObject> = [
      { number: 101, body: streamBody('/PatternType 1/PaintType 2/TilingType 1/BBox[0 0 10 10]/XStep 10/YStep 10/Resources<<>>', FILL) },
      { number: 102, body: streamBody('/Type/XObject/Subtype/Image/Width 8/Height 1/ImageMask false/ImageMask true/BitsPerComponent 1', '\u0000') },
      { number: 103, body: streamBody('/Type/XObject/Subtype/Image/Width 8/Height 1/ImageMask true/ColorSpace/DeviceGray/BitsPerComponent 1', '\u0000') },
      { number: 104, body: streamBody('/PatternType 1/PaintType 2.0/TilingType 1/BBox[0 0 10 10]/XStep 10/YStep 10/Resources<<>>', FILL) },
      { ...TYPE3('/a 105 0 R/b 106 0 R'), number: 107 },
      { number: 105, body: streamBody('', `1000 0 0 0 750 750 d1 ${FILL}`) },
      { number: 106, body: streamBody('', `1000 0 0 0 750 750 d1 0 g ${FILL}`) },
    ];
    const resources =
      '/ColorSpace<</UP[/Pattern/DeviceGray]/I[/Indexed/DeviceGray 1<FF00>]>>/Pattern<</P 101 0 R/U 101 0 R/T 104 0 R>>/XObject<</R 102 0 R/C 103 0 R>>/Font<</T3 107 0 R>>';
    const { walk: result } = walk({ ...page, resources }, objects);
    expect([result.complete, result.warnings.some(warning => warning.code === 'renderers-differ')]).toStrictEqual([complete, !complete]);
  });

  it('marks the walk incomplete where a page tree node the page inherits from repeats a key', () => {
    const document = loadDocument(
      textPdfBytes({ pages: [{ content: `/Z gs 1 0 0 rg ${FILL}` }], root: '/Resources<</ExtGState<</Z<</ca 1>>>>>>/Resources<</ExtGState<</Z<</ca 0>>>>>>' }),
    );
    const result = walkPaints(document, 0, none);
    expect([result.complete, result.warnings.some(warning => warning.code === 'renderers-differ')]).toStrictEqual([false, true]);
  });

  it('marks the walk incomplete for printable annotation flags that are not an integer, and not for those that are', () => {
    const page: TestPage = { content: '', entries: '/Annots[100 0 R]' };
    const flagged = (flags: string): PaintWalk =>
      walk(page, [{ number: 100, body: `<</Type/Annot/Subtype/Square/Rect[0 0 10 10]/F ${flags}/AP<</N 101 0 R>>>>` }, form(101, FILL)], {
        annotations: 'printable',
      }).walk;
    expect([flagged('4.0').complete, flagged('4').complete, flagged('0').complete]).toStrictEqual([false, true, true]);
  });
});

// What a walk says of the content it read: whether it is complete, and its renderers-differ warnings.
const reading = ({ walk: result }: Walked): readonly [boolean, number] => [
  result.complete,
  result.warnings.filter(warning => warning.code === 'renderers-differ').length,
];

// The gray 1 written in the number of characters given.
const one = (characters: number): string => `1.${'0'.repeat(characters - 2)}`;

// A tint transform that gives the gray 1, written in the number of characters given, at tint 0.
const whiteTint = (characters: number): string => `<</FunctionType 2/Domain[0 1]/C0[${one(characters)}]/C1[0]/N 1>>`;

// A Separation space with that tint transform.
const whiteSpot = (characters: number): string => `[/Separation/Spot/DeviceGray ${whiteTint(characters)}]`;

// A spot at tint 0 whose colour space is object 100, beside object 101.
const spot = (space: string, other: string): Walked =>
  walk({ content: `/S cs 0 sc ${FILL}`, resources: '/ColorSpace<</S 100 0 R>>' }, [
    { number: 100, body: space },
    { number: 101, body: other },
  ]);

const told = (walked: Walked): ReadonlyArray<unknown> => [walked.paints.map(paint => describePaint(paint)), ...reading(walked)];

// The paints of the first page of a file, and whether its walk is complete.
const completed = (bytes: Uint8Array): ReadonlyArray<unknown> => {
  const paints: Array<string> = [];
  const result = walkPaints(loadDocument(bytes), 0, paint => {
    paints.push(describePaint(paint));
    return undefined;
  });
  return [paints, result.complete];
};

// Whether the walk of a page is complete whose graphics state, object 100, the source writes with the line width given, before and after the object is set.
const completeAroundSet = (written: string): ReadonlyArray<boolean> => {
  const document = loadDocument(
    textPdfBytes({
      pages: [{ content: `/A gs 1 g ${FILL}`, resources: '/ExtGState<</A 100 0 R>>' }],
      objects: [{ number: 100, body: `<</LW ${written}>>` }],
    }),
  );
  const before = walkPaints(document, 0, none).complete;
  internalsOf(document)?.objects.set(pdfReference(100, 0), pdfDictionary());
  return [before, walkPaints(document, 0, none).complete];
};

describe('numbers outside the regular spelling', () => {
  // Ghostscript 10.05.1 and MuPDF 1.25.1 read a number into 256 characters and cut a longer one, which paints black.
  it.each([
    ['a number of 32 characters', `${one(32)} g ${FILL}`, true],
    ['a number of 33 characters', `${one(33)} g ${FILL}`, false],
    ['numbers with a minus sign, without an integer part and without a fraction', `-0 -.0 0. .0 k ${FILL}`, true],
    // All three renderers read a plus sign and zeros before a digit as 7.3.3 does.
    ['a plus sign', `+1 g ${FILL}`, true],
    ['a zero before a digit', `01 g ${FILL}`, true],
    ['a number of 33 characters in an array operand', `[${one(33)}] 0 d 1 g ${FILL}`, false],
    ['a number of 33 characters in a form', '/F Do', false],
    ['a number of 33 characters after the last operator', `1 g ${FILL} ${one(33)}`, false],
    // Ghostscript 10.05.1 and Poppler 25.03 end a name at a null byte, Poppler reads a delimiter after one hexadecimal digit as the second, and MuPDF 1.25.1 keeps 127 bytes of a name.
    ['a name with an escaped space', `/T#20A BMC 1 g ${FILL} EMC`, true],
    ['a name with a null byte', `/T#00A BMC 1 g ${FILL} EMC`, false],
    ['a name with a number sign before one hexadecimal digit', `/T#4 BMC 1 g ${FILL} EMC`, false],
    ['a name of 127 bytes', `/${'T'.repeat(127)} BMC 1 g ${FILL} EMC`, true],
    ['a name of 128 bytes', `/${'T'.repeat(128)} BMC 1 g ${FILL} EMC`, false],
    // A string of content gives no paint its colour.
    ['a string with a carriage return', `/T <</K (a\rb)>> DP 1 g ${FILL}`, true],
  ])('reads content with %s', (_name, content, complete) => {
    const objects = [form(100, `${one(33)} g ${FILL}`)];
    expect(reading(walk({ content, resources: '/XObject<</F 100 0 R>>' }, objects))).toStrictEqual([complete, complete ? 0 : 1]);
  });

  // Ghostscript 10.05.1 fails to read an object with a number of 256 characters or more, and paints black where the object is a colour space or a function.
  it('marks the walk incomplete where an object it reads writes a number of 33 characters, and gives no alternate colour through a function object that does, which it does not read', () => {
    expect([
      told(spot(`[/Separation/Spot/DeviceGray ${whiteTint(32)}]`, 'null')),
      told(spot(`[/Separation/Spot/DeviceGray ${whiteTint(33)}]`, 'null')),
      told(spot('[/Separation/Spot/DeviceGray 101 0 R]', whiteTint(32))),
      told(spot('[/Separation/Spot/DeviceGray 101 0 R]', whiteTint(33))),
    ]).toStrictEqual([
      [['fill Separation(Spot) 0 -> DeviceGray 1'], true, 0],
      [['fill Separation(Spot) 0 -> DeviceGray 1'], false, 1],
      [['fill Separation(Spot) 0 -> DeviceGray 1'], true, 0],
      [['fill unknown colour-unresolved [Separation(Spot) 0]'], true, 0],
    ]);
  });

  it('names the objects that write such a number, in order, and not the objects the walk does not read', () => {
    const { walk: result } = walk({ content: `/A gs /B gs 1 g ${FILL}`, resources: '/ExtGState<</B 102 0 R/A 101 0 R>>' }, [
      { number: 101, body: `<</LW ${one(33)}>>` },
      { number: 102, body: '<</LW 1/A#00B 1>>' },
      { number: 103, body: `<</LW ${one(33)}>>` },
    ]);
    const details = result.warnings.filter(warning => warning.code === 'renderers-differ').map(warning => warning.detail);
    expect(details.map(detail => /^objects ([\d, ]+) /u.exec(detail)?.[1])).toStrictEqual(['101, 102']);
  });

  // A page whose colour space is object 5: a member of an object stream, whose header writes the member's offset as given.
  const compressed = (space: string): Uint8Array => {
    const built = buildPdf([
      {
        xref: 'stream',
        objects: [
          { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
          { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
          { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 600 800]/Contents 4 0 R/Resources<</ColorSpace<</S 5 0 R>>>>>>' },
          { number: 4, body: streamBody('', `/S cs 0 sc ${FILL}`) },
        ],
        objectStreams: [{ number: 6, members: [{ number: 5, body: space }] }],
        trailer: '/Root 1 0 R',
      },
    ]);
    return built.bytes;
  };

  it('reads a member of an object stream as it reads an object of the file', () => {
    expect([completed(compressed(whiteSpot(32))), completed(compressed(whiteSpot(33)))]).toStrictEqual([
      [['fill Separation(Spot) 0 -> DeviceGray 1'], true],
      [['fill Separation(Spot) 0 -> DeviceGray 1'], false],
    ]);
  });

  // 7.3.4.2 reads a carriage return in a literal string as a line feed, alone or with one; MuPDF 1.25.1 and Poppler 25.03 keep both bytes of a pair, so that the entries of an Indexed lookup written as a string move.
  it.each([
    ['an Indexed lookup string with a carriage return and a line feed', '[/Indexed/DeviceGray 1(\r\n\\377)]', '<</LW 1>>', false],
    ['an Indexed lookup string with a line feed', '[/Indexed/DeviceGray 1(\n\\377)]', '<</LW 1>>', true],
    ['an Indexed lookup string beside another object whose string has a carriage return', '[/Indexed/DeviceGray 1<0AFF>]', '<</LW 1/T(a\rb)>>', false],
    ['an Indexed lookup stream beside an object whose string has a carriage return', '[/Indexed/DeviceGray 1 102 0 R]', '<</LW 1/T(a\rb)>>', true],
    ['no Indexed space, and an object whose string has a carriage return', '/DeviceGray', '<</LW 1/T(a\rb)>>', true],
  ])('reads %s', (_name, space, state, complete) => {
    const page: TestPage = { content: `/A gs /I cs 1 sc ${FILL}`, resources: '/ColorSpace<</I 100 0 R>>/ExtGState<</A 101 0 R>>' };
    const objects = [
      { number: 100, body: space },
      { number: 101, body: state },
      { number: 102, body: streamBody('', '\n\u00ff') },
    ];
    expect(reading(walk(page, objects))).toStrictEqual([complete, complete ? 0 : 1]);
  });

  // 8.9.7 does not say how the end of inline image data is found; Ghostscript 10.05.1, MuPDF 1.25.1 and Poppler 25.03 end `ID AEI` at that EI and paint what follows.
  it.each([
    ['white space before EI', `BI /IM true /W 8 /H 1 ID A EI 0 g ${FILL}`, ['image-mask', 'fill'], true],
    ['no white space before EI', `BI /IM true /W 8 /H 1 ID AEI 0 g ${FILL}`, ['image-mask', 'fill'], true],
    // All three read unfiltered data by the length its parameters give, so that an EI inside it does not end it.
    ['an EI inside its data that white space does not surround', `BI /IM true /W 24 /H 1 ID AEI EI 0 g ${FILL}`, ['image-mask', 'fill'], true],
    ['no EI at all', `BI /IM true /W 8 /H 1 ID A 0 g ${FILL}`, ['image-mask'], false],
    // Ghostscript writes a small image mask unfiltered, here one whose samples spell EI.
    ['data of the length its parameters give that spells EI', `BI /IM true /W 8 /H 8 ID EIEIEIEI\nEI 0 g ${FILL}`, ['image-mask', 'fill'], true],
    // Ghostscript 10.05.1 runs what follows a filter's end of data before EI, and MuPDF 1.25.1 and Poppler 25.03 skip it.
    ['operators between the end of its ASCII85Decode data and EI', `BI /IM true /W 32 /H 4 /F /A85 ID zzzz~> 0 g ${FILL} EI`, ['image-mask'], false],
    ['white space between the end of its ASCII85Decode data and EI', `BI /IM true /W 32 /H 4 /F /A85 ID zzzz~>\n EI 0 g ${FILL}`, ['image-mask', 'fill'], true],
    // Ghostscript and Poppler end the data of an image in a Pattern space at the first EI, and MuPDF reads it by its length.
    ['a Pattern space', `BI /W 1 /H 1 /BPC 8 /CS /Pattern ID A\nEI 0 g ${FILL}`, ['image', 'fill'], false],
  ])('reads an inline image with %s', (_name, content, operations, complete) => {
    const walked = walk({ content: `1 g ${content}` });
    expect([walked.paints.map(paint => paint.operation), ...reading(walked)]).toStrictEqual([operations, complete, complete ? 0 : 1]);
  });

  // The 8 samples hold an EI between white space, and are the data's length in one component.
  it.each([
    ['the name of a resource', '/R0', '/ColorSpace<</R0/DeviceGray>>'],
    ['an abbreviated Indexed array', '[/I /RGB 0 <000000>]', ''],
  ])('reads the data of an inline image whose space is %s by its length', (_name, space, resources) => {
    const walked = walk({ content: `1 g BI /W 8 /H 1 /BPC 8 /CS ${space} ID A EI q 0\nEI 0 g ${FILL}`, resources });
    expect([walked.paints.map(paint => paint.operation), ...reading(walked)]).toStrictEqual([['image', 'fill'], true, 0]);
  });

  it('reports the decoded-byte limit separately from ambiguous inline image ends', () => {
    const complete = { page: 0, complete: true, stopped: false, operations: 1, paints: 1, warnings: [] };
    const ambiguous = {
      ...complete,
      complete: false,
      warnings: [{ code: 'renderers-differ', detail: 'BI at offset 0 of content stream 0: renderers end the data of the inline image in other places' }],
    };
    const limited = {
      ...complete,
      complete: false,
      warnings: [{ code: 'inline-image-decode-limit', detail: 'BI at offset 0 of content stream 0: the inline image exceeds maxDecodedBytes (128 bytes)' }],
    };
    // RunLengthDecode repeats 0 for 128 bytes before EOD (ISO 32000-1:2008, 7.4.5).
    expect(inspectRunLengthMask(1024, '\u0081\u0000\u0080')).toStrictEqual(complete);
    // These 129 bytes start with EI, so the end is ambiguous when the image's samples fit within the decode limit.
    const withEi = '\u0001EI\u0082\u0000\u0080';
    expect(inspectRunLengthMask(1016, withEi)).toStrictEqual(ambiguous);
    expect(inspectRunLengthMask(1024, withEi)).toStrictEqual(ambiguous);
    expect(inspectRunLengthMask(1032, withEi)).toStrictEqual(limited);
    expect(inspectRunLengthMask(1024, '\u0081\u0000\u0000\u0000\u0080')).toStrictEqual(limited);
  });

  // Ghostscript 10.05.1 looks in the body of the file for an object the cross-reference data has no entry for, and draws a content stream written there.
  it('marks the walk incomplete for a page whose Contents names an object the cross-reference data has no entry for', () => {
    const text = new TextDecoder('latin1').decode(textPdfBytes({ pages: [{ content: `1 g ${FILL}` }] }));
    const answers = [text, text.replace('/Contents[4 0 R]', '/Contents[4 0 R 99 0 R]')].map(
      file => walkPaints(loadDocument(latin1Bytes(file)), 0, none).complete,
    );
    expect(answers).toStrictEqual([true, false]);
  });

  // An object stream that an unsupported filter encodes cannot be read: the walk reports it, as it did before it read objects again.
  it('reports an object that cannot be read as it reports any other, without throwing', () => {
    const built = buildPdf([
      {
        xref: 'stream',
        objects: [
          { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
          { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
          { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 600 800]/Contents 4 0 R/Resources<</ExtGState<</A 5 0 R>>>>>>' },
          { number: 4, body: streamBody('', `/A gs 1 g ${FILL}`) },
        ],
        objectStreams: [{ number: 6, members: [{ number: 5, body: '<</ca 1>>' }], dictionary: '/Filter/Foo' }],
        trailer: '/Root 1 0 R',
      },
    ]);
    const result = walkPaints(loadDocument(built.bytes), 0, none);
    expect([result.complete, result.warnings.some(warning => warning.code === 'content-unreadable')]).toStrictEqual([false, true]);
  });

  // Table 30: the Type of a page "shall be Page"; Ghostscript 10.05.1 finds no page in a leaf without it, and no renderer draws a page of a file whose trailer names no catalog. All three read a null Contents entry as an absent one.
  it('marks the walk incomplete for a page object without a Type of Page or with a Type that is no name, and a trailer without a Root, and complete for a null Contents entry', () => {
    const text = new TextDecoder('latin1').decode(textPdfBytes({ pages: [{ content: `1 g ${FILL}` }] }));
    const files = [
      text,
      text.replace('/Type/Page/Parent', '/Tipe/Page/Parent'),
      text.replace('/Type/Page/Parent', '/Type 1234/Parent'),
      text.replace('/Contents[4 0 R]', '/Contents null  '),
      text.replace('/Root 1 0 R', '/Rood 1 0 R'),
    ];
    expect(
      files.map(file => {
        const result = walkPaints(loadDocument(latin1Bytes(file)), 0, none);
        return [file.length, result.complete, result.warnings.length];
      }),
    ).toStrictEqual([
      [text.length, true, 0],
      [text.length, false, 1],
      [text.length, false, 1],
      [text.length, true, 0],
      [text.length, false, 1],
    ]);
  });

  const STATE = '/ExtGState<</Z<</ca 0>>>>';

  // MuPDF 1.25.1 inherits along Parent, and Ghostscript 10.05.1 and MuPDF take a null Resources entry for resources of the page's own.
  it.each([
    ['its own Resources', { resources: STATE }, '', '/Parent 2 0 R', true, 0],
    ['inherited Resources', {}, `/Resources<<${STATE}>>`, '/Parent 2 0 R', true, 0],
    ['a null Resources entry', { entries: '/Resources null' }, `/Resources<<${STATE}>>`, '/Parent 2 0 R', false, 1],
    // The object it names has no entry in the cross-reference data, which Ghostscript looks for in the body of the file.
    ['a Resources entry that names no object', { entries: '/Resources 99 0 R' }, `/Resources<<${STATE}>>`, '/Parent 2 0 R', false, 2],
    ['a null Resources entry in the node above it', { resources: STATE }, '/Resources null', '/Parent 2 0 R', false, 1],
    // Ghostscript 10.05.1 reports an error in drawing a page whose Annots entry is null, and draws it as the others do.
    ['a null Annots entry', { resources: STATE, entries: '/Annots null' }, '', '/Parent 2 0 R', true, 0],
    ['a null Rotate entry', { resources: STATE, entries: '/Rotate null' }, '', '/Parent 2 0 R', true, 0],
    ['a Parent that is not the node holding it', { resources: STATE }, '', '/Parent 1 0 R', false, 1],
  ])('reads a page with %s', (_name, page, root, parent, complete, differences) => {
    const bytes = textPdfBytes({ pages: [{ content: `/Z gs 1 0 0 rg ${FILL}`, ...page }], root });
    const file = latin1Bytes(new TextDecoder('latin1').decode(bytes).replace('/Type/Page/Parent 2 0 R', `/Type/Page${parent}`));
    const result = walkPaints(loadDocument(file), 0, none);
    expect([result.complete, result.warnings.filter(warning => warning.code === 'renderers-differ').length]).toStrictEqual([complete, differences]);
  });

  it('gives the same answer whatever read the document before', () => {
    const bytes = textPdfBytes({
      pages: [{ content: `/S cs 0 sc /A gs ${FILL}`, resources: '/ColorSpace<</S 100 0 R>>/ExtGState<</A 101 0 R>>' }],
      objects: [
        { number: 100, body: '[/Separation/Spot/DeviceGray<</FunctionType 2/Domain[0 1]/C0[1]/C1[0]/N 1>>]' },
        { number: 101, body: `<</LW ${one(33)}>>` },
      ],
    });
    const fresh = walkPaints(loadDocument(bytes), 0, none);
    const document = loadDocument(bytes);
    listColorants(document);
    const afterColorants = walkPaints(document, 0, none);
    const again = walkPaints(document, 0, none);
    expect([fresh, afterColorants, again].map(result => [result.complete, result.warnings])).toStrictEqual([
      [false, fresh.warnings],
      [false, fresh.warnings],
      [false, fresh.warnings],
    ]);
    expect(fresh.warnings.map(warning => warning.code)).toStrictEqual(['renderers-differ']);
  });

  // A save copies the values a change left alone from the source as they are written.
  it('judges an object that was set by what the source wrote for it', () => {
    expect([completeAroundSet(one(33)), completeAroundSet(one(32))]).toStrictEqual([
      [false, false],
      [true, true],
    ]);
  });

  it('reports the warnings of the load once, and repeats none where the walk reads an object again', () => {
    const document = loadDocument(
      textPdfBytes({
        pages: [{ content: `/A gs 1 g ${FILL}`, resources: '/ExtGState<</A 100 0 R>>' }],
        objects: [{ number: 100, body: '<</LW 1/Na#me 2>>' }],
      }),
    );
    const codes = (): Array<string> => document.warnings.map(warning => warning.code);
    walkPaints(document, 0, none);
    const afterFirst = codes();
    walkPaints(document, 0, none);
    expect([afterFirst.filter(code => code === 'malformed-name-escape').length, codes()]).toStrictEqual([1, afterFirst]);
  });
});

// A document whose first page repeats a key, so that every read of the page object from the source adds a warning to the load's.
const CHARGED = textPdfBytes({
  pages: [
    {
      content: `/A gs /S cs 0.5 sc ${FILL} BT /F1 10 Tf (AB) Tj ET`,
      resources: '/ExtGState<</A 100 0 R>>/ColorSpace<</S 101 0 R>>/Font<</F1 102 0 R>>',
      entries: '/Rotate 0/Rotate 0',
    },
    { content: `1 g ${FILL}` },
  ],
  root: '/Resources<</ExtGState<</A 100 0 R>>>>',
  objects: [
    { number: 100, body: '<</ca 1>>' },
    { number: 101, body: '[/Separation/Spot/DeviceGray 103 0 R]' },
    { number: 102, body: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>' },
    { number: 103, body: streamBody('/FunctionType 4/Domain[0 1]/Range[0 1]', '{ 1 exch sub }') },
  ],
});

// The bytes an inspection of that document is charged, and the warnings it adds to the load's, with the cache of parsed objects given.
const charged = (parsedObjectCacheBytes: number, inspect: (document: LoadedDocument) => void): ReadonlyArray<number> => {
  const document = loadDocument(CHARGED, { parsedObjectCacheBytes });
  const before = document.warnings.length;
  const used = withOperation([document], { maxProcessedBytes: Number.MAX_SAFE_INTEGER, maxImageBytes: Number.MAX_SAFE_INTEGER }, () => {
    inspect(document);
    return currentMeter().used;
  });
  return [used, document.warnings.length - before];
};

const walked = (document: LoadedDocument): void => {
  walkPaints(document, 0, none, { annotations: 'printable' });
};

describe('the work of the inspections that do not walk paints', () => {
  // The charges and warnings of these inspections before the walk read objects again, with the entries of each ColorSpace dictionary, the names and the definitions listColorants now charges: nothing of the walk's checks runs for them, whatever the cache holds.
  it.each([
    [0, [39_868, 3], [24_361, 4], [39_705, 4]],
    [4096, [26_468, 1], [9516, 1], [25_002, 1]],
  ])('charges and warns as before with a cache of %d bytes', (cache, colorants, text, fonts) => {
    expect([
      charged(cache, document => {
        listColorants(document);
      }),
      charged(cache, document => {
        extractText(document, 0);
      }),
      charged(cache, document => {
        listFonts(document);
      }),
    ]).toStrictEqual([colorants, text, fonts]);
  });

  it('adds to a walk the reading of each object again, once for a document, and no warning', () => {
    expect([
      charged(0, walked),
      charged(0, document => {
        walked(document);
        walked(document);
      }),
    ]).toStrictEqual([
      // A second walk is charged what it was before the walk read objects again: 15,828.
      [27_200, 3],
      [27_200 + 15_828, 5],
    ]);
  });
});

describe('the objects given to the callback', () => {
  it('shares frozen snapshots between paints and gives each paint an object of its own', () => {
    const { paints } = walk({ content: `/OC /Off BDC /P <</MCID 3>> BDC 1 g ${FILL} ${FILL} EMC EMC`, resources: PROPERTIES }, [], {
      optionalContent: 'ignore',
    });
    const [first, second] = paints;
    expect([first?.markedContent, first?.markedContent === second?.markedContent, first === second, Object.isFrozen(first?.markedContent[1])]).toStrictEqual([
      [
        { tag: 'OC', mcid: undefined, optionalContent: undefined, optionalContentGroups: [] },
        { tag: 'P', mcid: 3, optionalContent: undefined, optionalContentGroups: [] },
      ],
      true,
      false,
      true,
    ]);
    expect(() => {
      Object.assign(first?.transform ?? [], [9]);
    }).toThrow(TypeError);
    expect(() => {
      Object.assign(first?.mark === 'colour' ? first.colour.components : [], [0]);
    }).toThrow(TypeError);
  });

  it('gives the next walk of the document the same paints after a callback changed what it was given', () => {
    const document = loadDocument(textPdfBytes({ pages: [{ content: `1 0 0 rg ${FILL}` }] }));
    const first: Array<PagePaint> = [];
    walkPaints(document, 0, paint => {
      first.push(paint);
      Object.assign(paint, { mark: 'none' });
      return undefined;
    });
    const second: Array<string> = [];
    walkPaints(document, 0, paint => {
      second.push(describePaint(paint));
      return undefined;
    });
    expect([first.length, second]).toStrictEqual([1, ['fill DeviceRGB 1 0 0']]);
  });
});

// The paints a walk gives, the number of distinct colour objects among them, which is the number of times the walk resolved a colour, its warning codes, its processed bytes and the warnings the document gathered.
const resolved = (bytes: Uint8Array, options: LoadOptions = {}, visit: (paint: PagePaint, document: LoadedDocument) => void = () => undefined) => {
  const document = loadDocument(bytes, options);
  const paints: Array<PagePaint> = [];
  const budget = createBudget([document]);
  const result = budget.run(() =>
    walkPaints(document, 0, paint => {
      paints.push(paint);
      visit(paint, document);
      return undefined;
    }),
  );
  const colours = new Set(paints.flatMap(paint => (paint.mark === 'none' || paint.colour === undefined ? [] : [paint.colour])));
  return {
    paints: paints.map(paint => describePaint(paint)),
    resolutions: colours.size,
    warnings: result.warnings.map(warning => warning.code),
    spent: budget.processedBytes.spent,
    documentWarnings: document.warnings.length,
  };
};

// Each of `distinct` grays in turn, then the last of them again.
const grays = (distinct: number): Uint8Array => {
  const values = Array.from({ length: distinct }, (_, index) => String((index + 1) / 10_000));
  const content = [...values, values.at(-1)].map(value => `${value ?? ''} g 0 0 1 1 re f`).join(' ');
  return textPdfBytes({ pages: [{ content }] });
};

describe('colours selected again', () => {
  it('resolves an Indexed colour set 10,000 times once', () => {
    const content = `/I cs ${'0 sc 0 0 1 1 re f '.repeat(10_000)}`;
    const walked = resolved(textPdfBytes({ pages: [{ content, resources: '/ColorSpace<</I[/Indexed/DeviceRGB 1<FF000000FF00>]>>' }] }));
    expect({ ...walked, paints: new Set(walked.paints) }).toStrictEqual({
      paints: new Set(['fill DeviceRGB 1 0 0']),
      resolutions: 1,
      warnings: [],
      spent: 180_672,
      documentWarnings: 0,
    });
  });

  it('resolves a colour again in another space, resources or colour, and keeps the charges and warnings of each resolution', () => {
    const resources =
      '/ColorSpace<</I[/Indexed/DeviceRGB 1<FF000000FF00>]/J[/Indexed/DeviceRGB 1<FF000000FF00>]/L[/Lab<</WhitePoint[0.9505 1 1.089]/Range[-50 50 -50 50]>>]/S[/Separation/Spot/DeviceCMYK<</FunctionType 2/Domain[0 1]/C0[0 0 0 0]/C1[1 0.5 0 0]/N 1>>]/U 101 0 R>>/XObject<</F 100 0 R>>';
    const content = [
      '1 0 0 rg 0 0 1 1 re f 0 1 0 rg 0 0 1 1 re f 1 0 0 rg 0 0 1 1 re f',
      '/I cs 1 sc 0 0 1 1 re f 0 sc 0 0 1 1 re f 1 sc 0 0 1 1 re f /J cs 1 sc 0 0 1 1 re f',
      '/L cs 50 0 10 sc 0 0 1 1 re f 50 0 0 sc 0 0 1 1 re f 50 0 10 sc 0 0 1 1 re f',
      '/S cs 0.5 scn 0 0 1 1 re f 0.5 scn 0 0 1 1 re f',
      '/U cs 0 sc 0 0 1 1 re f 0 sc 0 0 1 1 re f',
      '/F Do 1 0 0 rg 0 0 1 1 re f',
    ].join(' ');
    const objects: ReadonlyArray<TestObject> = [
      form(100, '1 0 0 rg 0 0 1 1 re f', '/Resources<</ColorSpace<</DefaultRGB[/CalRGB<</WhitePoint[0.9505 1 1.089]>>]>>>>'),
      { number: 101, body: '[/Indexed/DeviceRGB 1 102 0 R]' },
      { number: 102, body: '<</Length 6' },
    ];
    expect(resolved(textPdfBytes({ pages: [{ content, resources }], objects }))).toStrictEqual({
      paints: [
        'fill DeviceRGB 1 0 0',
        'fill DeviceRGB 0 1 0',
        'fill DeviceRGB 1 0 0',
        'fill DeviceRGB 0 1 0',
        'fill DeviceRGB 1 0 0',
        'fill DeviceRGB 0 1 0',
        'fill DeviceRGB 0 1 0',
        'fill Lab 50 0 10',
        'fill Lab 50 0 0',
        'fill Lab 50 0 10',
        'fill Separation(Spot) 0.5 -> DeviceCMYK 0.5 0.25 0 0',
        'fill Separation(Spot) 0.5 -> DeviceCMYK 0.5 0.25 0 0',
        'fill unknown colour-unresolved',
        'fill unknown colour-unresolved',
        'fill unknown default-colour-space [CalRGB 1 0 0]',
        'fill DeviceRGB 1 0 0',
      ],
      // Two RGB colours, two Indexed colours in I and one in J, two Lab colours, each Separation selection, whose tint lookup is charged, and the form's colour under its own Default space. The unreadable lookup gives no colour.
      resolutions: 10,
      warnings: ['content-unreadable', 'renderers-differ', 'renderers-differ', 'renderers-differ'],
      spent: 7298,
      documentWarnings: 1,
    });
  });

  // An ICCBased space whose profile stream, object 102, repeats a key, which each parse of it reports; the form's padding pushes it out of a cache of 600 bytes.
  it.each([
    [8 * 1024 * 1024, 5751, 1],
    [600, 22_622, 2],
  ])(
    'resolves a colour again that reads an indirect object, which a cache of %d bytes can drop between two selections',
    (parsedObjectCacheBytes, spent, documentWarnings) => {
      const page = {
        content: `/S cs 0.5 0.5 0.5 sc ${FILL} 0.5 0.5 0.5 sc ${FILL} /F Do 0.5 0.5 0.5 sc ${FILL}`,
        resources: '/ColorSpace<</S 100 0 R>>/XObject<</F 101 0 R>>',
      };
      const objects: ReadonlyArray<TestObject> = [
        { number: 100, body: '[/ICCBased 102 0 R]' },
        form(101, `0 g ${FILL}`, `/Pad(${'x'.repeat(600)})`),
        { number: 102, body: streamBody('/N 3/N 3', 'x') },
      ];
      expect(resolved(textPdfBytes({ pages: [page], objects }), { parsedObjectCacheBytes })).toStrictEqual({
        paints: ['fill ICCBased 0.5 0.5 0.5', 'fill ICCBased 0.5 0.5 0.5', 'fill DeviceGray 0', 'fill ICCBased 0.5 0.5 0.5'],
        resolutions: 4,
        warnings: ['renderers-differ'],
        spent,
        documentWarnings,
      });
    },
  );

  it('resolves a selection in a Pattern space again once a pattern no longer goes with it', () => {
    const page = {
      content: `/Pattern cs /P3 scn ${FILL} /Pattern cs ${FILL}`,
      resources:
        '/Pattern<</P3<</PatternType 2/Shading<</ShadingType 2/ColorSpace/DeviceGray/Coords[0 0 10 0]/Function<</FunctionType 2/Domain[0 1]/C0[0]/C1[1]/N 1>>>>>>>>',
    };
    expect(resolved(textPdfBytes({ pages: [page] })).paints).toStrictEqual(['fill unknown shading', 'fill none empty-pattern']);
  });

  // Object 111 is an Indexed lookup set with an array of one entry, a grey of 0.25, which the callback changes to a grey of 0.75 after the second paint without an edit.
  it.each([
    ['a form drawn four times', '/F Do /F Do /F Do /F Do', '/XObject<</F 110 0 R>>'],
    ['a page', `/I cs 0 sc ${FILL} 0 sc ${FILL} 0 sc ${FILL} 0 sc ${FILL}`, '/ColorSpace<</I[/Indexed/DeviceGray 0 111 0 R]>>'],
  ])('reads an Indexed lookup stream again at each selection in %s', (_name, content, resources) => {
    const greys = (forms: Forms): ReadonlyArray<ReadonlyArray<number> | undefined> => {
      const objects = [formWith(110, '/ColorSpace<</I[/Indexed/DeviceGray 0 111 0 R]>>', `/I cs 0 sc ${FILL}`), form(111, '')];
      const document = loadDocument(textPdfBytes({ pages: [{ content, resources }], objects }));
      const placed = document.get(pdfReference(111, 0));
      if (placed.kind !== 'stream') {
        throw new Error('object 111 is not a stream');
      }
      const data = latin1Bytes('\u0040');
      document.set(pdfReference(111, 0), { kind: 'stream', dictionary: placed.dictionary, data });
      const seen: Array<ReadonlyArray<number> | undefined> = [];
      walkPaints(
        document,
        0,
        paint => {
          seen.push(paint.mark === 'colour' ? paint.colour.components.map(component => Math.round(component * 4) / 4) : undefined);
          if (seen.length === 2) {
            data.set(latin1Bytes('\u00BF'));
          }
          return undefined;
        },
        { forms },
      );
      return seen;
    };
    expect([greys('every-draw'), greys('once-per-state')]).toStrictEqual([
      [[0.25], [0.25], [0.75], [0.75]],
      [[0.25], [0.25], [0.75], [0.75]],
    ]);
  });

  it('resolves the same components again in another family', () => {
    const page = { content: `/DeviceGray cs 0.5 0.5 0.5 sc ${FILL} 0.5 0.5 0.5 rg ${FILL}` };
    expect(resolved(textPdfBytes({ pages: [page] })).paints).toStrictEqual(['fill unknown colour-unresolved', 'fill DeviceRGB 0.5 0.5 0.5']);
  });

  // CWE-770: a page of a few bytes can select a colour again, and any number of components can refer to one name. Each cs charges the 8 bytes of every initial tint.
  it.each([
    ['32 components', 32, 8 * 32],
    ['33 components, charging each of them', 33, (8 + 128) * 33],
  ])('selects a colour again in a DeviceN space of %s without reading the names again', (_, count, charge) => {
    // What a page that selects and paints in the space `selections` times charges, each component named by object 101, a name of `length` bytes. The padding gives every content one length.
    const spent = (selections: number, length: number): number => {
      const objects = [
        { number: 100, body: `[/DeviceN[${'101 0 R '.repeat(count)}]/DeviceGray 102 0 R]` },
        { number: 101, body: `/${'n'.repeat(length)}` },
        { number: 102, body: '<</FunctionType 4>>' },
      ];
      const content = '/N cs 0 0 1 1 re f '.repeat(selections).padEnd(100);
      return resolved(textPdfBytes({ pages: [{ content, resources: '/ColorSpace<</N 100 0 R>>' }], objects })).spent;
    };
    expect([spent(2, 100) - spent(1, 100), spent(3, 100) - spent(2, 100)]).toStrictEqual([charge, charge]);
    // 200 more bytes in the name, charged as object 101 is parsed, for each component that names it, and as its spelling is read when the walk ends.
    expect(spent(1, 300) - spent(1, 100)).toBe(200 * (count + 2));
  });

  it.each([
    ['a Separation space', '/Separation 120 0 R', '1', 'Separation(Gold) 1', 'Separation(Silver) 1'],
    ['a DeviceN space', '/DeviceN[/Foil 120 0 R]', '1 0', 'DeviceN(Foil,Gold) 1 0', 'DeviceN(Foil,Silver) 1 0'],
  ])('reads the names of %s again after a callback edits one, while the space object stays the same', (_, named, tints, before, after) => {
    const page = {
      content: `/S cs ${tints} scn ${FILL} ${tints} scn ${FILL} /S cs ${tints} scn ${FILL}`,
      resources: `/ColorSpace<</S[${named}/DeviceGray 102 0 R]>>`,
    };
    // The tint transform cannot be read, so a paint gives its colour in the space alone.
    const objects: ReadonlyArray<TestObject> = [
      { number: 102, body: '<</FunctionType 4>>' },
      { number: 120, body: '/Gold' },
    ];
    const { paints } = resolved(textPdfBytes({ pages: [page], objects }), {}, (_paint, document) => {
      document.set(pdfReference(120, 0), pdfName('Silver'));
    });
    expect(paints).toStrictEqual([before, after, after].map(colour => `fill unknown colour-unresolved [${colour}]`));
  });

  it('resolves a colour again after a callback repairs its tint transform', () => {
    const page = {
      content: `/S cs 0.5 scn ${FILL} 0.5 scn ${FILL} 0.5 scn ${FILL} /S cs 0.5 scn ${FILL} 0.5 scn ${FILL}`,
      resources: '/ColorSpace<</S[/Separation/X/DeviceGray 101 0 R]>>',
    };
    const objects: ReadonlyArray<TestObject> = [
      { number: 101, body: '<</FunctionType 7/Domain[0 1]>>' },
      { number: 102, body: '<</FunctionType 2/Domain[0 1]/C0[0]/C1[1]/N 1>>' },
    ];
    const walked = resolved(textPdfBytes({ pages: [page], objects }), {}, (paint, document) => {
      if (paint.sequence === 1) {
        document.set(pdfReference(101, 0), document.get(pdfReference(102, 0)));
      }
    });
    expect(walked).toStrictEqual({
      paints: [
        'fill unknown colour-unresolved [Separation(X) 0.5]',
        'fill unknown colour-unresolved [Separation(X) 0.5]',
        'fill Separation(X) 0.5 -> DeviceGray 0.5',
        'fill Separation(X) 0.5 -> DeviceGray 0.5',
        'fill Separation(X) 0.5 -> DeviceGray 0.5',
      ],
      resolutions: 5,
      warnings: [],
      spent: 5007,
      documentWarnings: 0,
    });
  });

  it.each([
    [4096, 4096],
    [4097, 4098],
  ])('keeps %d distinct colours resolved for the walk and resolves those past them again', (distinct, resolutions) => {
    expect(resolved(grays(distinct)).resolutions).toBe(resolutions);
  });
});

describe('stopping a walk', () => {
  const page: TestPage = { content: `/F Do 1 g ${FILL}`, resources: '/XObject<</F 100 0 R>>', entries: '/Annots[101 0 R]' };
  const objects = [form(100, `0 g ${FILL} 1 0 0 rg ${FILL}`), { number: 101, body: '<</Type/Annot/Subtype/Square/Rect[0 0 10 10]/F 4>>' }];

  it('stops at the paint whose callback returns stop, counting the operation that made it, and walks again from the start', () => {
    const document = loadDocument(textPdfBytes({ pages: [page], objects }));
    const seen: Array<string> = [];
    const stopped = walkPaints(
      document,
      0,
      paint => {
        seen.push(describePaint(paint));
        return 'stop';
      },
      { annotations: 'printable' },
    );
    // Do, then the form's g, re and f: the fourth operation. A whole walk executes the page's 4 and the form's 6.
    expect([seen, stopped]).toStrictEqual([['fill DeviceGray 0'], { page: 0, complete: true, stopped: true, operations: 4, paints: 1, warnings: [] }]);
    const whole: Array<string> = [];
    const again = walkPaints(
      document,
      0,
      paint => {
        whole.push(describePaint(paint));
        return undefined;
      },
      { annotations: 'printable' },
    );
    expect([whole, again.stopped, again.paints, again.operations]).toStrictEqual([
      ['fill DeviceGray 0', 'fill DeviceRGB 1 0 0', 'fill DeviceGray 1', 'annotation unknown no-appearance'],
      false,
      4,
      10,
    ]);
  });

  it('stops at the second paint of a fill and stroke without the stroke', () => {
    const document = loadDocument(textPdfBytes({ pages: [{ content: `${FILL.replace(' f', ' B')} ${FILL}` }] }));
    const seen: Array<string> = [];
    const result = walkPaints(document, 0, paint => {
      seen.push(paint.operation);
      return 'stop';
    });
    expect([seen, result.paints, result.operations]).toStrictEqual([['fill'], 1, 2]);
  });
});

// A Separation named `separation` whose tint transform is object 100, and DeviceGray named `gray`.
const spotSpaces = (separation: string, gray: string): string => `/ColorSpace<</${separation}[/Separation/Spot/DeviceGray 100 0 R]/${gray}/DeviceGray>>`;

const twoFills = (): ReturnType<typeof loadDocument> => loadDocument(textPdfBytes({ pages: [{ content: `${FILL} ${FILL}` }] }));
const none = (): undefined => undefined;

// The grey of each paint a walk of page 0 gives, with `after` called after each paint with the number of paints so far.
const greysOf = (document: LoadedDocument, after: (paints: number) => void = () => undefined): ReadonlyArray<ReadonlyArray<number> | undefined> => {
  const greys: Array<ReadonlyArray<number> | undefined> = [];
  walkPaints(document, 0, paint => {
    greys.push(paint.mark === 'colour' ? paint.colour.components : undefined);
    after(greys.length);
    return undefined;
  });
  return greys;
};

// A copy of the bytes of a page drawing form 110, which fills in grey 0.25, with `change` writing the form's data for grey 0.75 over it in place.
const changing = (content: string, data: string, resources = '') => {
  const before = latin1Bytes(hex(`0.25 g ${data}`));
  const bytes = textPdfBytes({
    pages: [{ content, resources: '/XObject<</Fm1 110 0 R>>' }],
    objects: [
      { number: 110, body: streamBody(`/Type/XObject/Subtype/Form/BBox[0 0 50 50]${resources}/Filter/ASCIIHexDecode`, latin1Text(before)) },
      { number: 111, body: '<</Unread true>>' },
    ],
  });
  const at = latin1Text(bytes).indexOf(latin1Text(before));
  const change = (): void => {
    bytes.set(latin1Bytes(hex(`0.75 g ${data}`)), at);
  };
  const restore = (): void => {
    bytes.set(before, at);
  };
  return { bytes, change, restore };
};

// A page drawing form 110, which fills in grey 0, `draws` times, padded to one length whatever the count.
const drawnBytes = (draws: number): Uint8Array =>
  textPdfBytes({
    pages: [{ content: '/Fm1 Do '.repeat(draws).padEnd(8000, ' '), resources: '/XObject<</Fm1 110 0 R>>' }],
    objects: [{ number: 110, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 50 50]/Filter/ASCIIHexDecode', hex(`0 g ${FILL}`)) }],
  });

// The message of the InvalidArgumentError `call` throws; anything else it throws is thrown on.
const refusalMessage = (call: () => void): string => {
  try {
    call();
  } catch (error: unknown) {
    if (error instanceof InvalidArgumentError) {
      return error.message;
    }
    throw error;
  }
  return 'accepted';
};

describe('options and limits', () => {
  it('refuses a page that is not a page, a callback that is not a function and options outside their types', () => {
    const loaded = twoFills();
    const bad =
      (options: unknown): (() => void) =>
      () => {
        walkPaints(loaded, 0, none, Object.fromEntries(Object.entries(options ?? {})));
      };
    expect(() => walkPaints(loaded, 1, none)).toThrow(InvalidArgumentError);
    // @ts-expect-error -- a caller without type checking can pass an object with no prototype, which String cannot convert.
    expect(() => walkPaints(loaded, { __proto__: null }, none)).toThrow(InvalidArgumentError);
    // @ts-expect-error -- a caller without type checking can pass a callback that is not a function.
    expect(() => walkPaints(loaded, 0, null)).toThrow(InvalidArgumentError);
    expect(bad({ optionalContent: 'hidden' })).toThrow(InvalidArgumentError);
    expect(bad({ optionalContent: 'Print' })).toThrow(InvalidArgumentError);
    expect(bad({ annotations: 'some' })).toThrow(InvalidArgumentError);
    expect(bad({ maxGlyphs: -1 })).toThrow(InvalidArgumentError);
    expect(bad({ maxOperations: 1.5 })).toThrow(InvalidArgumentError);
  });

  it('splits text by a predefined CMap the cmapProvider supplies, counting its glyphs against maxGlyphs', () => {
    const cmap = latin1Bytes(
      '/CIDInit /ProcSet findresource begin 12 dict begin begincmap /CMapName /90ms-RKSJ-H def /CIDSystemInfo 3 dict dup begin /Registry (Adobe) def /Ordering (Japan1) def /Supplement 2 def end def 2 begincodespacerange <00> <80> <8140> <9FFC> endcodespacerange 1 begincidchar <8E52> 2115 endcidchar endcmap CMapName currentdict /CMap defineresource pop end end',
    );
    const objects: ReadonlyArray<TestObject> = [
      { number: 100, body: '<</Type/Font/Subtype/Type0/BaseFont/Test/Encoding/90ms-RKSJ-H/DescendantFonts[101 0 R]>>' },
      { number: 101, body: '<</Type/Font/Subtype/CIDFontType2/BaseFont/Test/CIDSystemInfo<</Registry(Adobe)/Ordering(Japan1)/Supplement 0>>/DW 1000>>' },
    ];
    const loaded = loadDocument(textPdfBytes({ pages: [{ content: 'BT /T 10 Tf <8E52> Tj ET', resources: '/Font<</T 100 0 R>>' }], objects }));
    const cmapProvider = { cmap: (name: string): Uint8Array | undefined => (name === '90ms-RKSJ-H' ? cmap : undefined) };
    // Without the CMap the string cannot be split, and shows no glyph to count.
    expect(walkPaints(loaded, 0, none, { maxGlyphs: 0 }).paints).toBe(1);
    expect(walkPaints(loaded, 0, none, { maxGlyphs: 1, cmapProvider }).paints).toBe(1);
    expect(() => walkPaints(loaded, 0, none, { maxGlyphs: 0, cmapProvider })).toThrow(ResourceLimitError);
    expect(() => walkPaints(loaded, 0, none, { maxGlyphs: 0, cmapProvider })).toThrow(expect.objectContaining({ reason: 'max-glyphs' }));
  });

  it('allows maxOperations operations and refuses one more', () => {
    // re f re f: four operations.
    expect(walkPaints(twoFills(), 0, none, { maxOperations: 4 }).operations).toBe(4);
    expect(() => walkPaints(twoFills(), 0, none, { maxOperations: 3 })).toThrow(ResourceLimitError);
    expect(() => walkPaints(twoFills(), 0, none, { maxOperations: 3 })).toThrow(expect.objectContaining({ reason: 'max-operations' }));
  });

  it('evaluates the tint transform of a colour once for every glyph of a d1 font that paints in it', () => {
    // 1,000 glyphs, each a stream of its own, paint in the text's spot colour; evaluating its 40,000-byte program, three bytes charged for each, for each glyph would pass maxProcessedBytes.
    const program = `{ ${'dup pop '.repeat(4999)}}`;
    const document = loadDocument(
      textPdfBytes({
        pages: [{ content: `/S cs 0.5 sc BT /T3 10 Tf (${'a'.repeat(1000)}) Tj ET`, resources: `${spotSpaces('S', 'G')}/Font<</T3 101 0 R>>` }],
        objects: [
          { number: 100, body: streamBody('/FunctionType 4/Domain[0 1]/Range[0 1]', program) },
          { ...TYPE3('/a 102 0 R'), number: 101 },
          { number: 102, body: streamBody('', `1000 0 0 0 750 750 d1 ${FILL}`) },
        ],
      }),
      { maxProcessedBytes: program.length * 10 },
    );
    expect(walkPaints(document, 0, none).paints).toBe(1000);
  });

  it('allows maxContentBytes bytes of content and refuses one fewer', () => {
    const length = `${FILL} ${FILL}`.length;
    expect(walkPaints(twoFills(), 0, none, { maxContentBytes: length }).paints).toBe(2);
    expect(() => walkPaints(twoFills(), 0, none, { maxContentBytes: length - 1 })).toThrow(ResourceLimitError);
    expect(() => walkPaints(twoFills(), 0, none, { maxContentBytes: length - 1 })).toThrow(expect.objectContaining({ reason: 'max-content-bytes' }));
  });

  it("charges each evaluation of a tint transform to the document's maxProcessedBytes", () => {
    // Ten fills in S, each in a tint of its own, evaluate a program of about 40,000 bytes ten times where S is the Separation, and never where S is DeviceGray; the two files are the same length.
    const program = `{ ${'dup pop '.repeat(4999)}}`;
    const loaded = (resources: string): ReturnType<typeof loadDocument> =>
      loadDocument(
        textPdfBytes({
          pages: [{ content: `/S cs ${Array.from({ length: 10 }, (_, index) => `0.${String(index)} sc ${FILL}`).join(' ')}`, resources }],
          objects: [{ number: 100, body: streamBody('/FunctionType 4/Domain[0 1]/Range[0 1]', program) }],
        }),
        { maxProcessedBytes: program.length * 5 },
      );
    expect(walkPaints(loaded(spotSpaces('T', 'S')), 0, none).paints).toBe(10);
    expect(() => walkPaints(loaded(spotSpaces('S', 'T')), 0, none)).toThrow(ResourceLimitError);
    expect(() => walkPaints(loaded(spotSpaces('S', 'T')), 0, none)).toThrow(expect.objectContaining({ reason: 'max-processed-bytes' }));
  });

  it('evaluates a tint transform once for each tint however often a colour operator sets it', () => {
    // Ten tints, each set by sc 100 times before a fill: ten evaluations of a program of about 40,000 bytes fit a budget of 40 programs, and 1,000 would not.
    const program = `{ ${'dup pop '.repeat(4999)}}`;
    const document = loadDocument(
      textPdfBytes({
        pages: [
          { content: `/S cs ${Array.from({ length: 1000 }, (_, index) => `0.${String(index % 10)} sc ${FILL}`).join(' ')}`, resources: spotSpaces('S', 'T') },
        ],
        objects: [{ number: 100, body: streamBody('/FunctionType 4/Domain[0 1]/Range[0 1]', program) }],
      }),
      { maxProcessedBytes: program.length * 40 },
    );
    expect(walkPaints(document, 0, none).paints).toBe(1000);
  });

  it.each([
    ['its tint transform', '100 0 R'],
    ['a direct tint transform that refers to it', '<</FunctionType 3/Domain[0 1]/Functions[100 0 R]/Bounds[]/Encode[0 1]>>'],
  ])('evaluates an indirect space once for 1,000 selections of it that each parse it again, with %s', (_name, transform) => {
    // With no cache of parsed objects, each cs reads the space again as a new object; one evaluation of a program of about 40,000 bytes fits a budget of ten programs, and 1,000 would not.
    const program = `{ ${'dup pop '.repeat(4999)}}`;
    const document = loadDocument(
      textPdfBytes({
        pages: [{ content: Array.from({ length: 1000 }, () => `/S cs 0.5 sc ${FILL}`).join(' '), resources: '/ColorSpace<</S 101 0 R>>' }],
        objects: [
          { number: 100, body: streamBody('/FunctionType 4/Domain[0 1]/Range[0 1]', program) },
          { number: 101, body: `[/Separation/Spot/DeviceGray ${transform}]` },
        ],
      }),
      { parsedObjectCacheBytes: 0, maxProcessedBytes: program.length * 10 },
    );
    expect(walkPaints(document, 0, none).paints).toBe(1000);
  });

  it('evaluates the indirect space of an uncoloured tiling pattern once for 100 fills that each parse it again, with a direct tint transform that refers to the program', () => {
    // With no cache of parsed objects, each fill reads the Pattern space's underlying space 101 again as a new object. The walk charges about 160,000 bytes for the first fill, which evaluates the program of 27,514 bytes for about 100,000, and about 5,500 for each further fill, so it fits a budget of 40 programs; evaluating the program at each fill would not. The cell paints in the colour the tint gives, 1 minus 0.25.
    const program = `{ ${'1 exch sub '.repeat(2500)}1 exch sub }`;
    const document = loadDocument(
      textPdfBytes({
        pages: [
          {
            content: `/P cs ${Array.from({ length: 100 }, () => `0.25 /T scn ${FILL}`).join(' ')}`,
            resources: '/ColorSpace<</P[/Pattern 101 0 R]>>/Pattern<</T 102 0 R>>',
          },
        ],
        objects: [
          { number: 100, body: streamBody('/FunctionType 4/Domain[0 1]/Range[0 1]', program) },
          { number: 101, body: '[/Separation/Spot/DeviceGray<</FunctionType 3/Domain[0 1]/Functions[100 0 R]/Bounds[]/Encode[0 1]>>]' },
          { number: 102, body: streamBody('/PatternType 1/PaintType 2/TilingType 1/BBox[0 0 5 5]/XStep 5/YStep 5/Resources<<>>', '0 0 5 5 re f') },
        ],
      }),
      { parsedObjectCacheBytes: 0, maxProcessedBytes: program.length * 40 },
    );
    const alternates = new Set<string>();
    const walked = walkPaints(document, 0, paint => {
      if (paint.mark === 'colour' && paint.colour.alternate !== undefined) {
        alternates.add(paint.colour.alternate.components.join(' '));
      }
      return undefined;
    });
    expect([walked.paints, [...alternates]]).toStrictEqual([100, ['0.75']]);
  });

  // Space 101 gives the tint through function 100 or a direct function, and is edited after the first paint to give 1 minus the tint; a paint under a selection made before the edit uses the space as it read it then, and a selection after the edit reads the edited space.
  it.each([
    [0, 'an indirect', '100 0 R', '102 0 R', `/S cs 0.25 sc ${FILL} 0.5 sc ${FILL} /S cs 0.25 sc ${FILL}`, [[0.25], [0.5], [0.75]]],
    [undefined, 'an indirect', '100 0 R', '102 0 R', `/S cs 0.25 sc ${FILL} 0.5 sc ${FILL} /S cs 0.25 sc ${FILL}`, [[0.25], [0.5], [0.75]]],
    [
      0,
      'a direct',
      '<</FunctionType 2/Domain[0 1]/C0[0]/C1[1]/N 1>>',
      '<</FunctionType 2/Domain[0 1]/C0[1]/C1[0]/N 1>>',
      `/S cs 0.25 sc ${FILL} 0.5 sc ${FILL} /S cs 0.25 sc ${FILL}`,
      [[0.25], [0.5], [0.75]],
    ],
    [
      undefined,
      'a direct',
      '<</FunctionType 2/Domain[0 1]/C0[0]/C1[1]/N 1>>',
      '<</FunctionType 2/Domain[0 1]/C0[1]/C1[0]/N 1>>',
      `/S cs 0.25 sc ${FILL} 0.5 sc ${FILL} /S cs 0.25 sc ${FILL}`,
      [[0.25], [0.5], [0.75]],
    ],
    [0, 'an indirect', '100 0 R', '102 0 R', `/S cs /S CS 0.25 sc ${FILL} /S cs 0.25 sc ${FILL} 0.25 SC 0 0 10 10 re S`, [[0.25], [0.75], [0.25]]],
    [undefined, 'an indirect', '100 0 R', '102 0 R', `/S cs /S CS 0.25 sc ${FILL} /S cs 0.25 sc ${FILL} 0.25 SC 0 0 10 10 re S`, [[0.25], [0.75], [0.25]]],
    [
      0,
      'a direct',
      '<</FunctionType 2/Domain[0 1]/C0[0]/C1[1]/N 1>>',
      '<</FunctionType 2/Domain[0 1]/C0[1]/C1[0]/N 1>>',
      `/S cs /S CS 0.25 sc ${FILL} /S cs 0.25 sc ${FILL} 0.25 SC 0 0 10 10 re S`,
      [[0.25], [0.75], [0.25]],
    ],
    [
      undefined,
      'a direct',
      '<</FunctionType 2/Domain[0 1]/C0[0]/C1[1]/N 1>>',
      '<</FunctionType 2/Domain[0 1]/C0[1]/C1[0]/N 1>>',
      `/S cs /S CS 0.25 sc ${FILL} /S cs 0.25 sc ${FILL} 0.25 SC 0 0 10 10 re S`,
      [[0.25], [0.75], [0.25]],
    ],
  ])(
    'with a cache of %s bytes, gives each paint the space edited during the walk as its selection read it, with %s tint transform (%#)',
    (cache, _kind, before, after, content, expected) => {
      const document = loadDocument(
        textPdfBytes({
          pages: [{ content, resources: '/ColorSpace<</S 101 0 R>>' }],
          objects: [
            { number: 100, body: '<</FunctionType 2/Domain[0 1]/C0[0]/C1[1]/N 1>>' },
            { number: 102, body: '<</FunctionType 2/Domain[0 1]/C0[1]/C1[0]/N 1>>' },
            { number: 101, body: `[/Separation/Spot/DeviceGray ${before}]` },
            { number: 103, body: `[/Separation/Spot/DeviceGray ${after}]` },
          ],
        }),
        cache === undefined ? {} : { parsedObjectCacheBytes: cache },
      );
      const alternates: Array<ReadonlyArray<number> | undefined> = [];
      walkPaints(document, 0, paint => {
        alternates.push(paint.mark === 'colour' ? paint.colour.alternate?.components : undefined);
        if (alternates.length === 1) {
          document.set(pdfReference(101, 0), document.get(pdfReference(103, 0)));
        }
        return undefined;
      });
      expect(alternates).toStrictEqual(expected);
    },
  );

  it.each([
    ['its tint transform', 100, '<</FunctionType 2/Domain[0 1]/C0[1]/C1[0]/N 1>>'],
    ['the space', 101, '[/Separation/Spot/DeviceGray<</FunctionType 2/Domain[0 1]/C0[1]/C1[0]/N 1>>]'],
  ])('gives a colour set again after an edit of %s during the walk from the edited object', (_name, number, body) => {
    // The transform gives the tint and the edited one 1 minus the tint, so 0.25 tells them apart; the second cs reads the space again.
    const document = loadDocument(
      textPdfBytes({
        pages: [{ content: `/S cs 0.25 sc ${FILL} /S cs 0.25 sc ${FILL}`, resources: '/ColorSpace<</S 101 0 R>>' }],
        objects: [
          { number: 100, body: '<</FunctionType 2/Domain[0 1]/C0[0]/C1[1]/N 1>>' },
          { number: 101, body: '[/Separation/Spot/DeviceGray 100 0 R]' },
          { number: 102, body },
        ],
      }),
    );
    const alternates: Array<ReadonlyArray<number> | undefined> = [];
    walkPaints(document, 0, paint => {
      alternates.push(paint.mark === 'colour' ? paint.colour.alternate?.components : undefined);
      if (alternates.length === 1) {
        document.set(pdfReference(number, 0), document.get(pdfReference(102, 0)));
      }
      return undefined;
    });
    expect(alternates).toStrictEqual([[0.25], [0.75]]);
  });

  // Form 110 fills in grey 0.25, and after its second draw, whose decoded content is kept, the callback replaces the form with one filling in 0.75, or replaces the filter object 112 it names with FlateDecode, which cannot decode its data.
  it.each([
    [0, 'the form', 110, [[0.25], [0.25], [0.75], [0.75]]],
    [undefined, 'the form', 110, [[0.25], [0.25], [0.75], [0.75]]],
    [0, 'its filter', 112, [[0.25], [0.25]]],
    [undefined, 'its filter', 112, [[0.25], [0.25]]],
  ])('with a cache of %s bytes, draws a form from what it reads after an edit of %s during the walk', (cache, _name, number, expected) => {
    const document = loadDocument(
      textPdfBytes({
        pages: [{ content: '/Fm1 Do /Fm1 Do /Fm1 Do /Fm1 Do', resources: '/XObject<</Fm1 110 0 R>>' }],
        objects: [
          { number: 110, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 50 50]/Filter 112 0 R', hex(`0.25 g ${FILL}`)) },
          { number: 111, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 50 50]/Filter 112 0 R', hex(`0.75 g ${FILL}`)) },
          { number: 112, body: '/ASCIIHexDecode' },
          { number: 113, body: '/FlateDecode' },
        ],
      }),
      cache === undefined ? {} : { parsedObjectCacheBytes: cache },
    );
    const greys: Array<ReadonlyArray<number> | undefined> = [];
    walkPaints(document, 0, paint => {
      greys.push(paint.mark === 'colour' ? paint.colour.components : undefined);
      if (greys.length === 2) {
        document.set(pdfReference(number, 0), document.get(pdfReference(number + 1, 0)));
      }
      return undefined;
    });
    expect(greys).toStrictEqual(expected);
  });

  it('draws a form set with an array from what the array holds at each draw when the caller changes it during the walk', () => {
    const document = loadDocument(
      textPdfBytes({
        pages: [{ content: '/Fm1 Do /Fm1 Do /Fm1 Do /Fm1 Do', resources: '/XObject<</Fm1 110 0 R>>' }],
        objects: [{ number: 110, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 50 50]/Filter/ASCIIHexDecode', hex(`0.25 g ${FILL}`)) }],
      }),
    );
    const form = document.get(pdfReference(110, 0));
    if (form.kind !== 'stream') {
      throw new Error('object 110 is not a stream');
    }
    // `set` keeps the array, so changing it changes what the document reads from then on.
    const data = latin1Bytes(hex(`0.25 g ${FILL}`));
    document.set(pdfReference(110, 0), { kind: 'stream', dictionary: form.dictionary, data });
    const greys: Array<ReadonlyArray<number> | undefined> = [];
    walkPaints(document, 0, paint => {
      greys.push(paint.mark === 'colour' ? paint.colour.components : undefined);
      if (greys.length === 2) {
        data.set(latin1Bytes(hex(`0.75 g ${FILL}`)));
      }
      return undefined;
    });
    expect(greys).toStrictEqual([[0.25], [0.25], [0.75], [0.75]]);
  });

  const FIVE_DRAWS = '/Fm1 Do /Fm1 Do /Fm1 Do /Fm1 Do /Fm1 Do';

  it('reads the input as it was for draws of a form decoded again in the walk when the caller changes it during the walk, and the change in the next walk', () => {
    const { bytes, change } = changing(FIVE_DRAWS, FILL);
    const document = loadDocument(bytes);
    const during = greysOf(document, paints => {
      if (paints === 2) {
        change();
      }
    });
    expect([during, greysOf(document)]).toStrictEqual([Array.from({ length: 5 }, () => [0.25]), Array.from({ length: 5 }, () => [0.75])]);
  });

  it('decodes a form twice again after an edit during the walk before it reads the content it keeps', () => {
    // The callback sets object 111, which the walk does not read, after paint 2, changes the input after paint 3 and restores it after paint 4: draw 4 decodes the change and keeps it for draw 5.
    const { bytes, change, restore } = changing(FIVE_DRAWS, FILL);
    const document = loadDocument(bytes);
    const greys = greysOf(document, paints => {
      if (paints === 2) {
        document.set(pdfReference(111, 0), document.get(pdfReference(111, 0)));
      } else if (paints === 3) {
        change();
      } else if (paints === 4) {
        restore();
      }
    });
    expect(greys).toStrictEqual([[0.25], [0.25], [0.25], [0.75], [0.75]]);
  });

  it('keeps no content from the decode of a form for a draw of itself, which is refused', () => {
    // Form 110 draws itself after its fill, and the input changes at the page's own fill between the first and second draws: the decode for the refused draw inside the first is not what the second reads.
    const { bytes, change } = changing(`/Fm1 Do ${FILL} /Fm1 Do /Fm1 Do`, `${FILL} /Fm1 Do`, '/Resources<</XObject<</Fm1 110 0 R>>>>');
    const document = loadDocument(bytes);
    const greys = greysOf(document, paints => {
      if (paints === 2) {
        change();
      }
    });
    expect(greys).toStrictEqual([[0.25], [0], [0.75], [0.75]]);
  });

  it.each([
    ["the document's budget", (budget: number) => [{ maxProcessedBytes: budget }, {}] as const],
    ['a cap on the walk', (budget: number) => [{}, { maxProcessedBytes: budget }] as const],
  ])('counts each draw of kept form content against %s as a decode of its data', (_name, limits) => {
    // Each decode of form 110 charges its 37 bytes of ASCIIHexDecode data and its 18 decoded bytes, and the page draws it once or 1,000 times.
    const once = loadDocument(drawnBytes(1));
    const budget =
      createBudget([once], {}).run(() => {
        walkPaints(once, 0, none);
        return currentMeter().used;
      }) +
      999 * (37 + 18);
    const walk = (limit: number): number => {
      const [load, options] = limits(limit);
      return walkPaints(loadDocument(drawnBytes(1000), load), 0, none, options).paints;
    };
    expect(walk(budget)).toBe(1000);
    expect(() => walk(budget - 1)).toThrow(ResourceLimitError);
    expect(() => walk(budget - 1)).toThrow(expect.objectContaining({ reason: 'max-processed-bytes' }));
  });

  it('runs inside the document operation, sharing its budget with no other call', () => {
    const loaded = twoFills();
    // listColorants on the same document before and after gives the same result: the walk leaves the document as it found it.
    const before = listColorants(loaded);
    walkPaints(loaded, 0, none);
    expect(listColorants(loaded)).toStrictEqual(before);
  });
});

// A page as `walk` builds it, walked with each form walked once for each state.
const onceBytes = (page: TestPage, objects: ReadonlyArray<TestObject> = []): Uint8Array =>
  textPdfBytes({ pages: [page], objects: [...GROUPS, ...objects], catalog: CATALOG });
const once = (page: TestPage, objects: ReadonlyArray<TestObject> = [], options: WalkPaintsOptions = {}): Walked =>
  walkOnce(onceBytes(page, objects), { ...options, forms: 'once-per-state' });

// A paint as `describePaint` gives it, with what else a state can change: the alpha, a soft mask and a transfer function.
const summary = (paint: PagePaint): string =>
  `${describePaint(paint)} alpha ${String(paint.alpha)}${paint.softMasked ? ' masked' : ''}${paint.transfer ? ' transfer' : ''}`;

const formWith = (number: number, resources: string, content: string, dictionary = ''): TestObject => ({
  number,
  body: streamBody(`/Type/XObject/Subtype/Form/BBox[0 0 100 100]/Resources<<${resources}>>${dictionary}`, content),
});

const grey = (index: number): string => String(index / 10_000);
type Forms = NonNullable<WalkPaintsOptions['forms']>;

const SPOT = (name: string): string => `[/Separation/${name}/DeviceGray<</FunctionType 2/Domain[0 1]/C0[1]/C1[0]/N 1>>]`;
const HELVETICA: TestObject = { number: 102, body: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>' };

// The paints a walk gives, followed by the reason of the ResourceLimitError that ends it, if one does.
const paintsUntilRefused = (document: LoadedDocument, options: WalkPaintsOptions): ReadonlyArray<string> => {
  const seen: Array<string> = [];
  try {
    walkPaints(
      document,
      0,
      paint => {
        seen.push(describePaint(paint));
        return undefined;
      },
      options,
    );
  } catch (error: unknown) {
    seen.push(error instanceof ResourceLimitError ? error.reason : String(error));
  }
  return seen;
};

// A page that draws form 100 once in each of `states` - 1 states, each set by `state`, and then twice in the state `last` sets; `prefix` comes first.
const boundedBytes = (states: number, state: (index: number) => string, prefix = '', last = state(states)): Uint8Array => {
  const draws = Array.from({ length: states - 1 }, (_, index) => `${state(index + 1)} /F Do`).join(' ');
  return onceBytes({ content: `${prefix} ${draws} ${last} /F Do /F Do`, resources: '/XObject<</F 100 0 R>>' }, [form(100, FILL)]);
};

// The result of walking a page, and the processed bytes the walk charged.
const walkAndCharge = (bytes: Uint8Array, forms: Forms): readonly [PaintWalk, number] => {
  const document = loadDocument(bytes);
  return createBudget([document], {}).run(() => {
    const result = walkPaints(document, 0, none, { forms });
    return [result, currentMeter().used] as const;
  });
};

// A page whose last state is kept, walked with each form walked once for each state, and a page whose last state is past a bound, walked so and with every draw walked.
const boundWalks = (atBound: Uint8Array, pastBound: Uint8Array) => ({
  kept: walkAndCharge(atBound, 'once-per-state'),
  past: walkAndCharge(pastBound, 'once-per-state'),
  every: walkAndCharge(pastBound, 'every-draw'),
});

const greyState = (index: number): string => `${grey(index)} g`;

const spotDraw = (name: string): string => `/${name} cs 0.7 sc /F Do`;

// Text state numbers of 21 characters and a colour of four components of 8 to 15 characters, which make a state's key and colour description long.
const LONG_NUMBER = '-0.000001234567890123';
const LONG_TEXT_STATE = `${LONG_NUMBER} Tc ${LONG_NUMBER} Tw ${LONG_NUMBER} Tz ${LONG_NUMBER} TL 9999999999999 Ts`;
const cmykState = (index: number): string => `0.${String(index).padStart(6, '0')} 0.1234567890123 0.2234567890123 0.3234567890123 k`;

const drawingPage = (draws: number): TestPage => ({ content: '/F Do '.repeat(draws), resources: '/XObject<</F 100 0 R>>' });

// A Separation space named by a ColorSpace resource name `name`, selected and the form drawn 20 times after `before` distinct names, so that at 128 the name is past the 128 a stream shares arrays for.
const namedDraws = (name: string, before: number): string =>
  `${Array.from({ length: before }, (_, index) => `/P${String(index)} MP`).join(' ')} ${Array.from({ length: 20 }, () => `/${name} cs 0.7 sc /F Do`).join(' ')}`;

describe('forms walked once for each state', () => {
  it('skips a draw in the state of an earlier one after the font it selects was dropped and read again, and walks it after an edit to the document', () => {
    const pads = [11, 12, 13, 14, 15, 16];
    // Font A, then six fonts of 90,000 values each, which together count more than the page's font cache keeps, so that the cache drops A and reads it again when A is selected after them.
    const page: TestPage = {
      resources: `/Font<</A 10 0 R${pads.map(number => `/P${String(number)} ${String(number)} 0 R`).join('')}>>/XObject<</Fm 20 0 R>>`,
      content: `BT /A 10 Tf ET /Fm Do /Fm Do BT ${pads.map(number => `/P${String(number)} 10 Tf`).join(' ')} /A 10 Tf ET /Fm Do /Fm Do`,
    };
    const objects: ReadonlyArray<TestObject> = [
      { number: 10, body: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>' },
      ...pads.map(number => ({ number, body: `<</Type/Font/Subtype/Type1/BaseFont/Helvetica/Pad[${'0 '.repeat(90_000)}]>>` })),
      { number: 20, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 10 10]', '0 0 1 rg 0 0 10 10 re f') },
      { number: 30, body: '1' },
    ];
    const walk = (edit: boolean): [number, number | undefined] => {
      const document = loadDocument(textPdfBytes({ pages: [page], objects }));
      let paints = 0;
      // An edit made at the first paint, before font A is read again, changes no object the page reads.
      const walked = walkPaints(
        document,
        0,
        () => {
          paints += 1;
          if (edit && paints === 1) {
            document.set(pdfReference(30, 0), pdfDictionary());
          }
          return undefined;
        },
        { forms: 'once-per-state' },
      );
      return [walked.paints, walked.formReuse?.skipped];
    };
    // After the edit, the draw that follows it and the first draw with the font read again are each in a new state.
    expect([walk(false), walk(true)]).toStrictEqual([
      [1, 3],
      [3, 1],
    ]);
  });

  it('reads a font that visit edits at its next selection in both modes, so that the paints of a form drawn after the edit agree', () => {
    // Font 10 is selected, then a fill whose visit sets font 10 to the Type 3 font 11, whose glyph A fills a red box; the form selects font 10 and shows A, three large fonts drop font 10, and the form is drawn again.
    const page: TestPage = {
      resources: '/Font<</A 10 0 R/P 20 0 R/U 21 0 R/V 22 0 R>> /XObject<</Fm 15 0 R>>',
      content: 'q BT /A 10 Tf ET Q 0 0 1 rg 0 0 5 5 re f 0 g /Fm Do q BT /P 10 Tf /U 10 Tf /V 10 Tf ET Q /Fm Do',
      mediaBox: '0 0 60 30',
    };
    const objects: ReadonlyArray<TestObject> = [
      { number: 10, body: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>' },
      {
        number: 11,
        body: '<</Type/Font/Subtype/Type3/FontBBox[0 0 500 500]/FontMatrix[0.001 0 0 0.001 0 0]/CharProcs<</A 13 0 R>>/Encoding<</Differences[65/A]>>/FirstChar 65/LastChar 65/Widths[500]>>',
      },
      { number: 13, body: streamBody('', '500 0 d0 1 0 0 rg 0 0 500 500 re f') },
      { number: 15, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 60 30] /Resources<</Font<</A 10 0 R>>>>', 'BT /A 10 Tf 1 0 0 1 20 10 Tm (A) Tj ET') },
      ...[20, 21, 22].map(number => ({ number, body: `<</Type/Font/Subtype/Type1/BaseFont/Helvetica/Pad[${'0 '.repeat(90_000)}]>>` })),
    ];
    const walk = (forms: Forms): [Array<string>, boolean, number | undefined] => {
      const document = loadDocument(textPdfBytes({ pages: [page], objects }));
      const paints: Array<string> = [];
      const walked = walkPaints(
        document,
        0,
        paint => {
          paints.push(`${describePaint(paint)} ${paint.sources.map(({ kind }) => kind).join('/')}`);
          if (paints.length === 1) {
            document.set(pdfReference(10, 0), document.get(pdfReference(11, 0)));
          }
          return undefined;
        },
        { forms },
      );
      return [paints, walked.complete, walked.formReuse?.skipped];
    };
    const every = walk('every-draw');
    const once = walk('once-per-state');
    expect([every, new Set(once[0]).symmetricDifference(new Set(every[0])).size, once[1], once[2]]).toStrictEqual([
      [['fill DeviceRGB 0 0 1 page', 'fill DeviceRGB 1 0 0 page/form/type3-glyph', 'fill DeviceRGB 1 0 0 page/form/type3-glyph'], true, undefined],
      0,
      true,
      1,
    ]);
  });

  const PLACED = form(100, `0 0 1 rg ${FILL}`);

  it.each([
    ['the operations', 'maxOperations', (content: string): number => content.length / 7 + 3],
    ['the content bytes', 'maxContentBytes', (content: string): number => content.length + `0 0 1 rg ${FILL}`.length],
  ] as const)(
    'walks a page placing a form 10,000 times within %s of its distinct content, at the limit and one past it, where every draw does not',
    (_name, limit, allowed) => {
      const content = '/F Do  '.repeat(10_000);
      const bytes = onceBytes({ content, resources: '/XObject<</F 100 0 R>>' }, [PLACED]);
      const walked = (forms: Forms, value: number): PaintWalk =>
        walkPaints(loadDocument(bytes), 0, none, limit === 'maxOperations' ? { forms, maxOperations: value } : { forms, maxContentBytes: value });
      const exact = allowed(content);
      expect(walked('once-per-state', exact)).toStrictEqual({
        page: 0,
        complete: true,
        stopped: false,
        operations: 10_003,
        paints: 1,
        warnings: [],
        formReuse: { skipped: 9999, pastBounds: 0 },
      });
      const reason = limit === 'maxOperations' ? 'max-operations' : 'max-content-bytes';
      expect(() => walked('once-per-state', exact - 1)).toThrow(ResourceLimitError);
      expect(() => walked('once-per-state', exact - 1)).toThrow(expect.objectContaining({ reason }));
      expect(() => walked('every-draw', exact)).toThrow(ResourceLimitError);
      expect(() => walked('every-draw', exact)).toThrow(expect.objectContaining({ reason }));
    },
  );

  it('skips draws of a form placed under other transforms, with no cache of parsed objects, and reports the first', () => {
    const content = Array.from({ length: 1000 }, (_, index) => `q 1 0 0 1 ${String(index)} 0 cm /F Do Q`).join(' ');
    const document = loadDocument(onceBytes({ content, resources: '/XObject<</F 100 0 R>>' }, [PLACED]), { parsedObjectCacheBytes: 0 });
    const paints: Array<PagePaint> = [];
    const result = walkPaints(
      document,
      0,
      paint => {
        paints.push(paint);
        return undefined;
      },
      { forms: 'once-per-state' },
    );
    expect([paints.map(paint => [describePaint(paint), paint.transform]), result.operations]).toStrictEqual([
      [['fill DeviceRGB 0 0 1', [1, 0, 0, 1, 0, 0]]],
      4003,
    ]);
  });

  it('walks a form that paints in the inherited colour once for each colour, comparing colours by value', () => {
    const page = { content: '1 0 0 rg /F Do /F Do 0 0 1 rg /F Do 1 0 0 rg /F Do', resources: '/XObject<</F 100 0 R>>' };
    const objects = [form(100, FILL)];
    expect([walk(page, objects).walk.paints, once(page, objects).paints.map(paint => describePaint(paint))]).toStrictEqual([
      4,
      ['fill DeviceRGB 1 0 0', 'fill DeviceRGB 0 0 1'],
    ]);
  });

  // Each page draws form 100 twice, in states that differ in one input a form inherits, and the two draws paint differently.
  it.each([
    [
      'the stroke colour',
      '1 0 0 RG /F Do 0 0 1 RG /F Do',
      '',
      [form(100, '0 0 10 10 re S')],
      ['stroke DeviceRGB 1 0 0 alpha 1', 'stroke DeviceRGB 0 0 1 alpha 1'],
    ],
    [
      'the colour space, at equal components',
      '/A cs /F Do /B cs /F Do',
      `/ColorSpace<</A${SPOT('SpotA')}/B${SPOT('SpotB')}>>`,
      [form(100, FILL)],
      ['fill Separation(SpotA) 1 -> DeviceGray 0 alpha 1', 'fill Separation(SpotB) 1 -> DeviceGray 0 alpha 1'],
    ],
    ['the fill alpha', '/F Do /H gs /F Do', '/ExtGState<</H<</ca 0>>>>', [form(100, FILL)], ['fill DeviceGray 0 alpha 1', 'fill none alpha alpha 0']],
    [
      'the stroke alpha',
      '/F Do /H gs /F Do',
      '/ExtGState<</H<</CA 0>>>>',
      [form(100, '0 0 10 10 re S')],
      ['stroke DeviceGray 0 alpha 1', 'stroke none alpha alpha 0'],
    ],
    [
      'the blend mode',
      '/F Do /M gs /F Do',
      '/ExtGState<</M<</BM/Multiply>>>>',
      [form(100, FILL)],
      ['fill DeviceGray 0 alpha 1', 'fill unknown blend-mode [DeviceGray 0] alpha 1'],
    ],
    [
      'the soft mask',
      '/F Do /S gs /F Do',
      '/ExtGState<</S<</SMask<</S/Luminosity/G 101 0 R>>>>>>',
      [form(100, FILL), form(101, '', '/Group<</S/Transparency>>')],
      ['fill DeviceGray 0 alpha 1', 'fill DeviceGray 0 alpha 1 masked'],
    ],
    [
      'the transfer function',
      '/F Do /T gs /F Do',
      '/ExtGState<</T<</TR<</FunctionType 2/Domain[0 1]/C0[1]/C1[0]/N 1>>>>>>',
      [form(100, FILL)],
      ['fill DeviceGray 0 alpha 1', 'fill unknown transfer-function [DeviceGray 0] alpha 1 transfer'],
    ],
    [
      'the alpha of the enclosing group',
      '/G Do /H gs /G Do',
      '/ExtGState<</H<</ca 0.5>>>>',
      [form(100, FILL), formWith(101, '/XObject<</F 100 0 R>>', '/F Do', '/Group<</S/Transparency>>')],
      ['fill DeviceGray 0 alpha 1', 'fill DeviceGray 0 alpha 0.5'],
    ],
    [
      'the font',
      '/H1 10 Tf /F Do /T3 10 Tf /F Do',
      '/Font<</H1 102 0 R/T3 100 0 R>>',
      [TYPE3('/a 101 0 R'), { number: 101, body: streamBody('', '1000 0 d0 0 0 1 rg 0 0 750 750 re f') }, HELVETICA, form(110, 'BT (a) Tj ET')],
      ['text-fill DeviceGray 0 alpha 1', 'fill DeviceRGB 0 0 1 alpha 1'],
    ],
    [
      'the render mode',
      '/H1 10 Tf /F Do 1 Tr /F Do',
      '/Font<</H1 102 0 R>>',
      [HELVETICA, form(100, 'BT (a) Tj ET')],
      ['text-fill DeviceGray 0 alpha 1', 'text-stroke DeviceGray 0 alpha 1'],
    ],
    [
      'whether optional content hides the draw',
      '/OC /Off BDC /F Do EMC /F Do',
      PROPERTIES,
      [form(100, FILL)],
      ['fill none optional-content alpha 1', 'fill DeviceGray 0 alpha 1'],
    ],
    [
      'the stream it is drawn in',
      '/F Do /S gs',
      '/ExtGState<</S<</SMask<</S/Luminosity/G 101 0 R>>>>>>',
      [form(100, FILL), formWith(101, '/XObject<</F 100 0 R>>', '/F Do', '/Group<</S/Transparency>>')],
      ['fill DeviceGray 0 alpha 1', 'fill none soft-mask-group alpha 1'],
    ],
    [
      'whether colour operators take effect',
      `/F Do /P0 cs 0 0 1 /U scn ${FILL}`,
      '/ColorSpace<</P0[/Pattern/DeviceRGB]>>/Pattern<</U 101 0 R>>',
      [
        form(100, `1 0 0 rg ${FILL}`),
        { number: 101, body: streamBody('/PatternType 1/PaintType 2/TilingType 1/BBox[0 0 5 5]/XStep 5/YStep 5/Resources<</XObject<</F 100 0 R>>>>', '/F Do') },
      ],
      ['fill DeviceRGB 1 0 0 alpha 1', 'fill DeviceRGB 0 0 1 alpha 1'],
    ],
    [
      'the Default colour spaces of the streams drawing it',
      '1 0 0 rg /F Do /D Do',
      '',
      [form(100, FILL), formWith(101, '/XObject<</F 100 0 R>>/ColorSpace<</DefaultRGB/DeviceCMYK>>', '/F Do')],
      ['fill DeviceRGB 1 0 0 alpha 1', 'fill unknown default-colour-space [DeviceRGB 1 0 0] alpha 1'],
    ],
  ] as const)('walks a form again where %s differs', (_name, content, resources, objects, expected) => {
    const placed = objects.some(object => object.number === 110) ? '110' : '100';
    const page = { content, resources: `/XObject<</F ${placed} 0 R/G 101 0 R/D 101 0 R>>${resources}` };
    expect(once(page, objects).paints.map(paint => summary(paint))).toStrictEqual(walk(page, objects).paints.map(paint => summary(paint)));
    expect(once(page, objects).paints.map(paint => summary(paint))).toStrictEqual(expected);
  });

  it('walks a form again after an edit during its first walk, whose key holds the revision read before it', () => {
    // The callback replaces form 110, which fills in blue, with form 111, which fills in red, at the first paint of the first draw.
    const bytes = onceBytes({ content: '/O Do /O Do', resources: '/XObject<</O 110 0 R>>' }, [form(110, `0 0 1 rg ${FILL}`), form(111, `1 0 0 rg ${FILL}`)]);
    const colours = (forms: Forms): ReadonlyArray<string> => {
      const document = loadDocument(bytes);
      const seen: Array<string> = [];
      walkPaints(
        document,
        0,
        paint => {
          seen.push(describePaint(paint));
          if (seen.length === 1) {
            document.set(pdfReference(110, 0), document.get(pdfReference(111, 0)));
          }
          return undefined;
        },
        { forms },
      );
      return seen;
    };
    expect([colours('every-draw'), colours('once-per-state')]).toStrictEqual([
      ['fill DeviceRGB 0 0 1', 'fill DeviceRGB 1 0 0'],
      ['fill DeviceRGB 0 0 1', 'fill DeviceRGB 1 0 0'],
    ]);
  });

  it('keeps 4,096 states and no state whose walk an edit interrupted, and walks the form at every draw in a state past them', () => {
    // Form 110 paints once and the callback edits object 111, which nothing reads, at that paint; form 100 then fills in 4,097 greys, and the last two are drawn again.
    const draws = Array.from({ length: 4097 }, (_, index) => `${grey(index + 1)} g /F Do`).join(' ');
    const bytes = onceBytes({ content: `/O Do ${draws} ${grey(4096)} g /F Do ${grey(4097)} g /F Do`, resources: '/XObject<</O 110 0 R/F 100 0 R>>' }, [
      form(100, FILL),
      form(110, FILL),
      { number: 111, body: '<</Unread true>>' },
    ]);
    const document = loadDocument(bytes);
    let paints = 0;
    const result = walkPaints(
      document,
      0,
      () => {
        if (++paints === 1) {
          document.set(pdfReference(111, 0), document.get(pdfReference(111, 0)));
        }
        return undefined;
      },
      { forms: 'once-per-state' },
    );
    expect(result.paints).toBe(1 + 4097 + 1);
  });

  it('reports the draws of a form drawn five times in one state as one walked and four skipped, and no such count when every draw is walked', () => {
    const bytes = onceBytes({ content: '/F Do '.repeat(5), resources: '/XObject<</F 100 0 R>>' }, [PLACED]);
    const walked = (forms: Forms): PaintWalk => walkPaints(loadDocument(bytes), 0, none, { forms });
    expect([walked('every-draw'), walked('once-per-state')]).toStrictEqual([
      { page: 0, complete: true, stopped: false, operations: 5 + 5 * 3, paints: 5, warnings: [] },
      { page: 0, complete: true, stopped: false, operations: 5 + 3, paints: 1, warnings: [], formReuse: { skipped: 4, pastBounds: 0 } },
    ]);
    expect(Object.keys(walked('every-draw'))).toStrictEqual(['page', 'complete', 'stopped', 'operations', 'paints', 'warnings']);
  });

  it('counts no draw past the bound on a page that keeps exactly 4,096 states, and each draw in a state past it, walked and charged as every draw is', () => {
    const {
      kept: [kept],
      past,
      every: [every, everyCharge],
    } = boundWalks(boundedBytes(4096, greyState), boundedBytes(4097, greyState));
    expect([kept.formReuse, kept.paints, every.paints, past]).toStrictEqual([
      { skipped: 1, pastBounds: 0 },
      4096,
      4098,
      [{ ...every, formReuse: { skipped: 0, pastBounds: 2 } }, everyCharge],
    ]);
  });

  it('counts no draw past the bound on a page whose states fill exactly 1,048,576 characters, and each draw in a state one character past it, walked and charged as every draw is', () => {
    // Each state costs about 262 characters of key and colour description, so the characters run out at the 4,008th state, before the 4,096 states do. The last state's shorter rise and character spacing make its description and key exactly the characters left; a rise one digit longer passes them by one. These lengths follow the text `FormMemo` writes for keys and colour descriptions, so a change to that text moves the bound and needs the state count and the last state's rise and character spacing tuned again.
    const {
      kept: [kept],
      past,
      every: [every, everyCharge],
    } = boundWalks(
      boundedBytes(4008, cmykState, LONG_TEXT_STATE, `9999 Ts 9 Tc ${cmykState(4008)}`),
      boundedBytes(4008, cmykState, LONG_TEXT_STATE, `99999 Ts 9 Tc ${cmykState(4008)}`),
    );
    expect([kept.formReuse, kept.paints, every.paints, past]).toStrictEqual([
      { skipped: 1, pastBounds: 0 },
      4008,
      4009,
      [{ ...every, formReuse: { skipped: 0, pastBounds: 2 } }, everyCharge],
    ]);
  });

  it('counts in neither field a draw whose walk is not kept, after the page has reached its bound of 4,096 states', () => {
    // Form 110 shows a glyph whose procedure begins with d1 and so paints in the colour of the text, which keeps its walk from being stored; it is drawn twice after form 120 fills 4,097 greys, the last of them past the bound.
    const draws = Array.from({ length: 4097 }, (_, index) => `${greyState(index + 1)} /F Do`).join(' ');
    const bytes = onceBytes({ content: `${draws} /D Do /D Do`, resources: '/XObject<</F 120 0 R/D 110 0 R>>' }, [
      TYPE3('/a 101 0 R'),
      { number: 101, body: streamBody('', '1000 0 0 0 750 750 d1 0 0 750 750 re f') },
      formWith(110, '/Font<</T3 100 0 R>>', 'BT /T3 10 Tf (a) Tj ET'),
      form(120, FILL),
    ]);
    const walked = walkPaints(loadDocument(bytes), 0, none, { forms: 'once-per-state' });
    expect([walked.paints, walked.formReuse]).toStrictEqual([4097 + 2, { skipped: 0, pastBounds: 1 }]);
  });

  it('counts the draws of each walk alone, on pages of one document walked in turn', () => {
    const document = loadDocument(textPdfBytes({ pages: [drawingPage(3), drawingPage(5)], objects: [...GROUPS, PLACED], catalog: CATALOG }));
    expect([0, 1, 1, 0].map(index => walkPaints(document, index, none, { forms: 'once-per-state' }).formReuse)).toStrictEqual([
      { skipped: 2, pastBounds: 0 },
      { skipped: 4, pastBounds: 0 },
      { skipped: 4, pastBounds: 0 },
      { skipped: 2, pastBounds: 0 },
    ]);
  });

  it.each([
    [65, 127],
    [65, 128],
    [128, 0],
    [300, 128],
  ])('walks a form drawn 20 times in a space named by %i bytes after %i distinct names once, as one state', (length, before) => {
    const name = `CS_${'q'.repeat(length - 3)}`;
    const bytes = onceBytes({ content: namedDraws(name, before), resources: `/ColorSpace<</${name} ${SPOT('Spot')}>>/XObject<</F 120 0 R>>` }, [
      form(120, FILL),
    ]);
    const walked = walkPaints(loadDocument(bytes), 0, none, { forms: 'once-per-state' });
    expect([walked.paints, walked.formReuse, walked.complete]).toStrictEqual([1, { skipped: 19, pastBounds: 0 }, length <= 127]);
  });

  it('tells a name written with an escape from the same bytes written plainly as one state, past the 128th distinct name', () => {
    const name = `A${'q'.repeat(64)}`;
    const content = `${namedDraws(`A#71${'q'.repeat(63)}`, 128)} ${namedDraws(name, 0)}`;
    const bytes = onceBytes({ content, resources: `/ColorSpace<</${name} ${SPOT('Spot')}>>/XObject<</F 120 0 R>>` }, [form(120, FILL)]);
    expect(walkPaints(loadDocument(bytes), 0, none, { forms: 'once-per-state' }).formReuse).toStrictEqual({ skipped: 39, pastBounds: 0 });
  });

  // Form G draws form Y, which fills a square; then 4,095 forms that paint nothing are drawn, each with an empty Resources dictionary of its own, and G again in another colour. The chains of G, Y and the 4,095 forms are 4,097 chains of resources, and the walk keeps them all, so G's second draw, a new state, is given the chain of the first, and Y's draw in it is in the state of Y's first draw. The parsed-object cache keeps every form, so G's draws read the same dictionaries.
  it('skips a form drawn again inside a form whose chain of resources is one of 4,097 the walk keeps', () => {
    const fillers = Array.from({ length: 4095 }, (_, index) => form(2002 + index, ''));
    const names = fillers.map(({ number }) => `/X${String(number)} ${String(number)} 0 R`).join('');
    const content = `/G Do ${fillers.map(({ number }) => `/X${String(number)} Do`).join(' ')} 0.5 g /G Do`;
    const objects = [
      { number: 2000, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 100 100]/Resources<</XObject<</Y 2001 0 R>>>>', '0 g /Y Do') },
      form(2001, FILL),
      ...fillers,
    ];
    const document = loadDocument(onceBytes({ content, resources: `/XObject<</G 2000 0 R${names}>>` }, objects), { parsedObjectCacheBytes: 64 * 1024 * 1024 });
    const walked = walkPaints(document, 0, none, { forms: 'once-per-state' });
    expect([walked.paints, walked.formReuse]).toStrictEqual([1, { skipped: 1, pastBounds: 2 }]);
  });

  // A long name set in each of two streams of the page, or in each of two runs of form 121, is a state of its own in each, as each read of a stream numbers a long name apart; a name of 64 bytes is one state throughout.
  it.each([
    [64, 1],
    [65, 2],
  ])('walks the inner form under a name of %i bytes set in two reads of content %i times', (length, walks) => {
    const name = `C${'q'.repeat(length - 1)}`;
    const resources = `/ColorSpace<</${name} ${SPOT('Spot')}>>/XObject<</F 120 0 R/O 121 0 R>>`;
    const objects = [form(120, FILL), formWith(121, resources, `/${name} cs 0.7 sc /F Do`)];
    const streams = onceBytes({ content: ['0 g', `/${name} cs 0.7 sc /F Do`, `/${name} cs 0.7 sc /F Do`], resources }, objects);
    const runs = onceBytes({ content: '0.1 g /O Do 0.2 g /O Do', resources }, objects);
    expect([streams, runs].map(bytes => walkPaints(loadDocument(bytes), 0, none, { forms: 'once-per-state' }).paints)).toStrictEqual([walks, walks]);
  });

  it('keeps a form run’s long ColorSpace name distinct from the same name in the page read', () => {
    const name = `C${'q'.repeat(64)}`;
    const resources = `/ColorSpace<</${name} ${SPOT('Spot')}>>/XObject<</F 120 0 R/G 121 0 R>>`;
    const content = `${spotDraw(name)} 0.1 g /G Do 0.2 g /G Do`;
    const bytes = onceBytes({ content, resources }, [form(120, FILL), formWith(121, resources, spotDraw(name))]);
    expect(walkPaints(loadDocument(bytes), 0, none, { forms: 'once-per-state' })).toStrictEqual({
      page: 0,
      complete: true,
      stopped: false,
      operations: 19,
      paints: 3,
      warnings: [],
      formReuse: { skipped: 0, pastBounds: 0 },
    });
  });

  it('numbers a long name that ends one stream of the page with that stream, for the cs that begins the next', () => {
    const name = `C${'q'.repeat(64)}`;
    const names = Array.from({ length: 130 }, (_, index) => `/P${String(index)} MP`).join(' ');
    const content = [`${names} /${name} cs 0.7 sc /F Do /${name}`, 'cs 0.7 sc /F Do'];
    const bytes = onceBytes({ content, resources: `/ColorSpace<</${name} ${SPOT('Spot')}>>/XObject<</F 120 0 R>>` }, [form(120, FILL)]);
    const walked = walkPaints(loadDocument(bytes), 0, none, { forms: 'once-per-state' });
    expect([walked.paints, walked.formReuse]).toStrictEqual([1, { skipped: 1, pastBounds: 0 }]);
  });

  it('keeps equal long names in saved graphics states equal after their stream ends', () => {
    const name = `C${'q'.repeat(127)}`;
    const content = [`/${name} cs 0.7 sc q /${name} cs 0.7 sc`, '/F Do Q /F Do'];
    const resources = `/ColorSpace<</${name} ${SPOT('Spot')}>>/XObject<</F 120 0 R>>`;
    const walked = walkPaints(loadDocument(onceBytes({ content, resources }, [form(120, FILL)])), 0, none, { forms: 'once-per-state' });
    expect([walked.paints, walked.formReuse]).toStrictEqual([1, { skipped: 1, pastBounds: 0 }]);
  });

  it('frees an earlier stream’s name bytes before drawing forms in a later stream', () => {
    const long = Array.from({ length: 16 }, (_, index) => `N${String(index).padStart(2, '0')}${'q'.repeat(65_532)}`);
    const late = `C${'q'.repeat(64)}`;
    const names = Array.from({ length: 128 }, (_, index) => `/P${String(index)} MP`).join(' ');
    const content = [`${long.map(spotDraw).join(' ')} 0 g`, `${names} ${spotDraw(late)} ${spotDraw(late)}`];
    const resources = `/ColorSpace<<${[...long, late].map(name => `/${name} ${SPOT('Spot')}`).join('')}>>/XObject<</F 120 0 R>>`;
    const bytes = onceBytes({ content, resources }, [form(120, FILL)]);
    const walk = (maxOperations: number): PaintWalk => walkPaints(loadDocument(bytes), 0, none, { forms: 'once-per-state', maxOperations });
    const { paints, formReuse, operations } = walk(217);
    expect({ paints, formReuse, operations }).toStrictEqual({
      paints: 17,
      formReuse: { skipped: 1, pastBounds: 0 },
      operations: 217,
    });
    expect(() => walk(216)).toThrow(ResourceLimitError);
    expect(() => walk(216)).toThrow(expect.objectContaining({ reason: 'max-operations' }));
  });

  it('gives a form’s read a number beyond every stream of the page', () => {
    const name = `C${'q'.repeat(127)}`;
    const content = ['0 g', `/${name} cs 0.7 sc /F Do /G Do /${name} cs 0.7 sc /F Do`];
    const resources = `/ColorSpace<</${name} ${SPOT('Spot')}>>/XObject<</F 120 0 R/G 121 0 R>>`;
    const walked = once({ content, resources }, [form(120, FILL), form(121, '0 0 5 5 re f')]);
    expect([walked.paints.map(describePaint), walked.walk.formReuse]).toStrictEqual([
      ['fill Separation(Spot) 0.7 -> DeviceGray 0.3', 'fill Separation(Spot) 0.7 -> DeviceGray 0.3'],
      { skipped: 1, pastBounds: 0 },
    ]);
  });

  it('keeps reusing a selected name array even when its bytes did not fit the memo', () => {
    const long = Array.from({ length: 17 }, (_, index) => `N${String(index).padStart(2, '0')}${'q'.repeat(65_532)}`);
    const content = `${long.map(spotDraw).join(' ')} 0.7 sc /F Do`;
    const resources = `/ColorSpace<<${long.map(name => `/${name} ${SPOT('Spot')}`).join('')}>>/XObject<</F 120 0 R>>`;
    const walked = walkPaints(loadDocument(onceBytes({ content, resources }, [form(120, FILL)])), 0, none, { forms: 'once-per-state' });
    expect([walked.paints, walked.formReuse]).toStrictEqual([17, { skipped: 1, pastBounds: 0 }]);
  });

  it('drops the long names of each run of a form when it ends, so that 17 runs of a 65,535-byte name leave room for the names of later streams', () => {
    const huge = `H${'q'.repeat(65_534)}`;
    const name = `C${'q'.repeat(64)}`;
    const names = Array.from({ length: 130 }, (_, index) => `/P${String(index)} MP`).join(' ');
    const resources = `/ColorSpace<</${huge} ${SPOT('Spot')}/${name} ${SPOT('Spot')}>>/XObject<</F 120 0 R/O 121 0 R/G 122 0 R>>`;
    const runs = Array.from({ length: 17 }, (_, index) => `${grey(index + 1)} g /O Do`).join(' ');
    const objects = [
      form(120, FILL),
      formWith(121, resources, `/${huge} cs 0.7 sc /F Do`),
      formWith(122, resources, `${names} /${name} cs 0.7 sc /F Do /${name} cs 0.7 sc /F Do`),
    ];
    const walked = walkPaints(loadDocument(onceBytes({ content: `${runs} /G Do`, resources }, objects)), 0, none, { forms: 'once-per-state' });
    expect([walked.paints, walked.formReuse]).toStrictEqual([18, { skipped: 1, pastBounds: 0 }]);
  });

  it('frees a form’s name bytes after a parse error so later names can still be kept', () => {
    const huge = `H${'q'.repeat(65_534)}`;
    const name = `C${'q'.repeat(64)}`;
    const names = Array.from({ length: 130 }, (_, index) => `/P${String(index)} MP`).join(' ');
    const resources = `/ColorSpace<</${huge} ${SPOT('Spot')}/${name} ${SPOT('Spot')}>>/XObject<</F 120 0 R/U 121 0 R>>`;
    const runs = Array.from({ length: 17 }, (_, index) => `${grey(index + 1)} g /U Do`).join(' ');
    const content = `${runs} ${names} /${name} cs 0.7 sc /F Do /${name} cs 0.7 sc /F Do`;
    const objects = [form(120, FILL), formWith(121, resources, `/${huge} cs 0.7 sc /F Do (unterminated`)];
    const walked = walkPaints(loadDocument(onceBytes({ content, resources }, objects)), 0, none, { forms: 'once-per-state' });
    expect([walked.paints, walked.formReuse, walked.complete]).toStrictEqual([18, { skipped: 1, pastBounds: 0 }, false]);
  });

  it('skips the forms inside a skipped draw, and walks an inner form once for each state the outer form gives it', () => {
    const page = { content: '1 0 0 rg /O Do /O Do 0 0 1 rg /O Do', resources: '/XObject<</O 101 0 R>>' };
    const objects = [form(100, FILL), formWith(101, '/XObject<</I 100 0 R>>', '/I Do 0 1 0 rg /I Do')];
    expect([walk(page, objects).paints.map(paint => describePaint(paint)), once(page, objects).paints.map(paint => describePaint(paint))]).toStrictEqual([
      ['fill DeviceRGB 1 0 0', 'fill DeviceRGB 0 1 0', 'fill DeviceRGB 1 0 0', 'fill DeviceRGB 0 1 0', 'fill DeviceRGB 0 0 1', 'fill DeviceRGB 0 1 0'],
      ['fill DeviceRGB 1 0 0', 'fill DeviceRGB 0 1 0', 'fill DeviceRGB 0 0 1'],
    ]);
  });

  it('walks forms that each draw the next twice, 24 deep, in operations linear in the depth, where every draw exceeds maxOperations', () => {
    const levels = Array.from({ length: 24 }, (_, index) => formWith(200 + index, `/XObject<</N ${String(201 + index)} 0 R>>`, '/N Do /N Do'));
    const bytes = onceBytes({ content: '/N Do', resources: '/XObject<</N 200 0 R>>' }, [...levels, form(224, FILL)]);
    expect(walkPaints(loadDocument(bytes), 0, none, { forms: 'once-per-state', maxOperations: 1000 })).toStrictEqual({
      page: 0,
      complete: true,
      stopped: false,
      operations: 1 + 24 * 2 + 2,
      paints: 1,
      warnings: [],
      formReuse: { skipped: 24, pastBounds: 0 },
    });
    expect(() => walkPaints(loadDocument(bytes), 0, none, { maxOperations: 1000 })).toThrow(ResourceLimitError);
    expect(() => walkPaints(loadDocument(bytes), 0, none, { maxOperations: 1000 })).toThrow(expect.objectContaining({ reason: 'max-operations' }));
  });

  it.each([
    ['content streams that nest too deep', 70, ''],
    ['marked content that nests too deep', 1, `${'/X BMC '.repeat(63)}/F Do /X BMC /F Do`],
  ])('refuses %s at the same draw as every draw does', (_name, depth, content) => {
    // A chain of forms each drawing the next, or a page that draws a form opening one sequence first inside 63 open sequences and then inside 64.
    const chain = Array.from({ length: depth - 1 }, (_, index) => formWith(200 + index, `/XObject<</F ${String(201 + index)} 0 R>>`, '/F Do /F Do'));
    const bytes = onceBytes({ content: content === '' ? '/F Do /F Do' : content, resources: '/XObject<</F 200 0 R>>' }, [
      ...chain,
      form(199 + depth, `/X BMC ${FILL} EMC`),
    ]);
    const refusal = (forms: Forms): readonly [string, number] | 'no refusal' => {
      let paints = 0;
      try {
        walkPaints(
          loadDocument(bytes),
          0,
          () => {
            paints++;
            return undefined;
          },
          { forms },
        );
      } catch (error: unknown) {
        return [error instanceof ResourceLimitError ? error.reason : String(error), paints];
      }
      return 'no refusal';
    };
    expect(refusal('once-per-state')).toStrictEqual(refusal('every-draw'));
    expect(refusal('once-per-state')).toStrictEqual(depth === 1 ? ['marked-content-depth', 1] : ['content-stream-depth', 0]);
  });

  it('reports a form that draws itself as every draw does, refusing the inner draw once for each state', () => {
    const page = { content: '/F Do /F Do', resources: '/XObject<</F 100 0 R>>' };
    const objects = [formWith(100, '/XObject<</F 100 0 R>>', `${FILL} /F Do`)];
    const walked = once(page, objects);
    expect([walk(page, objects).walk.warnings.length, walked.walk.warnings.map(warning => warning.code), walked.walk.paints]).toStrictEqual([
      2,
      ['content-cycle'],
      1,
    ]);
  });

  it('knows a form by its reference, under any name, and two forms of equal content apart', () => {
    const objects = [form(100, FILL), form(110, FILL)];
    expect([
      once({ content: '/A Do /B Do', resources: '/XObject<</A 100 0 R/B 100 0 R>>' }, objects).walk.paints,
      once({ content: '/A Do /B Do', resources: '/XObject<</A 100 0 R/B 110 0 R>>' }, objects).walk.paints,
    ]).toStrictEqual([1, 2]);
  });

  it.each([
    [
      "a budget scope's",
      (document: LoadedDocument, cap: number, forms: Forms) =>
        createBudget([document], { maxProcessedBytes: cap }).run(() => walkPaints(document, 0, none, { forms }).paints),
    ],
    ["the walk's own", (document: LoadedDocument, cap: number, forms: Forms) => walkPaints(document, 0, none, { forms, maxProcessedBytes: cap }).paints],
  ])(
    'charges a skipped draw no decode of the form, so that 1,000 draws fit %s maxProcessedBytes at the limit and not one past it, where every draw does not',
    (_name, capped) => {
      const bytes = drawnBytes(1000);
      const measured = loadDocument(bytes);
      const used = createBudget([measured], {}).run(() => {
        walkPaints(measured, 0, none, { forms: 'once-per-state' });
        return currentMeter().used;
      });
      expect(capped(loadDocument(bytes), used, 'once-per-state')).toBe(1);
      expect(() => capped(loadDocument(bytes), used - 1, 'once-per-state')).toThrow(ResourceLimitError);
      expect(() => capped(loadDocument(bytes), used - 1, 'once-per-state')).toThrow(expect.objectContaining({ reason: 'max-processed-bytes' }));
      expect(() => capped(loadDocument(bytes), used, 'every-draw')).toThrow(ResourceLimitError);
      expect(() => capped(loadDocument(bytes), used, 'every-draw')).toThrow(expect.objectContaining({ reason: 'max-processed-bytes' }));
    },
  );

  it('stores nothing of a first walk that the callback ends by throwing, and walks the form again in the next walk', () => {
    const bytes = onceBytes({ content: '/F Do /F Do 0 0 1 rg /F Do', resources: '/XObject<</F 100 0 R>>' }, [form(100, FILL)]);
    const document = loadDocument(bytes);
    const failure = new Error('callback failed');
    expect(() =>
      walkPaints(
        document,
        0,
        () => {
          throw failure;
        },
        { forms: 'once-per-state' },
      ),
    ).toThrow(failure);
    expect(walkPaints(document, 0, none, { forms: 'once-per-state' }).paints).toBe(2);
  });

  it('gives the paints every draw gives when the callback reads the document through other calls during a first walk', () => {
    const bytes = onceBytes({ content: '/F Do /F Do 0 0 1 rg /F Do /F Do', resources: '/XObject<</F 100 0 R>>' }, [form(100, FILL)]);
    const colours = (forms: Forms): ReadonlyArray<string> => {
      const document = loadDocument(bytes);
      const seen: Array<string> = [];
      walkPaints(
        document,
        0,
        paint => {
          seen.push(describePaint(paint));
          walkPaints(document, 0, none, { forms });
          listColorants(document);
          return undefined;
        },
        { forms },
      );
      return [...new Set(seen)];
    };
    expect(colours('once-per-state')).toStrictEqual(colours('every-draw'));
  });

  it('walks at every draw a form whose Type 3 text paints in the colour of the text, which a later paint pairs with the text before it', () => {
    // Glyph a has no procedure, so its text paint waits for the next paint; glyph b is a d1 glyph, whose text paint in form 110 replaces the waiting one in every draw.
    const objects = [
      TYPE3('/b 101 0 R'),
      { number: 101, body: streamBody('', '1000 0 0 0 750 750 d1 0 0 750 750 re f') },
      formWith(110, '/Font<</T3 100 0 R>>', 'BT /T3 10 Tf 1 0 0 rg (b) Tj ET'),
    ];
    const page = { content: '/T3 10 Tf /F Do BT (a) Tj ET /F Do', resources: '/XObject<</F 110 0 R>>/Font<</T3 100 0 R>>' };
    expect([walk(page, objects).paints.map(paint => describePaint(paint)), once(page, objects).paints.map(paint => describePaint(paint))]).toStrictEqual([
      ['fill DeviceRGB 1 0 0', 'fill DeviceRGB 1 0 0'],
      ['fill DeviceRGB 1 0 0', 'fill DeviceRGB 1 0 0'],
    ]);
  });

  it('walks at every draw a form set with an array, which the caller can change during the walk without an edit', () => {
    const document = loadDocument(
      textPdfBytes({ pages: [{ content: '/Fm1 Do /Fm1 Do /Fm1 Do', resources: '/XObject<</Fm1 110 0 R>>' }], objects: [form(110, FILL)] }),
    );
    const placed = document.get(pdfReference(110, 0));
    if (placed.kind !== 'stream') {
      throw new Error('object 110 is not a stream');
    }
    const data = latin1Bytes(`0.25 g ${FILL}`);
    document.set(pdfReference(110, 0), { kind: 'stream', dictionary: placed.dictionary, data });
    const greys: Array<ReadonlyArray<number> | undefined> = [];
    const result = walkPaints(
      document,
      0,
      paint => {
        greys.push(paint.mark === 'colour' ? paint.colour.components : undefined);
        if (greys.length === 1) {
          data.set(latin1Bytes(`0.75 g ${FILL}`));
        }
        return undefined;
      },
      { forms: 'once-per-state' },
    );
    // A draw of a form an edit set has no state to keep, so it is neither skipped nor past the bounds.
    expect([greys, result.formReuse]).toStrictEqual([[[0.25], [0.75], [0.75]], { skipped: 0, pastBounds: 0 }]);
  });

  // Form 110 reaches object 111 as the case names; object 111 is set with an array the callback changes at the first paint, from a grey of 0.25 to one of 0.75.
  it.each([
    ['draws a form', [formWith(110, '/XObject<</G 111 0 R>>', '/G Do'), form(111, '')], `0.25 g ${FILL}`, `0.75 g ${FILL}`],
    [
      'paints a tiling pattern whose cell is',
      [
        formWith(110, '/Pattern<</P 111 0 R>>', `/Pattern cs /P scn ${FILL}`),
        { number: 111, body: streamBody('/Type/Pattern/PatternType 1/PaintType 1/TilingType 1/BBox[0 0 5 5]/XStep 5/YStep 5/Resources<<>>', '') },
      ],
      `0.25 g ${FILL}`,
      `0.75 g ${FILL}`,
    ],
    [
      'shows a Type 3 glyph whose procedure is',
      [formWith(110, '/Font<</T3 100 0 R>>', 'BT /T3 10 Tf (a) Tj ET'), TYPE3('/a 111 0 R'), { number: 111, body: streamBody('', '') }],
      `0 0 d0 0.25 g ${FILL}`,
      `0 0 d0 0.75 g ${FILL}`,
    ],
    [
      'paints in an Indexed space whose lookup is',
      [formWith(110, '/ColorSpace<</I[/Indexed/DeviceGray 0 111 0 R]>>', `/I cs 0 sc ${FILL}`), form(111, '')],
      '\u0040',
      '\u00BF',
    ],
  ] as const)(
    'walks at every draw a form whose run %s a stream set with an array, which the caller can change during the walk without an edit',
    (_name, objects, before, after) => {
      const greys = (forms: Forms): ReadonlyArray<ReadonlyArray<number> | undefined> => {
        const document = loadDocument(textPdfBytes({ pages: [{ content: '/F Do /F Do /F Do', resources: '/XObject<</F 110 0 R>>' }], objects }));
        const placed = document.get(pdfReference(111, 0));
        if (placed.kind !== 'stream') {
          throw new Error('object 111 is not a stream');
        }
        const data = latin1Bytes(before);
        document.set(pdfReference(111, 0), { kind: 'stream', dictionary: placed.dictionary, data });
        const seen: Array<ReadonlyArray<number> | undefined> = [];
        walkPaints(
          document,
          0,
          paint => {
            if (paint.mark === 'colour') {
              seen.push(paint.colour.components.map(component => Math.round(component * 4) / 4));
            }
            if (seen.length === 1) {
              data.set(latin1Bytes(after));
            }
            return undefined;
          },
          { forms },
        );
        return seen;
      };
      expect(greys('once-per-state')).toStrictEqual(greys('every-draw'));
      expect(greys('every-draw')).toStrictEqual([[0.25], [0.75], [0.75]]);
    },
  );

  // Glyph a of font 100 draws form 110 in a d1 procedure, so the form's paint is in the colour of the text: the fill colour, and where the text is stroked, the stroke colour too. Text shows the glyph twice with the colour named in an Indexed space whose lookup, object 112, is set with an array of a grey of 1, which the callback changes to a grey of 0 at the first paint without an edit.
  it.each([
    [
      'the stroke colour of stroked text, set beside a fill of grey 1',
      '1 g /I CS 0 SC BT /T 10 Tf 1 Tr (a) Tj ET /I CS 0 SC BT (a) Tj ET',
      FILL,
      ['fill DeviceGray 1', 'fill unknown type3-stroke-colour'],
    ],
    [
      'the fill colour, for a form that strokes',
      '/I cs 0 sc BT /T 10 Tf (a) Tj ET /I cs 0 sc BT (a) Tj ET',
      '0 0 10 10 re S',
      ['stroke DeviceGray 1', 'stroke DeviceGray 0'],
    ],
  ] as const)(
    'walks at every draw a form in a d1 glyph procedure whose paint reads a lookup set with an array through %s',
    (_name, content, painted, expected) => {
      const paints = (forms: Forms): ReadonlyArray<string> => {
        const document = loadDocument(
          textPdfBytes({
            pages: [{ content, resources: '/ColorSpace<</I[/Indexed/DeviceGray 0 112 0 R]>>/Font<</T 100 0 R>>' }],
            objects: [
              {
                number: 100,
                body: '<</Type/Font/Subtype/Type3/FontBBox[0 0 1000 1000]/FontMatrix[0.001 0 0 0.001 0 0]/CharProcs<</a 101 0 R>>/Encoding<</Differences[97/a]>>/FirstChar 97/LastChar 97/Widths[1000]/Resources<</XObject<</F 110 0 R>>>>>>',
              },
              { number: 101, body: streamBody('', '1000 0 0 0 750 750 d1 /F Do') },
              form(110, painted),
              { number: 112, body: streamBody('', '\u0000') },
            ],
          }),
        );
        const lookup = document.get(pdfReference(112, 0));
        if (lookup.kind !== 'stream') {
          throw new Error('object 112 is not a stream');
        }
        const data = Uint8Array.of(255);
        document.set(pdfReference(112, 0), { kind: 'stream', dictionary: lookup.dictionary, data });
        const seen: Array<string> = [];
        walkPaints(
          document,
          0,
          paint => {
            seen.push(describePaint(paint));
            data[0] = 0;
            return undefined;
          },
          { forms },
        );
        return seen;
      };
      expect(paints('once-per-state')).toStrictEqual(paints('every-draw'));
      expect(paints('every-draw')).toStrictEqual(expected);
    },
  );

  it('skips a draw of a form that only fills outside a d1 glyph procedure, whatever lookup an edit set the stroke colour reads', () => {
    // The stroke colour is in an Indexed space whose lookup, object 112, an edit sets; form 110 only fills, so no paint of it reads the stroke colour, and its second draw is skipped.
    const document = loadDocument(
      textPdfBytes({
        pages: [{ content: '/I CS 0 SC /F Do /F Do', resources: '/ColorSpace<</I[/Indexed/DeviceGray 0 112 0 R]>>/XObject<</F 110 0 R>>' }],
        objects: [form(110, FILL), { number: 112, body: streamBody('', '\u0000') }],
      }),
    );
    document.set(pdfReference(112, 0), document.get(pdfReference(112, 0)));
    const walked = walkPaints(document, 0, none, { forms: 'once-per-state' });
    expect([walked.paints, walked.formReuse]).toStrictEqual([1, { skipped: 1, pastBounds: 0 }]);
  });

  it('walks at every draw a form whose paint is in a spot space whose tint transform is a stream set with an array, which a transform built again past the bound on kept transforms reads', () => {
    // Form 110 paints in Gold, whose transform, object 120, gives 0.25 and is set with an array that the callback changes at the first paint to give 0.75, and then in Silver; under a maxDecodedBytes of 4,096 the walk keeps only the transform used last, so it builds Gold's again at each draw.
    const bytes = textPdfBytes({
      pages: [{ content: '/F Do /F Do /F Do', resources: '/XObject<</F 110 0 R>>' }],
      objects: [
        formWith(110, '/ColorSpace<</A 121 0 R/B 122 0 R>>', `/A cs 0.5 scn ${FILL} /B cs 0.5 scn ${FILL}`),
        { number: 120, body: streamBody('/FunctionType 4/Domain[0 1]/Range[0 1]', '{ pop 0.25 }') },
        { number: 121, body: '[/Separation/Gold/DeviceGray 120 0 R]' },
        { number: 122, body: '[/Separation/Silver/DeviceGray<</FunctionType 2/Domain[0 1]/C0[0]/C1[1]/N 1>>]' },
      ],
    });
    const golds = (forms: Forms): ReadonlyArray<ReadonlyArray<number> | undefined> => {
      const document = loadDocument(bytes, { maxDecodedBytes: 4096 });
      const transform = document.get(pdfReference(120, 0));
      if (transform.kind !== 'stream') {
        throw new Error('object 120 is not a stream');
      }
      const data = latin1Bytes('{ pop 0.25 }');
      document.set(pdfReference(120, 0), { kind: 'stream', dictionary: transform.dictionary, data });
      const seen: Array<ReadonlyArray<number> | undefined> = [];
      walkPaints(
        document,
        0,
        paint => {
          if (paint.mark === 'colour' && paint.colour.space.family === 'Separation' && paint.colour.space.colorant === 'Gold') {
            seen.push(paint.colour.alternate?.components);
          }
          data.set(latin1Bytes('{ pop 0.75 }'));
          return undefined;
        },
        { forms },
      );
      return seen;
    };
    expect(golds('once-per-state')).toStrictEqual(golds('every-draw'));
    expect(golds('every-draw')).toStrictEqual([[0.25], [0.75], [0.75]]);
  });

  it('warns of nothing every draw does not where the colour space of an image names a missing object as its family and a stream an edit set as its fourth entry', () => {
    // Object 999 is not in the file, and no renderer reads it to paint the image; counting a read of object 111, which an edit sets, reads the fourth entry alone.
    const bytes = textPdfBytes({
      pages: [{ content: '/I Do', resources: '/XObject<</I 110 0 R>>' }],
      objects: [
        { number: 110, body: streamBody('/Type/XObject/Subtype/Image/Width 1/Height 1/BitsPerComponent 8/ColorSpace[999 0 R/DeviceGray 0 111 0 R]', '\u0000') },
        { number: 111, body: streamBody('', '\u0000') },
      ],
    });
    const walked = (forms: Forms): readonly [ReadonlyArray<string>, boolean, ReadonlyArray<string>] => {
      const document = loadDocument(bytes);
      document.set(pdfReference(111, 0), document.get(pdfReference(111, 0)));
      const seen: Array<string> = [];
      const result = walkPaints(
        document,
        0,
        paint => {
          seen.push(describePaint(paint));
          return undefined;
        },
        { forms },
      );
      return [seen, result.complete, result.warnings.map(warning => warning.code)];
    };
    expect(walked('once-per-state')).toStrictEqual(walked('every-draw'));
    expect(walked('every-draw')).toStrictEqual([['image unknown image-samples'], true, []]);
  });

  it('walks a draw that a skip would leave Type 3 text of a missing glyph waiting through, where its paints end the wait', () => {
    // Form 111 shows a glyph without a procedure at alpha 0.5, which waits for a paint of its procedure; the second draw of form 110 ends the wait, and form 113, drawn deeper through 112, shows another.
    const page = { content: '/F Do /H Do /F Do /K Do', resources: '/XObject<</F 110 0 R/H 111 0 R/K 112 0 R>>' };
    const objects = [
      TYPE3(''),
      form(110, FILL),
      formWith(111, '/Font<</T3 100 0 R>>/ExtGState<</A<</ca 0.5>>>>', '/A gs BT /T3 10 Tf (a) Tj ET'),
      formWith(112, '/XObject<</L 113 0 R>>', '/L Do'),
      formWith(113, '/Font<</T3 100 0 R>>', 'BT /T3 10 Tf (a) Tj ET'),
    ];
    expect(once(page, objects).paints.map(paint => summary(paint))).toStrictEqual(walk(page, objects).paints.map(paint => summary(paint)));
    expect(once(page, objects).paints.map(paint => summary(paint))).toStrictEqual([
      'fill DeviceGray 0 alpha 1',
      'text-fill unknown colour-unresolved alpha 0.5',
      'fill DeviceGray 0 alpha 1',
      'text-fill unknown colour-unresolved alpha 1',
    ]);
    // The second draw of form 110 is walked again in a state already kept, which counts as neither skipped nor past the bounds.
    expect(once(page, objects).walk.formReuse).toStrictEqual({ skipped: 0, pastBounds: 0 });
  });

  // Form 105 shows glyph b, which has no procedure, so its text paint waits for the next paint at its depth or shallower: the first paint of the second draw of form 100, which then selects colour space 101. With `edit`, the callback replaces space 101, SpotA, with space 103, SpotB, at that text paint.
  it.each([
    ['an edit', 'the default cache', true, {}],
    ['an edit', 'no cache of parsed objects', true, { parsedObjectCacheBytes: 0 }],
    ['no edit', 'the default cache', false, {}],
    ['no edit', 'no cache of parsed objects', false, { parsedObjectCacheBytes: 0 }],
  ] as const)(
    'walks a repeated draw whose first paint ends a wait, so that %s from the callback at the waiting paint reaches the rest of the draw as in every draw, with %s',
    (_edit, _cache, edit, load) => {
      const bytes = onceBytes({ content: '/T 10 Tf /F Do /A Do /F Do', resources: '/XObject<</F 100 0 R/A 105 0 R>>/Font<</T 102 0 R>>' }, [
        formWith(100, '/ColorSpace<</C 101 0 R>>', `${FILL} /C cs 1 scn 0 0 5 5 re f`),
        { number: 101, body: SPOT('SpotA') },
        { ...TYPE3('/a 104 0 R'), number: 102 },
        { number: 103, body: SPOT('SpotB') },
        { number: 104, body: streamBody('', '1000 0 d0 0 0 1 1 re f') },
        formWith(105, '/Font<</T 102 0 R>>', 'BT (b) Tj ET'),
      ]);
      const paints = (forms: Forms): ReadonlyArray<string> => {
        const document = loadDocument(bytes, load);
        const seen: Array<string> = [];
        walkPaints(
          document,
          0,
          paint => {
            seen.push(describePaint(paint));
            if (edit && paint.operation === 'text-fill') {
              document.set(pdfReference(101, 0), document.get(pdfReference(103, 0)));
            }
            return undefined;
          },
          { forms },
        );
        return seen;
      };
      const expected = [
        'fill DeviceGray 0',
        'fill Separation(SpotA) 1 -> DeviceGray 0',
        'text-fill unknown colour-unresolved',
        'fill DeviceGray 0',
        `fill Separation(${edit ? 'SpotB' : 'SpotA'}) 1 -> DeviceGray 0`,
      ];
      expect([paints('every-draw'), paints('once-per-state')]).toStrictEqual([expected, expected]);
    },
  );

  it('walks again an outer form whose first walk skipped an inner draw that would end a wait, as the inner draw is walked', () => {
    // Form 101 sets its own colour and draws form 110, so that its draws under red and under blue differ while the draws of form 110 inside them do not, and the one under blue skips it. Form 111 has form 112 leave text of a glyph without a procedure waiting three streams deep at alpha 0.5, which the third draw of form 101 ends; through 113 and 114, form 112 then leaves text waiting four streams deep, which would replace the waiting text at alpha 0.5.
    const page = { content: '1 0 0 rg /O Do 0 0 1 rg /O Do /H Do /O Do /D Do', resources: '/XObject<</O 101 0 R/H 111 0 R/D 113 0 R>>' };
    const objects = [
      TYPE3(''),
      form(110, FILL),
      formWith(101, '/XObject<</G 110 0 R>>', '0 g /G Do'),
      formWith(111, '/XObject<</K 112 0 R>>/ExtGState<</A<</ca 0.5>>>>', '/A gs /K Do'),
      formWith(112, '/Font<</T3 100 0 R>>', 'BT /T3 10 Tf (a) Tj ET'),
      formWith(113, '/XObject<</E 114 0 R>>', '/E Do'),
      formWith(114, '/XObject<</K 112 0 R>>', '/K Do'),
    ];
    expect(new Set(once(page, objects).paints.map(paint => summary(paint)))).toStrictEqual(new Set(walk(page, objects).paints.map(paint => summary(paint))));
    expect(once(page, objects).paints.map(paint => summary(paint))).toStrictEqual([
      'fill DeviceGray 0 alpha 1',
      'text-fill unknown colour-unresolved alpha 0.5',
      'fill DeviceGray 0 alpha 1',
      'text-fill unknown colour-unresolved alpha 1',
    ]);
  });

  it('stores nothing of a first walk refused in the middle of a form, and gives the paints every draw gives when the page is walked after the refusal or around it', () => {
    // Form 100 fills twice, so that maxOperations 3 refuses its first walk at its rg operator, between its two paints.
    const bytes = onceBytes({ content: '/F Do /F Do 0 0 1 rg /F Do', resources: '/XObject<</F 100 0 R>>' }, [form(100, `${FILL} 1 0 0 rg ${FILL}`)]);
    // The page walked again in the document after the refused walk, and walked by a call whose callback starts the refused walk at its first paint.
    const after = (forms: Forms): ReadonlyArray<ReadonlyArray<string>> => {
      const document = loadDocument(bytes);
      return [paintsUntilRefused(document, { forms, maxOperations: 3 }), paintsUntilRefused(document, { forms })];
    };
    const around = (forms: Forms): ReadonlyArray<ReadonlyArray<string>> => {
      const document = loadDocument(bytes);
      const inner: Array<ReadonlyArray<string>> = [];
      const seen: Array<string> = [];
      walkPaints(
        document,
        0,
        paint => {
          seen.push(describePaint(paint));
          if (seen.length === 1) {
            inner.push(paintsUntilRefused(document, { forms, maxOperations: 3 }));
          }
          return undefined;
        },
        { forms },
      );
      return [...inner, seen];
    };
    const refused = ['fill DeviceGray 0', 'max-operations'];
    const every = ['fill DeviceGray 0', 'fill DeviceRGB 1 0 0', 'fill DeviceGray 0', 'fill DeviceRGB 1 0 0', 'fill DeviceRGB 0 0 1', 'fill DeviceRGB 1 0 0'];
    const skipped = ['fill DeviceGray 0', 'fill DeviceRGB 1 0 0', 'fill DeviceRGB 0 0 1', 'fill DeviceRGB 1 0 0'];
    expect([after('every-draw'), after('once-per-state'), around('every-draw'), around('once-per-state')]).toStrictEqual([
      [refused, every],
      [refused, skipped],
      [refused, every],
      [refused, skipped],
    ]);
  });

  it('stores nothing of a first walk whose callback throws an error the walk reads as unreadable content, and walks the next draw', () => {
    // The callback throws a ParseError at the first paint, which ends the first draw of form 100 with content-unreadable; the second draw paints both fills.
    const bytes = onceBytes({ content: '/F Do /F Do', resources: '/XObject<</F 100 0 R>>' }, [form(100, `${FILL} 1 0 0 rg ${FILL}`)]);
    const paints = (forms: Forms): ReadonlyArray<string> => {
      const seen: Array<string> = [];
      const result = walkPaints(
        loadDocument(bytes),
        0,
        paint => {
          seen.push(describePaint(paint));
          if (seen.length === 1) {
            throw new ParseError('the callback failed', 0);
          }
          return undefined;
        },
        { forms },
      );
      return [...seen, ...result.warnings.map(warning => warning.code)];
    };
    const expected = ['fill DeviceGray 0', 'fill DeviceGray 0', 'fill DeviceRGB 1 0 0', 'content-unreadable'];
    expect([paints('every-draw'), paints('once-per-state')]).toStrictEqual([expected, expected]);
  });

  // Form 100 selects Type 0 font 120, whose UniJIS-UCS2-H encoding only the provider supplies; the provider throws a ParseError at its first call and supplies a one-range CMap afterwards.
  it.each([
    ['the default cache', {}],
    ['no cache of parsed objects', { parsedObjectCacheBytes: 0 }],
  ] as const)('stores nothing of a first walk whose font load the cmapProvider failed, and walks the next draw, with %s', (_cache, load) => {
    const bytes = onceBytes({ content: '/F Do /F Do', resources: '/XObject<</F 100 0 R>>' }, [
      formWith(100, '/Font<</C0 120 0 R>>', 'BT /C0 10 Tf <00410042> Tj ET'),
      { number: 120, body: '<</Type/Font/Subtype/Type0/BaseFont/X/Encoding/UniJIS-UCS2-H/DescendantFonts[121 0 R]>>' },
      { number: 121, body: '<</Type/Font/Subtype/CIDFontType0/BaseFont/X/CIDSystemInfo<</Registry(Adobe)/Ordering(Japan1)/Supplement 6>>/DW 1000>>' },
    ]);
    const cmap = latin1Bytes(
      '/CIDInit /ProcSet findresource begin 12 dict begin begincmap /CMapName /UniJIS-UCS2-H def /CIDSystemInfo 3 dict dup begin /Registry (Adobe) def /Ordering (Japan1) def /Supplement 6 def end def 1 begincodespacerange <0000> <FFFF> endcodespacerange 1 begincidrange <0000> <FFFF> 0 endcidrange endcmap CMapName currentdict /CMap defineresource pop end end',
    );
    const walked = (forms: Forms): ReadonlyArray<string> => {
      let calls = 0;
      const cmapProvider = {
        cmap: (name: string): Uint8Array | undefined => {
          if (++calls === 1) {
            throw new ParseError('the provider failed', 0);
          }
          return name === 'UniJIS-UCS2-H' ? cmap : undefined;
        },
      };
      const seen: Array<string> = [];
      const result = walkPaints(
        loadDocument(bytes, load),
        0,
        paint => {
          seen.push(describePaint(paint));
          return undefined;
        },
        { forms, cmapProvider },
      );
      return [...seen, ...new Set(result.warnings.map(warning => warning.code))];
    };
    const expected = ['text-fill DeviceGray 0', 'font-unreadable', 'resource-missing', 'cmap-unavailable'];
    expect([walked('every-draw'), walked('once-per-state')]).toStrictEqual([expected, expected]);
  });

  it('caps the walk by the maxProcessedBytes of options that are a function, as of a plain object', () => {
    const exhausted: unknown = expect.objectContaining({ reason: 'max-processed-bytes' });
    for (const options of [{ maxProcessedBytes: 0 }, Object.assign((): undefined => undefined, { maxProcessedBytes: 0 })]) {
      const walk = () => walkPaints(twoFills(), 0, none, options);
      expect(walk).toThrow(ResourceLimitError);
      expect(walk).toThrow(exhausted);
    }
  });

  it('shows a page index that is not a page the same way when walking paints and when listing colorants', () => {
    const loaded = twoFills();
    const walked = refusalMessage(() => {
      walkPaints(loaded, 7, none);
    });
    const listed = refusalMessage(() => {
      listColorants(loaded, { pages: [7] });
    });
    expect([walked, listed]).toStrictEqual(['page index 7 is not a page of this document, which has 1', walked]);
  });

  it('refuses a forms mode outside its type', () => {
    expect(() => walkPaints(twoFills(), 0, none, Object.fromEntries([['forms', 'once']]))).toThrow(InvalidArgumentError);
  });

  // Neither a bigint nor an array that contains itself can be written as JSON.
  const circular: Array<unknown> = [];
  circular.push(circular);
  it.each([
    ['forms', 10n],
    ['forms', circular],
    ['optionalContent', 10n],
    ['optionalContent', circular],
  ])('refuses %s %s, which JSON cannot show, with InvalidArgumentError', (option, value) => {
    expect(() => walkPaints(twoFills(), 0, none, Object.fromEntries([[option, value]]))).toThrow(InvalidArgumentError);
  });
});

describe('properties', () => {
  // Forms 110 to 113 paint in the colour they inherit, set their own colour and draw form 110 in a graphics state of their own, draw themselves, and draw form 111 in hidden marked content inside a transparency group; form 115 shows Type 3 text whose d0 glyph draws form 110, and the uncoloured pattern 116 draws form 110 in its cell.
  const objects: ReadonlyArray<TestObject> = [
    form(110, FILL),
    formWith(111, '/XObject<</A 110 0 R>>/ExtGState<</H<</ca 0>>>>', `0 1 0 rg ${FILL} q /H gs /A Do Q /A Do`),
    formWith(112, '/XObject<</A 110 0 R/C 112 0 R>>', '/A Do 0.5 g /C Do'),
    formWith(113, `/XObject<</B 111 0 R>>${PROPERTIES}`, '/OC /Off BDC /B Do EMC /B Do', '/Group<</S/Transparency>>'),
    TYPE3('/a 114 0 R'),
    { number: 114, body: streamBody('/Resources<</XObject<</A 110 0 R>>>>', '1000 0 d0 /A Do') },
    formWith(115, '/XObject<</A 110 0 R>>/Font<</T3 100 0 R>>', 'BT /T3 10 Tf (ab) Tj ET /A Do'),
    { number: 116, body: streamBody('/PatternType 1/PaintType 2/TilingType 1/BBox[0 0 5 5]/XStep 5/YStep 5/Resources<</XObject<</A 110 0 R>>>>', '/A Do') },
  ];
  const resources = `/XObject<</A 110 0 R/B 111 0 R/C 112 0 R/D 113 0 R/E 115 0 R>>/ExtGState<</H<</ca 0>>/M<</BM/Multiply>>/T<</TR<</FunctionType 2/Domain[0 1]/C0[1]/C1[0]/N 1>>>>>>${PROPERTIES}/Font<</T3 100 0 R>>/ColorSpace<</P0[/Pattern/DeviceRGB]/S${SPOT('Spot')}>>/Pattern<</U 116 0 R>>`;
  const operation = fc.constantFrom(
    '/A Do',
    '/B Do',
    '/C Do',
    '/D Do',
    '/E Do',
    '1 0 0 rg',
    '0 0 1 rg',
    '0.5 g',
    '/S cs 0.5 sc',
    '/H gs',
    '/M gs',
    '/T gs',
    'q',
    'Q',
    '2 0 0 2 5 5 cm',
    '/OC /Off BDC',
    'EMC',
    'BT /T3 10 Tf (a) Tj ET',
    `/P0 cs 0 1 0 /U scn ${FILL}`,
  );

  it('gives the judgement every draw gives on pages that draw forms in changing states', async () => {
    await fc.assert(
      fc.property(fc.array(operation, { maxLength: 24 }), operations => {
        const bytes = textPdfBytes({ pages: [{ content: operations.join(' '), resources }], objects: [...GROUPS, ...objects], catalog: CATALOG });
        expect(judged(walkOnce(bytes, { forms: 'once-per-state' }))).toStrictEqual(judged(walkOnce(bytes, {})));
      }),
    );
  });
});

const spacesFor = (content: string, resources: string, objects?: ReadonlyArray<TestObject>): ReadonlyArray<PaintColour['space'] | undefined> =>
  walk({ content, resources }, objects).paints.map(paint => (paint.mark === 'none' ? undefined : paint.colour?.space));

describe('paint colorant names', () => {
  it('reports Separation text only for well-formed UTF-8 names and always gives their original bytes', () => {
    const names = ['Ink', '#E7#99#BD', '#A0White', '#E9', '#C3#A9', '#C2#A0White', '#F0#9F#98', '#ED#A0#80'];
    const definitions = names.map((name, index) => `/S${String(index)}${SPOT(name)}`).join('');
    const content = names.map((_, index) => `/S${String(index)} cs 0.5 scn ${FILL}`).join(' ');
    const spaces = spacesFor(content, `/ColorSpace<<${definitions}>>`);
    const expected = [
      { family: 'Separation', colorant: 'Ink', colorantBytes: Uint8Array.of(0x49, 0x6e, 0x6b) },
      { family: 'Separation', colorant: '白', colorantBytes: Uint8Array.of(0xe7, 0x99, 0xbd) },
      { family: 'Separation', colorant: undefined, colorantBytes: Uint8Array.of(0xa0, 0x57, 0x68, 0x69, 0x74, 0x65) },
      { family: 'Separation', colorant: undefined, colorantBytes: Uint8Array.of(0xe9) },
      { family: 'Separation', colorant: 'é', colorantBytes: Uint8Array.of(0xc3, 0xa9) },
      { family: 'Separation', colorant: '\u00a0White', colorantBytes: Uint8Array.of(0xc2, 0xa0, 0x57, 0x68, 0x69, 0x74, 0x65) },
      { family: 'Separation', colorant: undefined, colorantBytes: Uint8Array.of(0xf0, 0x9f, 0x98) },
      { family: 'Separation', colorant: undefined, colorantBytes: Uint8Array.of(0xed, 0xa0, 0x80) },
    ];
    expect(spaces).toStrictEqual(expected);
    for (const space of spaces) {
      if (space?.family === 'Separation') {
        space.colorantBytes.fill(0);
      }
    }
    expect(spaces).toStrictEqual(expected);
  });

  it('keeps DeviceN text and original bytes aligned when a component name has invalid UTF-8', () => {
    const content = `/A cs 0.8 0.4 scn ${FILL} /B cs 0.4 0.8 scn ${FILL}`;
    const resources = '/ColorSpace<</A[/DeviceN[/#E9/#C3#A9]/DeviceGray 100 0 R]/B[/DeviceN[/#C3#A9/#E9]/DeviceGray 100 0 R]>>';
    const spaces = spacesFor(content, resources, [{ number: 100, body: streamBody('/FunctionType 4/Domain[0 1 0 1]/Range[0 1]', '{ pop }') }]);
    const invalid = Uint8Array.of(0xe9);
    const valid = Uint8Array.of(0xc3, 0xa9);
    const expected = [
      { family: 'DeviceN', colorants: [undefined, 'é'], colorantBytes: [invalid, valid] },
      { family: 'DeviceN', colorants: ['é', undefined], colorantBytes: [valid, invalid] },
    ];
    expect(spaces).toStrictEqual(expected);
    for (const space of spaces) {
      if (space?.family === 'DeviceN') {
        for (const bytes of space.colorantBytes) {
          bytes.fill(0);
        }
      }
    }
    expect(spaces).toStrictEqual(expected);
  });

  describe('properties', () => {
    it('reports text exactly for names whose original bytes round trip through UTF-8', async () => {
      const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
      const encoder = new TextEncoder();
      await fc.assert(
        fc.property(fc.array(fc.integer({ min: 1, max: 255 }), { maxLength: 127 }), values => {
          const bytes = Uint8Array.from(values);
          const name = values.map(byte => `#${byte.toString(16).padStart(2, '0')}`).join('');
          const spaces = spacesFor(`/S cs 0.5 scn ${FILL}`, `/ColorSpace<</S${SPOT(name)}>>`);
          let text: string | undefined;
          try {
            text = decoder.decode(bytes);
          } catch {
            text = undefined;
          }
          expect(spaces).toStrictEqual([{ family: 'Separation', colorant: text, colorantBytes: bytes }]);
          const [space] = spaces;
          const colorant = space?.family === 'Separation' ? space.colorant : undefined;
          expect(colorant === undefined ? undefined : encoder.encode(colorant)).toStrictEqual(text === undefined ? undefined : bytes);
        }),
      );
    });
  });

  it('round trips a Separation name with an initial U+FEFF and a number sign', () => {
    const name = '\ufeff箔#é';
    const document = createDocument();
    const spot = document.separation({ name, alternate: gray(0.2) });
    const page = document.addPage({ mediaBox: rect(pt(0), pt(0), pt(40), pt(40)) });
    page.draw(content => {
      content.fillColor(spot, 0.75);
      content.path(path => path.rect(5, 5, 20, 20));
      content.fill('nonzero');
    });
    const spaces: Array<PaintColour['space'] | undefined> = [];
    walkPaints(loadDocument(document.save().toBytes()), 0, paint => {
      spaces.push(paint.mark === 'none' ? undefined : paint.colour?.space);
    });
    expect(spaces).toStrictEqual([
      { family: 'Separation', colorant: name, colorantBytes: Uint8Array.of(0xef, 0xbb, 0xbf, 0xe7, 0xae, 0x94, 0x23, 0xc3, 0xa9) },
    ]);
  });
});

describe('arrays of a length their entry does not allow', () => {
  // The last item of each array names an object that cannot be read, so reading the item gives a warning.
  it.each([
    ['the Range of an ICCBased space', '/S cs 0 0 5 5 re f', { number: 100, body: streamBody('/N 1/Range[0 1 101 0 R]', 'x') }, ['fill ICCBased 0']],
    ['the Range of a Lab space', '/L cs 0 0 5 5 re f', { number: 100, body: 'null' }, ['fill Lab 0 0 0']],
    ['the Matrix of a form', '/F Do', form(100, '0 0 5 5 re f', '/Matrix[1 0 0 1 0 0 101 0 R]'), ['fill DeviceGray 0']],
  ] as const)('reads no item of %s one item too long', (_, content, object, paints) => {
    const resources = '/ColorSpace<</S[/ICCBased 100 0 R]/L[/Lab<</WhitePoint[1 1 1]/Range[0 1 0 1 101 0 R]>>]>>/XObject<</F 100 0 R>>';
    const result = walk({ content, resources }, [object, { number: 101, body: '[' }]);
    expect([result.paints.map(paint => describePaint(paint)), result.walk.warnings]).toStrictEqual([paints, []]);
  });
});

describe('names past the 128 a content stream shares arrays for', () => {
  // `before` distinct names, then a 100-byte ColorSpace name and a 100-byte Font name each used twice: at 127 the names are the 128th and 129th distinct names of the stream, at 128 both are past the 128.
  const COLOUR = `S${'c'.repeat(99)}`;
  const FONT = `F${'f'.repeat(99)}`;
  const page = (before: number): Uint8Array => {
    const names = Array.from({ length: before }, (_, index) => `/P${String(index)} MP`).join(' ');
    const shows = (text: string, tint: string): string => `/${COLOUR} cs ${tint} sc BT /${FONT} 10 Tf (${text}) Tj ET 0 0 5 5 re f`;
    return textPdfBytes({
      pages: [
        { content: `${names} ${shows('A', '0.7')} ${shows('B', '0.4')}`, resources: `/ColorSpace<</${COLOUR} ${SPOT('Spot')}>>/Font<</${FONT} 100 0 R>>` },
      ],
      objects: [{ number: 100, body: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>' }],
    });
  };
  const inspected = (before: number) => {
    const bytes = page(before);
    const paints: Array<string> = [];
    walkPaints(loadDocument(bytes), 0, paint => {
      paints.push(describePaint(paint));
    });
    return {
      text: extractText(loadDocument(bytes), 0)
        .glyphs.map(glyph => glyph.text)
        .join(''),
      paints,
      colorants: listColorants(loadDocument(bytes)).map(({ colorants }) => colorants.map(({ name }) => latin1Text(name))),
      fonts: listFonts(loadDocument(bytes)).fonts.map(({ name, shownOn }) => [name === undefined ? undefined : latin1Text(name), shownOn]),
    };
  };

  it.each([127, 128])('reads the same text, paints, colorants and fonts after %i distinct names', before => {
    expect(inspected(before)).toStrictEqual({
      text: 'AB',
      paints: [
        'text-fill Separation(Spot) 0.7 -> DeviceGray 0.3',
        'fill Separation(Spot) 0.7 -> DeviceGray 0.3',
        'text-fill Separation(Spot) 0.4 -> DeviceGray 0.6',
        'fill Separation(Spot) 0.4 -> DeviceGray 0.6',
      ],
      colorants: [['Spot']],
      fonts: [['Helvetica', [0]]],
    });
  });
});

// A Type 3 font whose glyph A runs procedure `procedure` and advances `width` units, with `resources` written after its other entries.
const type3Font = (procedure: number, width: number, resources = ''): string =>
  `<</Type/Font/Subtype/Type3/FontBBox[0 0 1000 1000]/FontMatrix[0.001 0 0 0.001 0 0]/CharProcs<</a ${String(procedure)} 0 R>>/Encoding<</Differences[65/a]>>/FirstChar 65/LastChar 65/Widths[${String(width)}]${resources}>>`;

// Procedure 61 fills a green box and advances 500 units, procedure 62 a red one and 800.
const NESTED_PROCEDURES: ReadonlyArray<TestObject> = [
  { number: 61, body: streamBody('', '500 0 d0 0 1 0 rg 0 0 100 100 re f') },
  { number: 62, body: streamBody('', '800 0 d0 1 0 0 rg 0 0 100 100 re f') },
];

// A blue fill that separates the segments of a walk.
const MARKER = '0 0 1 rg 0 0 1 1 re f';

// The paints of each segment between blue fills, each as its colour, the glyph procedures it is in and its x offset; `edit` is made at the first blue fill (`during`), before the call (`before`) or not at all (`none`).
const segmentsOf = (bytes: Uint8Array, forms: Forms, edit: (document: LoadedDocument) => void, when: 'during' | 'before' | 'none'): Array<Array<string>> => {
  const document = loadDocument(bytes);
  if (when === 'before') {
    edit(document);
  }
  let pending = when === 'during';
  const segments: Array<Array<string>> = [[]];
  walkPaints(
    document,
    0,
    paint => {
      const described = describePaint(paint);
      if (described === 'fill DeviceRGB 0 0 1') {
        segments.push([]);
        if (pending) {
          pending = false;
          edit(document);
        }
      } else {
        const procedures = paint.sources.flatMap(source => (source.kind === 'type3-glyph' ? [String(source.objectNumber)] : []));
        segments.at(-1)?.push(`${described} ${procedures.join('>')} @${String(Math.round(paint.transform?.[4] ?? Number.NaN))}`);
      }
      return undefined;
    },
    { forms },
  );
  return segments;
};

// The segments of a walk with the edit made during the call, and those a segment drawn with a font as read before the edit (`old`) or after it (`edited`) paints when the walk reads the unedited or the edited document.
const editedSegments = (bytes: Uint8Array, forms: Forms, edit: (document: LoadedDocument) => void, drawnWith: ReadonlyArray<'old' | 'edited'>) => {
  const original = segmentsOf(bytes, forms, edit, 'none');
  const fresh = segmentsOf(bytes, forms, edit, 'before');
  return { during: segmentsOf(bytes, forms, edit, 'during'), expected: drawnWith.map((font, index) => (font === 'old' ? original : fresh)[index] ?? []) };
};

// An edit that sets object `target` to the value of object `source`.
const replaceWith =
  (target: number, source: number) =>
  (document: LoadedDocument): void => {
    document.set(pdfReference(target, 0), document.get(pdfReference(source, 0)));
  };

// ExtGState 30's Font entry is array 33, holding a direct Type 3 font whose procedure 42 selects font B by `select`, from a Font array written directly (`gs-direct`) or held by object 34 (35 after the edit), or by Tf; visit sets 33 to 63, whose B runs 62 where 33's runs 61, and `drop` selects three fonts that drop every font before the edit is read.
const gsArrayPage = (select: 'gs-direct' | 'gs-indirect' | 'tf', drop: boolean): Uint8Array => {
  const resources = (before: boolean): string => {
    const font = before ? type3Font(61, 500) : type3Font(62, 800);
    if (select === 'tf') {
      return `/Resources<</Font<</B ${font}>>>>`;
    }
    return `/Resources<</ExtGState<</H<</Font ${select === 'gs-direct' ? `[${font} 1000]` : `${before ? '34' : '35'} 0 R`}>>>>>>`;
  };
  const procedure = select === 'tf' ? '1000 0 d0 BT /B 1000 Tf (AA) Tj ET' : '1000 0 d0 /H gs BT (AA) Tj ET';
  const pads = drop ? 'q /P1 1 Tf /P2 1 Tf /P3 1 Tf Q ' : '';
  return textPdfBytes({
    pages: [
      {
        content: `/G gs BT 20 20 Td (A) Tj ET ${MARKER} ${pads}/G gs BT 20 150 Td (A) Tj ET`,
        resources: '/ExtGState<</G 30 0 R>>/Font<</P1 91 0 R/P2 92 0 R/P3 93 0 R>>',
        mediaBox: '0 0 300 300',
      },
    ],
    objects: [
      { number: 30, body: '<</Font 33 0 R>>' },
      { number: 33, body: `[${type3Font(42, 1000, resources(true))} 100]` },
      { number: 63, body: `[${type3Font(42, 1000, resources(false))} 100]` },
      { number: 34, body: `[${type3Font(61, 500)} 1000]` },
      { number: 35, body: `[${type3Font(62, 800)} 1000]` },
      { number: 42, body: streamBody('', procedure) },
      ...NESTED_PROCEDURES,
      ...[91, 92, 93].map(number => ({ number, body: `<</Type/Font/Subtype/Type1/BaseFont/Helvetica/Pad[${'0 '.repeat(90_000)}]>>` })),
    ],
  });
};

// Form 30 holds the direct Type 3 font F in its direct Resources and selects it after a blue fill; visit sets 30 to 31, whose F runs 62 where 30's runs 61, during the first draw, which still selects F from the resources it resolved; the page then draws the form again.
const editedForm = (procedure: number, width: number): string =>
  streamBody(
    `/Type/XObject/Subtype/Form/BBox[0 0 1000 1000]/Resources<</Font<</F ${type3Font(procedure, width)}>>>>`,
    `${MARKER} BT /F 1 Tf 10 10 Td (AA) Tj ET`,
  );

describe('direct fonts of resources read before and after an edit made during the call', () => {
  // Type 3 font 10 holds the direct Type 3 font B in its direct Resources, selected by its glyph procedure 42; visit sets 10 to 60, whose B runs procedure 62 where 10's runs 61.
  const nested = (procedure: number, width: number): string => `/Resources<</Font<</B ${type3Font(procedure, width)}>>>>`;
  const objects: ReadonlyArray<TestObject> = [
    { number: 10, body: type3Font(42, 1000, nested(61, 500)) },
    { number: 60, body: type3Font(42, 1000, nested(62, 800)) },
    { number: 42, body: streamBody('', '1000 0 d0 BT /B 1000 Tf (AA) Tj ET') },
    ...NESTED_PROCEDURES,
  ];
  const replace10 = replaceWith(10, 60);
  const show = 'BT 0 0 Td (A) Tj ET';
  const pageOf = (content: string): Uint8Array => textPdfBytes({ pages: [{ content, resources: '/Font<</A 10 0 R>>', mediaBox: '0 0 1000 1000' }], objects });

  it.each(['every-draw', 'once-per-state'] as const)(
    'draws the font a Type 3 font holds as each instance of the Type 3 font holds it, whichever draws first after the edit, walking %s',
    forms => {
      // The model a saved graphics state holds draws before the font is selected again, then after it.
      const restoredFirst = editedSegments(pageOf(`/A 10 Tf ${show} ${MARKER} ${show} ${MARKER} /A 10 Tf ${show}`), forms, replace10, ['old', 'old', 'edited']);
      const reselectedFirst = editedSegments(pageOf(`/A 10 Tf ${show} ${MARKER} q /A 10 Tf ${show} Q ${MARKER} ${show}`), forms, replace10, [
        'old',
        'edited',
        'old',
      ]);
      const green = ['fill DeviceRGB 0 1 0 42>61 @0', 'fill DeviceRGB 0 1 0 42>61 @5'];
      const red = ['fill DeviceRGB 1 0 0 42>62 @0', 'fill DeviceRGB 1 0 0 42>62 @8'];
      expect([restoredFirst.during, restoredFirst.expected, reselectedFirst.during, reselectedFirst.expected]).toStrictEqual([
        [green, green, red],
        [green, green, red],
        [green, red, green],
        [green, red, green],
      ]);
    },
  );

  it.each(['every-draw', 'once-per-state'] as const)(
    'draws the font a Type 3 font from an indirect ExtGState Font array selects, by gs or Tf, as the edited array holds it after the array is edited, walking %s',
    forms => {
      const replace33 = replaceWith(33, 63);
      const lastSegment = (select: 'gs-direct' | 'gs-indirect' | 'tf', drop: boolean): [Array<string> | undefined, Array<string> | undefined] => {
        const { during, expected } = editedSegments(gsArrayPage(select, drop), forms, replace33, ['old', 'edited']);
        return [during[1], expected[1]];
      };
      const red = ['fill DeviceRGB 1 0 0 42>62 @20', 'fill DeviceRGB 1 0 0 42>62 @100'];
      expect([lastSegment('gs-direct', false), lastSegment('gs-indirect', false), lastSegment('tf', false), lastSegment('gs-direct', true)]).toStrictEqual([
        [red, red],
        [red, red],
        [red, red],
        [red, red],
      ]);
    },
  );

  it.each(['every-draw', 'once-per-state'] as const)(
    'draws a direct font of a form from the resources each draw of the form resolved, after an edit of the form made while it draws, walking %s',
    forms => {
      const bytes = textPdfBytes({
        pages: [{ content: '/Fm Do /Fm Do', resources: '/XObject<</Fm 30 0 R>>', mediaBox: '0 0 1000 1000' }],
        objects: [{ number: 30, body: editedForm(61, 500) }, { number: 31, body: editedForm(62, 800) }, ...NESTED_PROCEDURES],
      });
      const { during, expected } = editedSegments(bytes, forms, replaceWith(30, 31), ['old', 'old', 'edited']);
      expect([during, expected]).toStrictEqual([
        [[], ['fill DeviceRGB 0 1 0 61 @10', 'fill DeviceRGB 0 1 0 61 @11'], ['fill DeviceRGB 1 0 0 62 @10', 'fill DeviceRGB 1 0 0 62 @11']],
        [[], ['fill DeviceRGB 0 1 0 61 @10', 'fill DeviceRGB 0 1 0 61 @11'], ['fill DeviceRGB 1 0 0 62 @10', 'fill DeviceRGB 1 0 0 62 @11']],
      ]);
    },
  );
});

// A form XObject with `resources` and `content`.
const formStream = (resources: string, content: string): string => streamBody(`/Type/XObject/Subtype/Form/BBox[0 0 1000 1000]/Resources ${resources}`, content);
// An ExtGState Font array holding `font` at size 1000.
const fontArrayOf = (font: string): string => `[${font} 1000]`;
// The blue fill before unit `index` of a page, whose blue is its own, in a graphics state of its own so that the units after it are drawn in the state of the units before it.
const unitMarker = (index: number): string => `q 0 0 ${String((index + 1) / 100)} rg 0 0 1 1 re f Q`;

describe('fonts edited while a page is walked', () => {
  describe('properties', () => {
    // Procedures of the glyphs the fonts below show, each its own colour and advance; 61 and 63 can be edited.
    const procedureValues = {
      61: [streamBody('', '500 0 d0 0 1 0 rg 0 0 100 100 re f'), streamBody('', '700 0 d0 0 0.5 0 rg 0 0 50 50 re f')],
      63: [streamBody('', '600 0 d0 1 1 0 rg 0 0 100 100 re f'), streamBody('', '300 0 d0 0 1 1 rg 0 0 10 10 re f')],
    } as const satisfies Record<number, Array<string>>;
    // A fill whose colour no glyph uses, drawn inside form 36.
    const INNER_MARKER = 'q 1 0 1 rg 0 0 1 1 re f Q';
    // The objects an edit can set, each with the values it can take, the first its value in the document; a value the same as the first is written again as a new object, which an edit copies as an equal value that is not the same.
    const VALUES = {
      ...procedureValues,
      // Type 3 font 10 holds the direct Type 3 font B in its direct Resources and selects it by Tf in procedure 42.
      10: [
        type3Font(42, 1000, `/Resources<</Font<</B ${type3Font(61, 500)}>>>>`),
        type3Font(42, 1000, `/Resources<</Font<</B ${type3Font(62, 800)}>>>>`),
        type3Font(42, 1000, `/Resources<</Font<</B ${type3Font(61, 500)}>>>>`),
      ],
      // Type 3 font 11 holds the direct Type 3 font C, which holds the direct Type 3 font D.
      11: [
        type3Font(43, 1000, `/Resources<</Font<</C ${type3Font(44, 1000, `/Resources<</Font<</D ${type3Font(61, 500)}>>>>`)}>>>>`),
        type3Font(43, 1000, `/Resources<</Font<</C ${type3Font(44, 1000, `/Resources<</Font<</D ${type3Font(62, 800)}>>>>`)}>>>>`),
        type3Font(43, 1000, `/Resources<</Font<</C ${type3Font(44, 400, `/Resources<</Font<</D ${type3Font(61, 500)}>>>>`)}>>>>`),
      ],
      20: [type3Font(63, 600), type3Font(61, 500)],
      // The page's Font subdictionary, which form 33 shares, holds the direct font D.
      34: [
        `<</A 10 0 R/E 11 0 R/T 20 0 R/K 12 0 R/D ${type3Font(63, 600)}/P 91 0 R>>`,
        `<</A 10 0 R/E 11 0 R/T 20 0 R/K 12 0 R/D ${type3Font(61, 450)}/P 91 0 R>>`,
        `<</A 10 0 R/E 11 0 R/T 20 0 R/K 12 0 R/D ${type3Font(63, 600)}/P 91 0 R>>`,
      ],
      // Form 30 holds the direct font F in its direct Resources; form 31 in its Resources, 32; form 36 does as 30 after a fill.
      30: [
        formStream(`<</Font<</F ${type3Font(61, 500)}>>>>`, 'BT /F 10 Tf 0 0 Td (AA) Tj ET'),
        formStream(`<</Font<</F ${type3Font(62, 800)}>>>>`, 'BT /F 10 Tf 0 0 Td (AA) Tj ET'),
        formStream(`<</Font<</F ${type3Font(61, 500)}>>>>`, 'BT /F 10 Tf 0 0 Td (AA) Tj ET'),
      ],
      32: [`<</Font<</F ${type3Font(63, 600)}>>>>`, `<</Font<</F ${type3Font(61, 500)}>>>>`, `<</Font<</F ${type3Font(63, 600)}>>>>`],
      36: [
        formStream(`<</Font<</F ${type3Font(61, 500)}>>>>`, `${INNER_MARKER} BT /F 10 Tf 0 0 Td (AA) Tj ET`),
        formStream(`<</Font<</F ${type3Font(62, 800)}>>>>`, `${INNER_MARKER} BT /F 10 Tf 0 0 Td (AA) Tj ET`),
        formStream(`<</Font<</F ${type3Font(61, 500)}>>>>`, `${INNER_MARKER} BT /F 10 Tf 0 0 Td (AA) Tj ET`),
      ],
      // ExtGState 40's Font entry is array 41, holding a direct Type 3 font whose procedure 46 selects font N by gs from a direct Font array, font M by gs from array 47 (48 after an edit) and font B by Tf.
      41: [
        fontArrayOf(
          type3Font(46, 1000, `/Resources<</ExtGState<</N<</Font${fontArrayOf(type3Font(61, 500))}>>/M<</Font 47 0 R>>>>/Font<</B ${type3Font(63, 600)}>>>>`),
        ),
        fontArrayOf(
          type3Font(46, 1000, `/Resources<</ExtGState<</N<</Font${fontArrayOf(type3Font(62, 800))}>>/M<</Font 48 0 R>>>>/Font<</B ${type3Font(61, 500)}>>>>`),
        ),
        fontArrayOf(
          type3Font(46, 1000, `/Resources<</ExtGState<</N<</Font${fontArrayOf(type3Font(61, 500))}>>/M<</Font 47 0 R>>>>/Font<</B ${type3Font(63, 600)}>>>>`),
        ),
      ],
      45: [type3Font(63, 600), type3Font(61, 450)],
      47: [fontArrayOf(type3Font(63, 600)), fontArrayOf(type3Font(62, 800))],
      // The W array of Type 0 font 12 and the width it names.
      13: ['[1[14 0 R 400]]', '[1[200 14 0 R]]'],
      14: ['600', '900'],
    } as const satisfies Record<number, Array<string>>;
    // The number of values of each object an edit can set.
    const VALUE_COUNTS = new Map(Object.entries(VALUES).map(([number, values]) => [Number(number), values.length]));
    const objects: ReadonlyArray<TestObject> = [
      { number: 42, body: streamBody('', '1000 0 d0 BT /B 1000 Tf (AA) Tj ET') },
      { number: 43, body: streamBody('', '1000 0 d0 BT /C 1000 Tf (A) Tj ET') },
      { number: 44, body: streamBody('', '1000 0 d0 BT /D 1000 Tf (AA) Tj ET') },
      { number: 46, body: streamBody('', '1000 0 d0 /N gs BT (AA) Tj ET /M gs BT (A) Tj ET BT /B 1000 Tf (A) Tj ET') },
      { number: 62, body: streamBody('', '800 0 d0 1 0 0 rg 0 0 100 100 re f') },
      { number: 31, body: formStream('32 0 R', 'BT /F 10 Tf 0 0 Td (AA) Tj ET') },
      { number: 33, body: formStream('<</Font 34 0 R>>', 'BT /D 10 Tf 0 0 Td (AA) Tj ET') },
      { number: 40, body: '<</Font 41 0 R>>' },
      { number: 48, body: fontArrayOf(type3Font(61, 500)) },
      {
        number: 12,
        body: '<</Type/Font/Subtype/Type0/BaseFont/K/Encoding/Identity-H/DescendantFonts[<</Type/Font/Subtype/CIDFontType0/BaseFont/K/CIDSystemInfo<</Registry(Adobe)/Ordering(Identity)/Supplement 0>>/W 13 0 R/DW 1000>>]>>',
      },
      // Font 91 alone counts more than the page's font cache keeps, each of its empty arrays at 296 bytes, so selecting it drops every other font.
      { number: 91, body: `<</Type/Font/Subtype/Type1/BaseFont/Helvetica/Pad[${'[]'.repeat(Math.ceil(MAX_FONT_CACHE_BYTES / 296))}]>>` },
      ...Object.entries(VALUES).flatMap(([number, values]) => [
        { number: Number(number), body: values[0] },
        ...values.map((body, index) => ({ number: 1000 + 10 * Number(number) + index, body })),
      ]),
    ];
    const resources = '/Font 34 0 R/XObject<</F1 30 0 R/F2 31 0 R/F3 33 0 R/F5 36 0 R>>/ExtGState<</G 40 0 R/H<</Font[45 0 R 10]>>>>';
    // What a page draws between two blue fills: a font selected and shown inside the unit, with its state restored after it, except that `hold` leaves the font it selects in the page's state; `restored` shows with the font of the page's state, selected before the unit, and `drop` selects font 91.
    const UNITS = {
      type3: 'q BT /A 10 Tf 0 0 Td (A) Tj ET Q',
      depthTwo: 'q BT /E 10 Tf 0 0 Td (A) Tj ET Q',
      indirect: 'q BT /T 10 Tf 0 0 Td (AA) Tj ET Q',
      subdictionary: 'q BT /D 10 Tf 0 0 Td (AA) Tj ET Q',
      form: '/F1 Do',
      formResources: '/F2 Do',
      formSharing: '/F3 Do',
      formEdited: '/F5 Do',
      fontArray: 'q /G gs BT 0 0 Td (A) Tj ET Q',
      directArray: 'q /H gs BT 0 0 Td (AA) Tj ET Q',
      // Type 0 font K, whose widths place the glyph of font T after it.
      composite: 'q BT /K 10 Tf 0 0 Td <00010002> Tj /T 10 Tf (A) Tj ET Q',
      hold: 'BT /A 10 Tf 0 0 Td (A) Tj ET',
      restored: 'BT 0 0 Td (A) Tj ET',
      drop: 'q BT /P 1 Tf ET Q',
    } as const satisfies Record<string, string>;
    type Unit = keyof typeof UNITS;

    // An edit that sets object `number` to its value of index `value`, made at the blue fill before unit `at`, or at the first fill form 36 makes.
    interface Edit {
      readonly at: number | 'inner';
      readonly number: number;
      readonly value: number;
    }
    const apply = (document: LoadedDocument, { number, value }: Edit): void => {
      document.set(pdfReference(number, 0), document.get(pdfReference(1000 + 10 * number + (value % (VALUE_COUNTS.get(number) ?? 1)), 0)));
    };

    interface UnitWalk extends Walked {
      // The paints of each unit as its description, sources and transform.
      readonly units: ReadonlyArray<ReadonlyArray<string>>;
      // The unit during which the edits made at form 36's fill were made, if they were.
      readonly inner: number | undefined;
    }
    // Walks the page with `during` made as their fills are walked.
    const walkUnits = (document: LoadedDocument, forms: Forms, during: ReadonlyArray<Edit>): UnitWalk => {
      const markers = new Map(Array.from({ length: 32 }, (_, index) => [`fill DeviceRGB 0 0 ${String(round((index + 1) / 100))}`, index]));
      const paints: Array<PagePaint> = [];
      const units: Array<Array<string>> = [];
      let inner: number | undefined;
      const walk = walkPaints(
        document,
        0,
        paint => {
          paints.push(paint);
          const described = describePaint(paint);
          const index = markers.get(described);
          if (index !== undefined) {
            units.push([]);
            for (const edit of during.filter(({ at }) => at === index)) {
              apply(document, edit);
            }
          } else if (described === 'fill DeviceRGB 1 0 1' && inner === undefined) {
            inner = units.length - 1;
            for (const edit of during.filter(({ at }) => at === 'inner')) {
              apply(document, edit);
            }
          } else {
            units.at(-1)?.push(JSON.stringify([described, paint.sources, paint.transform?.map(round)]));
          }
          return undefined;
        },
        { forms },
      );
      return { paints, walk, units, inner };
    };

    // Orders of units around an edit of one of `objects`: `before`, a drop or none, `again` or not, the edit, made at the fill before `after` or, for `inner`, at form 36's first fill, then `after`; a unit of any kind may be added after `before` and at the end. Only the orders that need it drop, apart from an added unit, since a page that drops parses font 91's 56,680 arrays.
    interface Order {
      readonly before: ReadonlyArray<Unit>;
      readonly drop: boolean;
      readonly again: ReadonlyArray<Unit>;
      readonly objects: ReadonlyArray<number>;
      readonly inner: boolean;
      readonly after: ReadonlyArray<Unit>;
    }
    const ORDERS: ReadonlyArray<Order> = [
      // A Type 3 font whose model a saved state holds draws after the edit before the font is selected again.
      { before: ['hold'], drop: false, again: [], objects: [10], inner: false, after: ['restored', 'type3'] },
      { before: ['type3'], drop: false, again: ['hold'], objects: [10, 61], inner: false, after: ['type3', 'restored'] },
      { before: ['depthTwo'], drop: false, again: [], objects: [11, 61], inner: false, after: ['depthTwo'] },
      { before: ['indirect', 'subdictionary'], drop: false, again: [], objects: [20, 34, 63], inner: false, after: ['formSharing', 'indirect', 'formSharing'] },
      // Each form drawn twice in one state before the edit and after it, so that walking each form once for each state skips the second draw.
      {
        before: ['form', 'formResources', 'form'],
        drop: false,
        again: [],
        objects: [30, 32, 61],
        inner: false,
        after: ['formResources', 'form', 'form', 'formResources'],
      },
      // A form edited while it draws, which selects its font from the resources it resolved before the edit, then drawn again.
      { before: ['formEdited'], drop: false, again: [], objects: [36], inner: true, after: ['formEdited', 'formEdited'] },
      // A Type 3 font from an indirect ExtGState Font array selects fonts by gs and Tf in its glyph procedure.
      { before: ['fontArray'], drop: false, again: [], objects: [41, 47], inner: false, after: ['fontArray'] },
      { before: ['directArray'], drop: false, again: [], objects: [45, 63], inner: false, after: ['directArray'] },
      // A Type 0 font dropped, then read again before the edit of its W array or of a width it names, and after it.
      { before: ['composite'], drop: true, again: ['composite'], objects: [13, 14], inner: false, after: ['composite'] },
      { before: ['composite'], drop: true, again: [], objects: [13, 14], inner: false, after: ['composite'] },
    ];
    const unitNames = Object.keys(UNITS).filter((name): name is Unit => name in UNITS);
    // The unit of index `index` among all units, if there is one.
    const named = (index: number | null): ReadonlyArray<Unit> => (index === null ? [] : [unitNames[index] ?? 'drop']);
    const editRound = fc.record({
      order: fc.nat({ max: ORDERS.length - 1 }),
      extra: fc.option(fc.nat({ max: unitNames.length - 1 }), { freq: 2 }),
      again: fc.boolean(),
      object: fc.nat({ max: 3 }),
      // Mostly a value that differs from the object's first.
      value: fc.oneof({ arbitrary: fc.constant(1), weight: 3 }, { arbitrary: fc.nat({ max: 2 }), weight: 1 }),
      last: fc.option(fc.nat({ max: unitNames.length - 1 }), { freq: 2 }),
    });

    it('gives the paints every draw gives when it walks each form once for each state, and draws each unit after an edit as a walk of the edited document draws it', async () => {
      await fc.assert(
        fc.property(fc.array(editRound, { minLength: 1, maxLength: 2 }), rounds => {
          const chosen: Array<Unit> = [];
          const edits: Array<Edit> = [];
          for (const { order: index, extra, again, object, value, last } of rounds) {
            const order = ORDERS[index] ?? { before: [], drop: false, again: [], objects: [], inner: false, after: [] };
            chosen.push(...order.before, ...named(extra), ...(order.drop ? ['drop' as const] : []), ...(again ? order.again : []));
            edits.push({ at: order.inner ? 'inner' : chosen.length, number: order.objects[object % order.objects.length] ?? 0, value });
            chosen.push(...order.after, ...named(last));
          }
          const content = `BT /T 10 Tf ET ${chosen.map((name, index) => `${unitMarker(index)} ${UNITS[name]}`).join(' ')}`;
          const bytes = textPdfBytes({ pages: [{ content, resources, mediaBox: '0 0 1000 1000' }], objects });
          // One document takes every walk, each edited object set back to its first value after a walk that edits it, so that font 91 is parsed once.
          const document = loadDocument(bytes);
          const restore = (): void => {
            for (const { number } of edits) {
              apply(document, { at: 0, number, value: 0 });
            }
          };
          const every = walkUnits(document, 'every-draw', edits);
          restore();
          const once = walkUnits(document, 'once-per-state', edits);
          restore();
          expect(judged(once)).toStrictEqual(judged(every));
          expect([every.walk.complete, once.walk.complete, every.walk.warnings]).toStrictEqual([true, true, []]);
          // Each edit made, in the order the walk made it: at the blue fill before its unit, or halfway through the unit that drew form 36 first.
          const made = edits
            .flatMap(each => {
              const position = each.at === 'inner' ? (every.inner === undefined ? undefined : every.inner + 0.5) : each.at;
              return position === undefined || position >= chosen.length ? [] : [{ edit: each, position }];
            })
            .toSorted((a, b) => a.position - b.position);
          // A unit after an edit that selects its fonts itself, with no edit made while it draws, is drawn as a walk of the document with the edits made before it made before the call draws it; the document takes the edits in turn between those walks.
          const editedInside = edits.some(({ at }) => at === 'inner') ? every.inner : undefined;
          let fresh: UnitWalk | undefined;
          let applied = 0;
          const drawn: Array<ReadonlyArray<string> | undefined> = [];
          const expected: Array<ReadonlyArray<string> | undefined> = [];
          chosen.forEach((name, index) => {
            const before = made.filter(({ position }) => position <= index);
            if (name !== 'restored' && editedInside !== index && before.length > 0) {
              if (fresh === undefined || before.length > applied) {
                for (const { edit: each } of before.slice(applied)) {
                  apply(document, each);
                }
                applied = before.length;
                fresh = walkUnits(document, 'every-draw', []);
              }
              drawn.push(every.units[index]);
              expected.push(fresh.units[index]);
            }
          });
          expect(drawn).toStrictEqual(expected);
        }),
      );
    });
  });
});

// The direct Type 0 font K, whose descendant, written in it, holds a direct W that gives CID 1 the width object 81 names and CID 2 `width`.
const metricFreeCopied = (width: number): string =>
  `<</Type/Font/Subtype/Type0/BaseFont/K/Encoding/Identity-H/DescendantFonts[<</Type/Font/Subtype/CIDFontType0/BaseFont/K/CIDSystemInfo<</Registry(Adobe)/Ordering(Identity)/Supplement 0>>/W[1[81 0 R ${String(width)}]]/DW 1000>>]>>`;
// The direct Type 3 font Y, whose direct Encoding names A by `name`: a, which procedure 61 draws green, or b, which procedure 62 draws red.
const differencesFont = (name: string): string =>
  `<</Type/Font/Subtype/Type3/FontBBox[0 0 1000 1000]/FontMatrix[0.001 0 0 0.001 0 0]/CharProcs<</a 61 0 R/b 62 0 R>>/Encoding<</Differences[65/${name}]>>/FirstChar 65/LastChar 65/Widths[500]>>`;
// The direct Type 1 font S, which gives B, past LastChar, the MissingWidth of its direct descriptor, `missingWidth`.
const missingWidthFont = (missingWidth: string): string =>
  `<</Type/Font/Subtype/Type1/BaseFont/Helvetica/FirstChar 65/LastChar 65/Widths[600]/FontDescriptor<</Type/FontDescriptor/FontName/Helvetica/Flags 32/MissingWidth ${missingWidth}>>>>`;
// The page's Font subdictionary, with K, Y, S and font P, 91.
const directFontsHolder = (k: string, y: string, s: string): string => `<</K ${k}/Y ${y}/S ${s}/P 91 0 R>>`;

describe('direct fonts whose dictionaries an edit changes while a page is walked', () => {
  describe('properties', () => {
    // The objects an edit can set, each with the values it can take, the first its value in the document: font subdictionary 80, whose second value writes the first again and whose later ones change K's W, Y's Differences or S's MissingWidth; the width object 81 gives K's CID 1; and the MissingWidth object 83 gives S.
    const VALUES = {
      80: [
        directFontsHolder(metricFreeCopied(400), differencesFont('a'), missingWidthFont('83 0 R')),
        directFontsHolder(metricFreeCopied(400), differencesFont('a'), missingWidthFont('83 0 R')),
        directFontsHolder(metricFreeCopied(700), differencesFont('a'), missingWidthFont('83 0 R')),
        directFontsHolder(metricFreeCopied(400), differencesFont('b'), missingWidthFont('83 0 R')),
        directFontsHolder(metricFreeCopied(400), differencesFont('a'), missingWidthFont('444')),
      ],
      81: ['600', '900'],
      83: ['250', '400'],
    } as const satisfies Record<number, Array<string>>;
    const VALUE_COUNTS = new Map(Object.entries(VALUES).map(([number, values]) => [Number(number), values.length]));
    const EDITED = [80, 81, 83];
    const objects: ReadonlyArray<TestObject> = [
      ...NESTED_PROCEDURES,
      // Form 85 shows Y after K, selected from the page's Font subdictionary, which it shares.
      { number: 85, body: formStream('<</Font 80 0 R>>', 'BT /K 10 Tf 0 0 Td <00010002> Tj /Y 10 Tf (A) Tj ET') },
      // Font 91 alone counts more than the page's font cache keeps, each of its empty arrays at 296 bytes, so selecting it drops every other font.
      { number: 91, body: `<</Type/Font/Subtype/Type1/BaseFont/Helvetica/Pad[${'[]'.repeat(Math.ceil(MAX_FONT_CACHE_BYTES / 296))}]>>` },
      ...Object.entries(VALUES).flatMap(([number, values]) => [
        { number: Number(number), body: values[0] },
        ...values.map((body, index) => ({ number: 1000 + 10 * Number(number) + index, body })),
      ]),
    ];
    // What a page draws between two blue fills, each unit selecting its fonts with its state restored after it: Y's glyph placed after K's glyphs or S's, so that its position shows their widths, Y's glyph alone, whose colour shows its Differences, form 85, which a walk of each form once for each state skips when it is drawn again in the same state, and a selection of P.
    const UNITS = {
      composite: 'q BT /K 10 Tf 0 0 Td <00010002> Tj /Y 10 Tf (A) Tj ET Q',
      missingWidth: 'q BT /S 10 Tf 0 0 Td (B) Tj /Y 10 Tf (A) Tj ET Q',
      differences: 'q BT /Y 10 Tf 0 0 Td (A) Tj ET Q',
      form: '/Fm Do',
      drop: 'q BT /P 1 Tf ET Q',
    } as const satisfies Record<string, string>;
    type Unit = keyof typeof UNITS;

    // An edit that sets object `number` to its value of index `value`, made at the blue fill before unit `at`.
    interface Edit {
      readonly at: number;
      readonly number: number;
      readonly value: number;
    }
    const apply = (document: LoadedDocument, { number, value }: Edit): void => {
      document.set(pdfReference(number, 0), document.get(pdfReference(1000 + 10 * number + (value % (VALUE_COUNTS.get(number) ?? 1)), 0)));
    };

    // The paints of each unit as its description, sources and transform, with the walk; `during` made as their fills are walked.
    const walkUnits = (
      document: LoadedDocument,
      forms: Forms,
      during: ReadonlyArray<Edit>,
    ): Walked & { readonly units: ReadonlyArray<ReadonlyArray<string>> } => {
      const markers = new Map(Array.from({ length: 32 }, (_, index) => [`fill DeviceRGB 0 0 ${String(round((index + 1) / 100))}`, index]));
      const paints: Array<PagePaint> = [];
      const units: Array<Array<string>> = [];
      const walked = walkPaints(
        document,
        0,
        paint => {
          paints.push(paint);
          const described = describePaint(paint);
          const index = markers.get(described);
          if (index === undefined) {
            units.at(-1)?.push(JSON.stringify([described, paint.sources, paint.transform?.map(round)]));
          } else {
            units.push([]);
            for (const edit of during.filter(({ at }) => at === index)) {
              apply(document, edit);
            }
          }
          return undefined;
        },
        { forms },
      );
      return { paints, walk: walked, units };
    };

    const unit = fc.oneof(
      { arbitrary: fc.constantFrom<Unit>('composite', 'missingWidth', 'differences', 'form'), weight: 8 },
      { arbitrary: fc.constant<Unit>('drop'), weight: 1 },
    );
    const page = fc.record({
      chosen: fc.array(unit, { minLength: 2, maxLength: 6 }),
      edits: fc.array(fc.record({ at: fc.nat({ max: 5 }), object: fc.nat({ max: EDITED.length - 1 }), value: fc.nat({ max: 4 }) }), {
        minLength: 1,
        maxLength: 2,
      }),
    });
    type Page = typeof page extends fc.Arbitrary<infer T> ? T : never;

    // Walks the page `chosen` describes every draw and once for each state with `edits` made during the call, and gives the judgements of both walks, whether both are complete without warnings, and the units drawn after an edit beside the units a walk of the document with the edits made before them draws.
    const walkedWithEdits = ({ chosen, edits: drawn }: Page) => {
      const edits = drawn.map(({ at, object, value }): Edit => ({ at: at % chosen.length, number: EDITED[object] ?? 80, value }));
      const content = chosen.map((name, index) => `${unitMarker(index)} ${UNITS[name]}`).join(' ');
      const document = loadDocument(
        textPdfBytes({ pages: [{ content, resources: '/Font 80 0 R/XObject<</Fm 85 0 R>>', mediaBox: '0 0 1000 1000' }], objects }),
      );
      const restore = (): void => {
        for (const { number } of edits) {
          apply(document, { at: 0, number, value: 0 });
        }
      };
      const every = walkUnits(document, 'every-draw', edits);
      restore();
      const once = walkUnits(document, 'once-per-state', edits);
      restore();
      const made = edits.toSorted((left, right) => left.at - right.at);
      let fresh: ReturnType<typeof walkUnits> | undefined;
      let applied = 0;
      const after: Array<ReadonlyArray<string> | undefined> = [];
      const expected: Array<ReadonlyArray<string> | undefined> = [];
      chosen.forEach((_, index) => {
        const before = made.filter(({ at }) => at <= index);
        if (before.length > 0) {
          if (fresh === undefined || before.length > applied) {
            for (const each of before.slice(applied)) {
              apply(document, each);
            }
            applied = before.length;
            fresh = walkUnits(document, 'every-draw', []);
          }
          after.push(every.units[index]);
          expected.push(fresh.units[index]);
        }
      });
      return {
        judgements: [judged(once), judged(every)],
        complete: [every.walk.complete, once.walk.complete, every.walk.warnings, once.walk.warnings],
        units: [after, expected],
      };
    };

    it('gives the paints every draw gives when it walks each form once for each state, and draws each unit after an edit of a direct W item, Differences or descriptor entry, or of the dictionary holding the fonts, as a walk of the edited document draws it', async () => {
      // K drawn, then the holder set to an equal copy or to one whose K gives CID 2 another width, or its CID 1 width edited after K was dropped; Y drawn, then the holder set to one whose Y names A otherwise; S drawn, then its MissingWidth edited; form 85 drawn twice, then the holder set to one whose Y names A otherwise or to an equal copy.
      const examples: ReadonlyArray<Page> = [
        { chosen: ['composite', 'composite'], edits: [{ at: 1, object: 0, value: 1 }] },
        { chosen: ['composite', 'composite'], edits: [{ at: 1, object: 0, value: 2 }] },
        { chosen: ['composite', 'drop', 'composite'], edits: [{ at: 2, object: 1, value: 1 }] },
        { chosen: ['differences', 'differences'], edits: [{ at: 1, object: 0, value: 3 }] },
        {
          chosen: ['missingWidth', 'missingWidth', 'missingWidth'],
          edits: [
            { at: 1, object: 2, value: 1 },
            { at: 2, object: 0, value: 4 },
          ],
        },
        { chosen: ['form', 'form', 'form', 'form'], edits: [{ at: 2, object: 0, value: 3 }] },
        { chosen: ['form', 'form', 'form'], edits: [{ at: 1, object: 0, value: 1 }] },
      ];
      await fc.assert(
        fc.property(page, chosen => {
          const { judgements, complete, units } = walkedWithEdits(chosen);
          expect(judgements[0]).toStrictEqual(judgements[1]);
          expect(complete).toStrictEqual([true, true, [], []]);
          expect(units[0]).toStrictEqual(units[1]);
        }),
        { examples: examples.map(example => [example]) },
      );
    });
  });
});

// The warning for objects the walk read that are not regularly written, `objects` naming them with their verb.
const irregular = (objects: string): InspectWarning => ({
  code: 'renderers-differ',
  detail: `${objects} not regularly written: a number of more than 32 characters, a name renderers read differently, an integer without endobj, an object the cross-reference data has no entry for, a stream that does not end where its Length says, an object stream whose header or Length renderers read differently, or an object that cannot be read again`,
});

// How many names of more than 256 bytes are decoded in a walk of a page that selects `count` graphics state parameter dictionaries, all of whose BM is one name of 5,000 bytes.
const longNamesDecoded = (count: number) => {
  const states = Array.from({ length: count }, (_, index) => `/G${String(index)}`);
  const bytes = textPdfBytes({
    pages: [
      {
        content: `${states.map(state => `${state} gs`).join(' ')} ${FILL}`,
        resources: `/ExtGState<<${states.map(state => `${state}<</BM 10 0 R>>`).join('')}>>`,
      },
    ],
    objects: [{ number: 10, body: `/${'N'.repeat(5000)}` }],
  });
  using spell = vi.spyOn(String, 'fromCharCode');
  const { paints } = walkOnce(bytes, {});
  return { paints: paints.length, long: spell.mock.calls.filter(codes => codes.length > 256).length };
};

describe('a long blend mode name', () => {
  it('that many graphics state parameter dictionaries refer to is decoded no more often for twenty of them than for two', () => {
    expect(longNamesDecoded(20)).toStrictEqual({ paints: 1, long: longNamesDecoded(2).long });
  });
});

describe('reasons of warnings', () => {
  it('returns the warnings of the content interpreter with the reason of the error behind each', () => {
    expect(walkPaints(unreadableContentDocument(), 0, () => undefined).warnings).toStrictEqual([
      ...UNREADABLE_CONTENT_WARNINGS,
      irregular('objects 7, 8, 9, 12, 14 are'),
    ]);
  });

  it('returns the warnings of the objects the walk reads with the reason of the error behind each', () => {
    const [resources = [], matrix = []] = UNREADABLE_RESOURCES_WARNINGS;
    expect([0, 1].map(index => walkPaints(unreadableResourcesDocument(), index, () => undefined).warnings)).toStrictEqual([
      [
        ...resources,
        {
          code: 'renderers-differ',
          detail: 'the page or a page tree node above it has a Parent that is not the node holding it, or a Resources entry that is null or not a dictionary',
        },
        irregular('object 6 is'),
      ],
      [
        ...matrix,
        // The lookup of the Indexed space, which the walk reads itself.
        { code: 'content-unreadable', detail: 'an object cannot be read: object 9 is not at its cross-reference offset', reason: 'xref-entry-offset' },
        irregular('objects 9, 13 are'),
      ],
    ]);
  });
});
