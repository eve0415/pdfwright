import type { LoadedDocument, LoadOptions } from '../document/loadDocument.ts';
import type { PdfDirectObject, PdfObject } from '../object/pdfObject.ts';
import type { TestObject } from '../testing/pdfBuilder.ts';
import type { FormConversionReport } from './convertForms.ts';

import { describe, expect, it, vi } from 'vitest';

import displayP3Bytes from '../../../../tests/fixtures/icc/DisplayP3-v4.icc?icc-bytes';
import fograBytes from '../../../../tests/fixtures/icc/fogra28l.icc?icc-bytes';
import srgbBytes from '../../../../tests/fixtures/icc/sRGB.icm?icc-bytes';
import { pageContent as pageContentRaw } from '../content/pageContent.ts';
import { createBudget } from '../document/budget.ts';
import { internalsOf } from '../document/documentInternals.ts';
import { loadDocument } from '../document/loadDocument.ts';
import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { UnsupportedFeatureError } from '../error/unsupportedFeatureError.ts';
import { ValidationError } from '../error/validationError.ts';
import { BoundedOutput } from '../filter/boundedOutput.ts';
import { decodedData as decodedDataRaw } from '../filter/readStream.ts';
import { pdfFunctionReader } from '../function/pdfFunction.ts';
import { parseIccProfile } from '../icc/iccProfile.ts';
import { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import { pdfName, pdfReference } from '../object/pdfObject.ts';
import { heldContiguousBytes } from '../object/streamBytes.ts';
import { inOperation, inOperationOf } from '../testing/inOperation.ts';
import { AC_EOB, dht, dqt, segment } from '../testing/jpegFixture.ts';
import { buildPdf, latin1Text, streamBody } from '../testing/pdfBuilder.ts';

import { combineContentStreams } from './combinedContent.ts';
import { convertForms as convertFormsRaw } from './convertForms.ts';
import { convertImages as convertImagesRaw } from './convertImages.ts';
import { convertOtherCarriers as convertOtherCarriersRaw } from './convertOtherCarriers.ts';
import { convertShadings as convertShadingsRaw } from './convertShadings.ts';
import { convertToCmyk } from './convertToCmyk.ts';
import { carrierScanBudget, scanPaint as scanPaintRaw } from './paintScan.ts';

const convertShadings = inOperationOf(convertShadingsRaw);

const decodedData = inOperationOf(decodedDataRaw);
const convertForms = inOperationOf(convertFormsRaw);
const scanPaint = inOperationOf(scanPaintRaw);
const pageContent = inOperationOf(pageContentRaw);
const convertOtherCarriers = inOperationOf(convertOtherCarriersRaw);
const convertImages = inOperationOf(convertImagesRaw);

const FULL = { sourceRgbProfile: srgbBytes, outputProfile: fograBytes, outputIntent: { outputConditionIdentifier: 'FOGRA28' } } as const;
const PASS = { sourceRgbProfile: parseIccProfile(srgbBytes), outputProfile: parseIccProfile(fograBytes) } as const;

type Intent = 'document' | 'perceptual' | 'relativeColorimetric' | 'saturation';

const TYPE3 =
  '/Type/Font/Subtype/Type3/FontBBox[0 0 1000 1000]/FontMatrix[0.001 0 0 0.001 0 0]/Encoding<</Type/Encoding/Differences[65/A/B]>>/FirstChar 65/LastChar 66/Widths[1000 1000]';
const FORM = '/Type/XObject/Subtype/Form/BBox[0 0 100 100]';
const PATTERN = '/Type/Pattern/PatternType 1/PaintType 1/TilingType 1/BBox[0 0 10 10]/XStep 10/YStep 10';
const CALRGB = '[/CalRGB<</WhitePoint[0.9505 1 1.089]/Gamma[1.8 1.8 1.8]/Matrix[0.4497 0.2446 0.0252 0.3163 0.672 0.1412 0.1845 0.0833 0.9227]>>]';
const SHADING = '<</ShadingType 2/ColorSpace/DeviceRGB/Coords[0 0 10 0]/Function<</FunctionType 2/Domain[0 1]/C0[1 0 0]/C1[0 0 1]/N 1>>>>';
const OVERPRINT = '<</Type/ExtGState/OP true/op true/OPM 1>>';
/** An overprint state whose line width, which conversion does not read, is `width`. */
const overprintWidth = (width: number): string => `<</Type/ExtGState/OP true/op true/OPM 1/LW ${String(width)}>>`;
const RED = '1 0 0 rg 0 0 1 1 re f';

/** A Type 3 font whose glyphs A and B are the procedures `charProcs` names, with `rest` appended to its dictionary. */
const type3 = (charProcs: string, rest = ''): string => `<<${TYPE3}/CharProcs<<${charProcs}>>${rest}>>`;
/** A d0 glyph procedure whose paint follows a mark line, so its converted paint can be compared with the same paint on a page. */
const glyph = (number: number, paint: string): TestObject => ({ number, body: streamBody('', `1000 0 d0\n%mark\n${paint}`) });

interface PageSpec {
  readonly page?: string;
  readonly content: string;
}

/** Page `index` is object 20 + 2 × index with content object 21 + 2 × index, so fixture objects use numbers below 20 or from 200; `tree` is appended to the Pages node. */
const pdf = (pages: ReadonlyArray<PageSpec>, objects: ReadonlyArray<TestObject>, options: LoadOptions = {}, tree = ''): LoadedDocument =>
  loadDocument(
    buildPdf([
      {
        xref: 'classic',
        objects: [
          { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
          {
            number: 2,
            body: `<</Type/Pages/Kids[${pages.map((_, index) => `${String(20 + 2 * index)} 0 R`).join(' ')}]/Count ${String(pages.length)}${tree}>>`,
          },
          ...pages.flatMap(({ page = '', content }, index) => [
            { number: 20 + 2 * index, body: `<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 100]/Contents ${String(21 + 2 * index)} 0 R${page}>>` },
            { number: 21 + 2 * index, body: streamBody('', content) },
          ]),
          ...objects,
        ],
        trailer: '/Root 1 0 R',
      },
    ]).bytes,
    options,
  );

const internalsFor = (document: LoadedDocument) => {
  const internals = internalsOf(document);
  if (internals === undefined) {
    throw new Error('document internals are missing');
  }
  return internals;
};

const deref = (document: LoadedDocument, value: PdfDirectObject | undefined): PdfObject | undefined =>
  inOperation(() => internalsFor(document).objects.deref(value));

const entriesOf = (value: PdfObject | undefined): PdfDictionaryEntries | undefined => {
  if (value?.kind === 'dictionary') {
    return value.entries;
  }
  return value?.kind === 'stream' ? value.dictionary : undefined;
};

/** Follows dictionary keys from indirect object `owner`, dereferencing each step. */
const at = (document: LoadedDocument, owner: number, keys: ReadonlyArray<string>): PdfObject | undefined =>
  keys.reduce<PdfObject | undefined>((value, key) => deref(document, entriesOf(value)?.get(pdfName(key).bytes)), document.get(pdfReference(owner, 0)));

const streamText = (document: LoadedDocument, value: PdfObject | undefined): string => {
  if (value?.kind !== 'stream') {
    throw new Error('stream is missing');
  }
  const data = decodedData(internalsFor(document), value);
  if (typeof data === 'string') {
    throw new TypeError(data);
  }
  return latin1Text(data);
};

const objectText = (document: LoadedDocument, number: number): string => streamText(document, document.get(pdfReference(number, 0)));

/** A value as `resolvedValue` gives it. */
type ResolvedValue =
  | Exclude<PdfObject, { kind: 'reference' | 'array' | 'dictionary' | 'stream' }>
  | ReadonlyArray<ResolvedValue>
  | ReadonlyArray<readonly [string, ResolvedValue]>
  | { readonly dictionary: ResolvedValue; readonly data: string }
  | undefined;

/** `value` with every reference replaced by what it names and every stream by its dictionary and decoded data, so that equal content in different objects compares equal. */
const resolvedValue = (document: LoadedDocument, value: PdfObject | undefined): ResolvedValue => {
  if (value?.kind === 'reference') {
    return resolvedValue(document, document.get(value));
  }
  if (value?.kind === 'array') {
    return value.items.map(item => resolvedValue(document, item));
  }
  if (value?.kind === 'dictionary') {
    return [...value.entries.entries()].map(([key, item]) => [latin1Text(key), resolvedValue(document, item)] as const);
  }
  return value?.kind === 'stream'
    ? { dictionary: resolvedValue(document, { kind: 'dictionary', entries: value.dictionary }), data: streamText(document, value) }
    : value;
};

const pageText = (document: LoadedDocument, index: number): string => {
  const internals = internalsFor(document);
  const entry = internals.pages[index];
  if (entry === undefined) {
    throw new Error('page is missing');
  }
  return latin1Text(heldContiguousBytes(combineContentStreams(pageContent(internals, entry).streams)));
};

const afterMark = (text: string): string => {
  const [, paint] = text.split('%mark\n');
  if (paint === undefined) {
    throw new Error(`no mark in ${text}`);
  }
  return paint;
};

/** What converting `paint` after `state` in page content with page resources `resources` writes after the mark: the result every carrier invocation with that scope and start state must give. */
const onPage = (resources: string, state: string, paint: string): string => {
  const document = pdf([{ page: `/Resources<<${resources}>>`, content: `${state}\n%mark\n${paint}` }], []);
  convertToCmyk(document, FULL);
  return afterMark(pageText(document, 0));
};

const functionValue = (document: LoadedDocument, shading: PdfObject | undefined): ReadonlyArray<number> => {
  const value = entriesOf(shading)?.get(pdfName('Function').bytes);
  if (value === undefined) {
    throw new Error('shading function is missing');
  }
  const resolve = (item: PdfDirectObject): PdfObject => {
    const object = item.kind === 'reference' ? document.get(item) : item;
    if (object.kind !== 'stream') {
      return object;
    }
    const data = decodedData(internalsFor(document), object);
    if (typeof data === 'string') {
      throw new TypeError(data);
    }
    return { kind: 'stream', dictionary: object.dictionary, data };
  };
  return pdfFunctionReader(resolve)(resolve(value))([0.5]);
};

/** Runs `convertToCmyk` on a fresh document from `build` with `intent` and reads the result. */
const converted = <T>(build: () => LoadedDocument, intent: Intent, read: (document: LoadedDocument) => T): T => {
  const document = build();
  convertToCmyk(document, { ...FULL, intent });
  return read(document);
};

interface Outcome<T> {
  readonly document: T;
  readonly intent: T;
  readonly other: T;
}

/** What `read` gives after converting fresh documents from `build` with the document intent, with `intent`, and with `other`. */
const byIntent = <T>(
  build: () => LoadedDocument,
  read: (document: LoadedDocument) => T,
  intent: Exclude<Intent, 'document'>,
  other: Exclude<Intent, 'document'>,
): Outcome<T> => ({
  document: converted(build, 'document', read),
  intent: converted(build, intent, read),
  other: converted(build, other, read),
});

const saved = (document: LoadedDocument): Uint8Array => document.save().toBytes();

interface Attempt {
  readonly convert: () => void;
  /** Whether the document saves to the bytes it saved to before `convert` ran. */
  readonly unchanged: () => boolean;
}

const attempt = (build: () => LoadedDocument): Attempt => {
  const document = build();
  const before = saved(document);
  return {
    convert: () => {
      convertToCmyk(document, FULL);
    },
    unchanged: () => {
      const after = saved(document);
      return after.length === before.length && after.every((byte, index) => byte === before[index]);
    },
  };
};

const SHARED = { constructor: UnsupportedFeatureError, reason: 'shared-carrier' } as const;
const SHARED_MESSAGE = /convert it differently/u;

const glyph6 = (document: LoadedDocument): string => objectText(document, 6);

/** A page that shows glyph A of font 5, whose content is `paint`, with `content`; `page` and `extra` add page resources and objects. */
const shownGlyph =
  (content: string, paint = RED, page = '', extra: ReadonlyArray<TestObject> = []) =>
  (): LoadedDocument =>
    pdf(
      [{ page: `/Resources<</Font<</F 5 0 R>>${page}>>`, content }],
      [{ number: 5, body: type3('/A 6 0 R/B 7 0 R', '/Resources<<>>') }, glyph(6, paint), glyph(7, '0 0 1 1 re f'), ...extra],
    );

/** A form with Resources of its own that shows text in the font it inherits, painted before and after the page selects Type 3 font 5. */
const inheritedFontPdf = (): LoadedDocument =>
  pdf(
    [{ page: '/Resources<</Font<</F 5 0 R>>/XObject<</Fm 8 0 R>>>>', content: '/Perceptual ri /Fm Do /F 12 Tf /Fm Do' }],
    [{ number: 5, body: type3('/A 6 0 R', '/Resources<<>>') }, glyph(6, RED), { number: 8, body: streamBody(`${FORM}/Resources<<>>`, 'BT (A) Tj ET') }],
  );

describe('Type 3 glyphs shown in a graphics state', () => {
  // ISO 32000-1:2008, 9.6.5: "Aside from the CTM, the graphics state shall be inherited from the environment of the text-showing operator that caused the glyph description to be invoked."
  it('converts the colours of a glyph shown after an ri operator with that intent', () => {
    const outcome = byIntent(shownGlyph('/Perceptual ri BT /F 12 Tf (A) Tj ET'), glyph6, 'perceptual', 'relativeColorimetric');
    expect(outcome.document).toStrictEqual(outcome.intent);
    expect(outcome.document).not.toStrictEqual(outcome.other);
  });

  it('converts a glyph that a form shows in the font it inherits when content paints the form before selecting a font', () => {
    const outcome = byIntent(inheritedFontPdf, glyph6, 'perceptual', 'relativeColorimetric');
    expect(outcome.document).toStrictEqual(outcome.intent);
    expect(outcome.document).not.toStrictEqual(outcome.other);
  });

  it('converts the components a glyph sets without cs in the fill space of the text that shows it', () => {
    const document = shownGlyph('/CS1 cs BT /F 12 Tf (A) Tj ET', '0.2 0.3 0.4 sc 0 0 1 1 re f', `/ColorSpace<</CS1 ${CALRGB}>>`)();
    convertToCmyk(document, FULL);
    expect(afterMark(glyph6(document))).toBe(onPage(`/ColorSpace<</CS1 ${CALRGB}>>`, '/CS1 cs', '0.2 0.3 0.4 sc 0 0 1 1 re f'));
  });

  it('converts a glyph that a text-showing operator after a cs operator shows in the space that cs selected', () => {
    // Text-showing operators with different graphics states start their glyphs in different states, so they are not taken as one use.
    const document = pdf(
      [{ page: `/Resources<</ColorSpace<</CS1 ${CALRGB}>>/Font<</F 5 0 R>>>>`, content: 'BT /F 12 Tf (A) Tj /CS1 cs (B) Tj ET' }],
      [{ number: 5, body: type3('/A 6 0 R/B 7 0 R', '/Resources<<>>') }, glyph(6, '0 0 1 1 re f'), glyph(7, '0.2 0.3 0.4 sc 0 0 1 1 re f')],
    );
    convertToCmyk(document, FULL);
    expect(afterMark(objectText(document, 7))).toBe(onPage(`/ColorSpace<</CS1 ${CALRGB}>>`, '/CS1 cs', '0.2 0.3 0.4 sc 0 0 1 1 re f'));
  });

  it('converts a glyph that text in overprint mode 1 shows, which runs with the mode that neutralising the text selected', () => {
    // The page conversion brackets the text-showing operator with a graphics state that sets OPM 0 (ISO 32000-1:2008, 8.6.7), so the glyph runs with OPM 0 and needs no overprint states of its own.
    const build = shownGlyph('/Perceptual ri /GS1 gs 0 0 0 rg BT /F 12 Tf (A) Tj ET', '0 0 1 rg 0 0 1 1 re f', '/ExtGState<</GS1 8 0 R>>', [
      { number: 8, body: OVERPRINT },
    ]);
    const outcome = byIntent(build, glyph6, 'perceptual', 'relativeColorimetric');
    expect(outcome.document).toStrictEqual(outcome.intent);
    expect(outcome.document).not.toStrictEqual(outcome.other);
  });

  it('converts a glyph that only text in rendering mode 3 shows under a second intent with the intent of the text that paints it', () => {
    // ISO 32000-1:2008, 9.3.6: "Only a value of 3 for text rendering mode shall have any effect on text displayed in a Type 3 font", which then paints nothing.
    const outcome = byIntent(shownGlyph('BT /F 1 Tf (A) Tj ET /Perceptual ri BT 3 Tr /F 1 Tf (A) Tj ET'), glyph6, 'relativeColorimetric', 'perceptual');
    expect(outcome.document).toStrictEqual(outcome.intent);
    expect(outcome.document).not.toStrictEqual(outcome.other);
  });

  it('converts a glyph of a font without Resources with the colour space of the page, not of the form that selects the font', () => {
    // ISO 32000-1:2008, Table 112: such glyphs look names up "in the resource dictionary of the page on which the font is used".
    const document = pdf(
      [{ page: `/Resources<</ColorSpace<</CS1 ${CALRGB}>>/XObject<</Fm 8 0 R>>>>`, content: '/Fm Do' }],
      [
        { number: 5, body: type3('/A 6 0 R') },
        glyph(6, '/CS1 cs 0.2 0.3 0.4 sc 0 0 1 1 re f'),
        { number: 8, body: streamBody(`${FORM}/Resources<</ColorSpace<</CS1/DeviceRGB>>/Font<</F 5 0 R>>>>`, 'BT /F 12 Tf (A) Tj ET') },
      ],
    );
    convertToCmyk(document, FULL);
    expect(afterMark(glyph6(document))).toBe(onPage(`/ColorSpace<</CS1 ${CALRGB}>>`, '', '/CS1 cs 0.2 0.3 0.4 sc 0 0 1 1 re f'));
  });
});

const PAINTED_PATTERN = { number: 9, body: streamBody(`${PATTERN}/Resources<</Shading<</Sh1 ${SHADING}>>>>`, `/Sh1 sh ${RED}`) };

/** A 40 by 40 inline RGB image, which conversion moves to an image XObject that the form pass adds to the Resources of the form that draws it. */
const MOVED_IMAGE = `q BI /W 40 /H 40 /CS /RGB /BPC 8 /F /AHx ID ${'ff0000'.repeat(1600)}> EI Q`;

/** Form 8, with Resources that define pattern 9 as P and form 7, runs `content`; form 7, which has no Resources, paints with the P of the page's resources (ISO 32000-1:2008, 7.8.3). */
const OUTER_FORM = (content: string): ReadonlyArray<TestObject> => [
  { number: 8, body: streamBody(`${FORM}/Resources<</Pattern<</P 9 0 R>>/XObject<</In 7 0 R>>>>`, content) },
  { number: 7, body: streamBody(FORM, '/Pattern cs /P scn 0 0 5 5 re f') },
];

// ISO 32000-1:2008, 8.7.3.1 b): the pattern cell is painted after the reader "Installs the graphics state that was in effect at the beginning of the pattern's parent content stream", which 8.7.2 defines as "the content stream in which the pattern is defined as a resource", so a pattern that a page defines starts in the page's state wherever a form or glyph without Resources of its own paints it.
const patternPainters: ReadonlyArray<{
  painter: string;
  expected: Exclude<Intent, 'document'>;
  other: Exclude<Intent, 'document'>;
  page: string;
  content: string;
  objects: ReadonlyArray<TestObject>;
  tree?: string;
}> = [
  {
    painter: 'the page that defines it, after an ri operator',
    expected: 'relativeColorimetric',
    other: 'perceptual',
    page: '/Resources<</Pattern<</P 9 0 R>>>>',
    content: '/Perceptual ri /Pattern cs /P scn 0 0 5 5 re f',
    objects: [],
  },
  {
    painter: 'a form without Resources that the page paints after an ri operator',
    expected: 'relativeColorimetric',
    other: 'perceptual',
    page: '/Resources<</Pattern<</P 9 0 R>>/XObject<</Fm 8 0 R>>>>',
    content: '/Perceptual ri /Fm Do',
    objects: [{ number: 8, body: streamBody(FORM, '/Pattern cs /P scn 0 0 5 5 re f') }],
  },
  {
    painter: 'a form without Resources that the page paints after an ri operator and whose conversion gives it Resources of its own',
    expected: 'relativeColorimetric',
    other: 'perceptual',
    page: '/Resources<</Pattern<</P 9 0 R>>/XObject<</Fm 8 0 R>>>>',
    content: '/Perceptual ri /Fm Do',
    objects: [{ number: 8, body: streamBody(FORM, `/Pattern cs /P scn 0 0 5 5 re f ${MOVED_IMAGE}`) }],
  },
  {
    painter: 'a form without Resources that a page inheriting the pattern and the form from the Pages node paints after an ri operator',
    expected: 'relativeColorimetric',
    other: 'perceptual',
    page: '',
    content: '/Perceptual ri /Fm Do',
    objects: [{ number: 8, body: streamBody(FORM, '/Pattern cs /P scn 0 0 5 5 re f') }],
    tree: '/Resources<</Pattern<</P 9 0 R>>/XObject<</Fm 8 0 R>>>>',
  },
  {
    painter: 'a form with Resources that defines it, painted after an ri operator',
    expected: 'perceptual',
    other: 'relativeColorimetric',
    page: '/Resources<</XObject<</Fm 8 0 R>>>>',
    content: '/Perceptual ri /Fm Do',
    objects: [{ number: 8, body: streamBody(`${FORM}/Resources<</Pattern<</P 9 0 R>>>>`, '/Pattern cs /P scn 0 0 5 5 re f') }],
  },
  {
    painter: 'a form without Resources that a form with Resources paints after an ri operator, on a page that defines it as the form does',
    expected: 'relativeColorimetric',
    other: 'perceptual',
    page: '/Resources<</Pattern<</P 9 0 R>>/XObject<</Fm 8 0 R>>>>',
    content: '/Perceptual ri /Fm Do',
    objects: OUTER_FORM('/In Do'),
  },
  {
    painter: 'a glyph of a font without Resources shown after an ri operator',
    expected: 'relativeColorimetric',
    other: 'perceptual',
    page: '/Resources<</Pattern<</P 9 0 R>>/Font<</F 5 0 R>>>>',
    content: '/Perceptual ri BT /F 12 Tf (A) Tj ET',
    objects: [{ number: 5, body: type3('/A 6 0 R') }, glyph(6, '/Pattern cs /P scn 0 0 5 5 re f')],
  },
  {
    painter: 'a glyph of a font with Resources that define it, shown after an ri operator',
    expected: 'perceptual',
    other: 'relativeColorimetric',
    page: '/Resources<</Font<</F 5 0 R>>>>',
    content: '/Perceptual ri BT /F 12 Tf (A) Tj ET',
    objects: [{ number: 5, body: type3('/A 6 0 R', '/Resources<</Pattern<</P 9 0 R>>>>') }, glyph(6, '/Pattern cs /P scn 0 0 5 5 re f')],
  },
];

const patternResult = (document: LoadedDocument): ReadonlyArray<unknown> => [
  objectText(document, 9),
  functionValue(document, at(document, 9, ['Resources', 'Shading', 'Sh1'])),
];

/** A form with Resources that defines pattern 9 with content `paint`, painted by the page under two intents. */
const twoIntentPattern = (paint: string) => (): LoadedDocument =>
  pdf(
    [{ page: '/Resources<</XObject<</Fm 8 0 R>>>>', content: '/Fm Do /Perceptual ri /Fm Do' }],
    [
      { number: 8, body: streamBody(`${FORM}/Resources<</Pattern<</P 9 0 R>>>>`, '/Pattern cs /P scn 0 0 5 5 re f') },
      { number: 9, body: streamBody(`${PATTERN}/Resources<<>>`, paint) },
    ],
  );

/** A page that paints pattern 10, which has no Resources and paints red after `state` and then the page's direct shading Sh1 after an ri operator. */
const pageShadingPatternPdf = (state: string) => (): LoadedDocument =>
  pdf(
    [{ page: `/Resources<</Pattern<</P 10 0 R>>/Shading<</Sh1 ${SHADING}>>/ExtGState<</GS ${OVERPRINT}>>>>`, content: '/Pattern cs /P scn 0 0 5 5 re f' }],
    [{ number: 10, body: streamBody(PATTERN, `${state}${RED} /Perceptual ri /Sh1 sh`) }],
  );

/** The sample of the Sh1 that pattern 10's Resources hold, or the page's when it has none. */
const ownOrPageShadingSample = (document: LoadedDocument): ReadonlyArray<number> =>
  functionValue(document, at(document, 10, ['Resources', 'Shading', 'Sh1']) ?? at(document, 20, ['Resources', 'Shading', 'Sh1']));

/** A page that paints pattern 10, which has no Resources and selects the page's overprint state GS before painting red. */
const overprintPatternPdf = (): LoadedDocument =>
  pdf(
    [{ page: `/Resources<</Pattern<</P 10 0 R>>/ExtGState<</GS ${OVERPRINT}>>>>`, content: '/Pattern cs /P scn 0 0 5 5 re f' }],
    [{ number: 10, body: streamBody(PATTERN, `/GS gs ${RED}`) }],
  );

/** What a pattern paints before its colours, and whether its conversion then adds resources: nothing, overprint states, or an image XObject that a large inline image moves to. */
const PATTERN_ADDITIONS = [
  { adds: 'adds nothing', added: '', writes: false },
  { adds: 'adds overprint states', added: '/GS gs ', writes: true },
  { adds: 'adds an image XObject', added: `${MOVED_IMAGE} `, writes: true },
] as const;

/** A colour space that the Indexed or the spot pass converts in the resources that hold it, with the position of the space it converts in its array. */
const SCOPE_SPACES = [
  { kind: 'an Indexed space over DeviceRGB', space: '[/Indexed/DeviceRGB 0 <ff0000>]', base: 1 },
  {
    kind: 'a Separation space with a DeviceRGB alternate',
    space: '[/Separation/Spot/DeviceRGB <</FunctionType 2/Domain[0 1]/C0[1 1 1]/C1[1 0 0]/N 1>>]',
    base: 2,
  },
] as const;

/** Where a pattern without Resources finds its names: a document whose `resources` belong to the holder, which paints the pattern unless it is an appearance that only names it, and the object and keys at which the holder's Resources sit. */
const PATTERN_SCOPES: ReadonlyArray<{
  readonly holder: string;
  readonly build: (resources: string, objects: ReadonlyArray<TestObject>) => LoadedDocument;
  readonly location: readonly [number, ...Array<string>];
}> = [
  {
    holder: 'the page that paints it',
    build: (resources, objects) => pdf([{ page: `/Resources<<${resources}>>`, content: '/Pattern cs /P scn 0 0 5 5 re f' }], objects),
    location: [20],
  },
  ...['/Pattern cs /P scn 0 0 5 5 re f', '0 0 1 1 re f'].map(content => ({
    holder: content === '0 0 1 1 re f' ? 'an appearance that only names it' : 'an appearance that paints it',
    build: (resources: string, objects: ReadonlyArray<TestObject>) =>
      pdf(
        [{ page: '/Annots[13 0 R]', content: '0 0 1 1 re f' }],
        [
          { number: 13, body: '<</Type/Annot/Subtype/Square/Rect[0 0 10 10]/AP<</N 14 0 R>>>>' },
          { number: 14, body: streamBody(`${FORM}/Resources<<${resources}>>`, content) },
          ...objects,
        ],
      ),
    location: [14] as const,
  })),
  {
    holder: 'a form that paints it',
    build: (resources, objects) =>
      pdf(
        [{ page: '/Resources<</XObject<</Fm 8 0 R>>>>', content: '/Fm Do' }],
        [{ number: 8, body: streamBody(`${FORM}/Resources<<${resources}>>`, '/Pattern cs /P scn 0 0 5 5 re f') }, ...objects],
      ),
    location: [8],
  },
  {
    holder: 'a Type 3 font stored in the page resources whose glyph paints it',
    build: (resources, objects) =>
      pdf(
        [{ page: `/Resources<</Font<</F ${type3('/A 6 0 R', `/Resources<<${resources}>>`)}>>>>`, content: 'BT /F 12 Tf (A) Tj ET' }],
        [glyph(6, '/Pattern cs /P scn 0 0 1 1 re f'), ...objects],
      ),
    location: [20, 'Resources', 'Font', 'F'],
  },
  {
    holder: 'an indirect Type 3 font whose glyph paints it',
    build: (resources, objects) =>
      pdf(
        [{ page: '/Resources<</Font<</F 5 0 R>>>>', content: 'BT /F 12 Tf (A) Tj ET' }],
        [{ number: 5, body: type3('/A 6 0 R', `/Resources<<${resources}>>`) }, glyph(6, '/Pattern cs /P scn 0 0 1 1 re f'), ...objects],
      ),
    location: [5],
  },
];

describe('coloured tiling patterns', () => {
  it.each(patternPainters)('converts the colours and samples the shading of a pattern that $painter paints with its start intent', fixture => {
    const build = (): LoadedDocument => pdf([{ page: fixture.page, content: fixture.content }], [...fixture.objects, PAINTED_PATTERN], {}, fixture.tree);
    const outcome = byIntent(build, patternResult, fixture.expected, fixture.other);
    expect(outcome.document).toStrictEqual(outcome.intent);
    expect(outcome.document).not.toStrictEqual(outcome.other);
  });

  it.each([RED, '/Sh1 sh 0 0 0 1 k 0 0 1 1 re f'])(
    'converts a pattern that the page defines in the page’s start state when a form with Resources that defines it too, painted under two intents, paints it through a form without Resources, with content %s',
    content => {
      const build = (): LoadedDocument =>
        pdf(
          [{ page: '/Resources<</Pattern<</P 9 0 R>>/XObject<</Fm 8 0 R>>>>', content: '/Fm Do /Perceptual ri /Fm Do' }],
          [...OUTER_FORM('/RelativeColorimetric ri /In Do'), { number: 9, body: streamBody(`${PATTERN}/Resources<</Shading<</Sh1 ${SHADING}>>>>`, content) }],
        );
      const outcome = byIntent(build, patternResult, 'relativeColorimetric', 'perceptual');
      expect(outcome.document).toStrictEqual(outcome.intent);
      expect(outcome.document).not.toStrictEqual(outcome.other);
    },
  );

  it('refuses a pattern that a form with Resources defines when the page paints the form under two intents and the pattern sets an RGB colour', () => {
    const run = attempt(twoIntentPattern(RED));
    expect(run.convert).toThrow(expect.objectContaining(SHARED));
    expect(run.convert).toThrow(SHARED_MESSAGE);
    expect(run.unchanged()).toBe(true);
    const document = twoIntentPattern('0 0 0 1 k 0 0 1 1 re f')();
    convertToCmyk(document, FULL);
    expect(objectText(document, 9)).toBe('0 0 0 1 k 0 0 1 1 re f');
  });

  it('converts a form that paints a pattern whose content paints the form again', () => {
    const document = pdf(
      [{ page: '/Resources<</XObject<</Fm 8 0 R>>>>', content: '/Fm Do' }],
      [
        { number: 8, body: streamBody(`${FORM}/Resources<</Pattern<</P 9 0 R>>>>`, `/Pattern cs /P scn 0 0 5 5 re f ${RED}`) },
        { number: 9, body: streamBody(`${PATTERN}/Resources<</XObject<</Fm 8 0 R>>>>`, '/Fm Do') },
      ],
    );
    convertToCmyk(document, FULL);
    expect(objectText(document, 8)).toBe(`/Pattern cs /P scn 0 0 5 5 re f ${onPage('', '', RED)}`);
  });

  it.each([
    { glyph: 'fills its shape, shown in rendering mode 1', expected: 'perceptual', other: 'relativeColorimetric', mode: '1', paint: '0 0 1 1 re f' },
    { glyph: 'only strokes its shape, shown in rendering mode 0', expected: 'relativeColorimetric', other: 'perceptual', mode: '0', paint: '0 0 m 1 1 l S' },
  ] as const)(
    'converts a pattern that a form with Resources defines and fills text with in the intent the form starts with only where a d1 glyph that $glyph paints it',
    ({ expected, other, mode, paint }) => {
      // ISO 32000-1:2008, 9.3.6: "Only a value of 3 for text rendering mode shall have any effect on text displayed in a Type 3 font", so its glyph paints its shape as its own operators do; a pattern that nothing paints keeps the default state.
      const build = (): LoadedDocument =>
        pdf(
          [{ page: '/Resources<</XObject<</Fm 8 0 R>>>>', content: '/Perceptual ri /Fm Do' }],
          [
            { number: 5, body: type3('/A 6 0 R', '/Resources<<>>') },
            { number: 6, body: streamBody('', `1000 0 0 0 1000 1000 d1 ${paint}`) },
            {
              number: 8,
              body: streamBody(`${FORM}/Resources<</Pattern<</P 9 0 R>>/Font<</F 5 0 R>>>>`, `/Pattern cs /P scn BT ${mode} Tr /F 12 Tf (A) Tj ET`),
            },
            PAINTED_PATTERN,
          ],
        );
      const outcome = byIntent(build, patternResult, expected, other);
      expect(outcome.document).toStrictEqual(outcome.intent);
      expect(outcome.document).not.toStrictEqual(outcome.other);
    },
  );

  it('converts a pattern that text after a Tr outside 0 to 7 fills with in the intent the text is painted in, as the rendering mode in force before it fills', () => {
    // ISO 32000-1:2008, 9.3.6, Table 106.
    const outcome = byIntent(
      () =>
        pdf(
          [{ page: '/Resources<</XObject<</Fm 8 0 R>>>>', content: '/Perceptual ri /Fm Do' }],
          [
            {
              number: 8,
              body: streamBody(
                `${FORM}/Resources<</Pattern<</P 9 0 R>>/Font<</F<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>>>>>`,
                '/Pattern cs /P scn BT 9 Tr /F 12 Tf (A) Tj ET',
              ),
            },
            PAINTED_PATTERN,
          ],
        ),
      patternResult,
      'perceptual',
      'relativeColorimetric',
    );
    expect(outcome.document).toStrictEqual(outcome.intent);
    expect(outcome.document).not.toStrictEqual(outcome.other);
  });

  it('converts a pattern without Resources with the resources of the page that paints it as the Indexed pass leaves them', () => {
    // The Indexed pass replaces the page's resources, and with them the ColorSpace category object that the pattern's CS1 resolved in before.
    const paint = `/CS1 cs 0 sc 0 0 1 1 re f ${RED}`;
    const document = pdf(
      [{ page: '/Resources 40 0 R', content: '/Pattern cs /P scn 0 0 5 5 re f' }],
      [
        { number: 10, body: streamBody(PATTERN, `%mark\n${paint}`) },
        { number: 40, body: '<</ColorSpace 41 0 R/Pattern<</P 10 0 R>>>>' },
        { number: 41, body: '<</CS1[/Indexed/DeviceRGB 0 <ff0000>]>>' },
      ],
    );
    convertToCmyk(document, FULL);
    expect(afterMark(objectText(document, 10))).toBe(onPage('/ColorSpace<</CS1[/Indexed/DeviceRGB 0 <ff0000>]>>', '', paint));
  });

  // The Indexed and spot passes replace the resources of the page or carrier that holds the pattern's scope, and with them the ColorSpace category object that CS1 resolved in before; the pattern must take its names, and any Resources written for it, from the scope as those passes leave it.
  it.each(PATTERN_SCOPES.flatMap(scope => SCOPE_SPACES.flatMap(space => PATTERN_ADDITIONS.map(addition => ({ ...scope, ...space, ...addition })))))(
    'converts a pattern without Resources in the resources of $holder, which hold $kind, when its conversion $adds',
    ({ build, location, space, base, added, writes }) => {
      const paint = `${added}/CS1 cs 0 sc 0 0 1 1 re f ${RED}`;
      const document = build(`/ColorSpace 41 0 R/Pattern<</P 10 0 R>>/ExtGState<</GS ${OVERPRINT}>>`, [
        { number: 10, body: streamBody(PATTERN, `%mark\n${paint}`) },
        { number: 41, body: `<</CS1 ${space}>>` },
      ]);
      convertToCmyk(document, FULL);
      const [holder, ...keys] = location;
      const converted = at(document, holder, [...keys, 'Resources', 'ColorSpace', 'CS1']);
      expect([
        afterMark(objectText(document, 10)),
        resolvedValue(document, at(document, 10, ['Resources', 'ColorSpace', 'CS1'])),
        converted?.kind === 'array' ? converted.items[base] : undefined,
      ]).toStrictEqual([
        onPage(`/ColorSpace<</CS1 ${space}>>/ExtGState<</GS ${OVERPRINT}>>`, '', paint),
        writes ? resolvedValue(document, converted) : undefined,
        pdfName('DeviceCMYK'),
      ]);
    },
  );

  it.each([
    { adds: 'adds nothing', state: '' },
    { adds: 'adds overprint states', state: '/GS gs ' },
  ])('samples the page shading that a pattern without Resources paints after an ri operator with that intent when its conversion $adds', ({ state }) => {
    const outcome = byIntent(pageShadingPatternPdf(state), ownOrPageShadingSample, 'perceptual', 'relativeColorimetric');
    expect(outcome.document).toStrictEqual(outcome.intent);
    expect(outcome.document).not.toStrictEqual(outcome.other);
  });

  it('converts a pattern without Resources whose conversion adds overprint states with the resources it paints in when the carrier pass plans it alone, and refuses a plan that the form pass did not give it Resources from', () => {
    const alone = overprintPatternPdf();
    const planned = overprintPatternPdf();
    expect(convertOtherCarriers(alone, PASS).patterns).toBe(1);
    expect(at(alone, 10, ['Resources', 'ExtGState', 'GS'])).toStrictEqual(at(alone, 20, ['Resources', 'ExtGState', 'GS']));
    expect(() => convertOtherCarriers(planned, PASS, scanPaint(planned, PASS))).toThrow(ValidationError);
  });

  it('leaves an uncoloured pattern and a d1 glyph as they are', () => {
    // ISO 32000-1:2008, Table 75: an uncoloured pattern's content "shall not invoke operators that specify colours"; Table 113: in a d1 glyph "any use of such operators shall be ignored".
    const document = pdf(
      [
        {
          page: '/Resources<</ColorSpace<</PCS[/Pattern/DeviceGray]>>/Pattern<</P 9 0 R>>/Font<</F 5 0 R>>>>',
          content: '/PCS cs 0.5 /P scn 0 0 5 5 re f BT /F 12 Tf (A) Tj ET',
        },
      ],
      [
        { number: 5, body: type3('/A 6 0 R') },
        { number: 6, body: streamBody('', `1000 0 0 0 1000 1000 d1 ${RED}`) },
        { number: 9, body: streamBody(`${PATTERN.replace('PaintType 1', 'PaintType 2')}/Resources<<>>`, RED) },
      ],
    );
    convertToCmyk(document, FULL);
    expect([glyph6(document), objectText(document, 9)]).toStrictEqual([`1000 0 0 0 1000 1000 d1 ${RED}`, RED]);
  });
});

/** A page with `resources` that paints form 8 after an ri operator; form 8 has Resources of its own with `formResources` and paints form 7, which has no Resources and runs `paint` after a mark. */
const nestedInheritingPdf =
  (resources: string, formResources: string, paint: string, objects: ReadonlyArray<TestObject> = []) =>
  (): LoadedDocument =>
    pdf(
      [{ page: `/Resources<<${resources}/XObject<</G 8 0 R>>>>`, content: '/Perceptual ri /G Do' }],
      [
        { number: 8, body: streamBody(`${FORM}/Resources<<${formResources}/XObject<</In 7 0 R>>>>`, '/In Do') },
        { number: 7, body: streamBody(FORM, `%mark\n${paint}`) },
        ...objects,
      ],
    );

const GAMMA_ONE = '[/CalRGB<</WhitePoint[0.9505 1 1.089]>>]';

/** The object that the first Do operator of `text` names in the resources of `holder`. */
const throughDo = (document: LoadedDocument, holder: PdfObject | undefined, text: string): PdfObject | undefined => {
  const name = /\/(\S+) Do/u.exec(text)?.[1] ?? '';
  const resources = deref(document, entriesOf(holder)?.get(pdfName('Resources').bytes));
  return deref(document, entriesOf(deref(document, entriesOf(resources)?.get(pdfName('XObject').bytes)))?.get(pdfName(name).bytes));
};

/** What page `index` paints, after the mark, through the form its content paints and the form that form paints. */
const pageThroughForms = (document: LoadedDocument, index: number): string => {
  const outer = throughDo(document, document.get(pdfReference(20 + 2 * index, 0)), pageText(document, index));
  return afterMark(streamText(document, throughDo(document, outer, streamText(document, outer))));
};

/** Two pages whose resources name `CALRGB` and `GAMMA_ONE` as CS1 and paint `painter`, which has Resources of its own that name form 7, without Resources, as In, and paints it; form 7 converts CS1_PAINT. */
const twoPageInheritingPdf = (painter: 'a form' | 'a pattern' | 'an appearance') => (): LoadedDocument =>
  pdf(
    [CALRGB, GAMMA_ONE].map(space => ({
      page: `/Resources<</ColorSpace<</CS1 ${space}>>${painter === 'a pattern' ? '/Pattern<</P 9 0 R>>' : '/XObject<</G 8 0 R>>'}>>${painter === 'an appearance' ? '/Annots[13 0 R]' : ''}`,
      content: { 'a form': '/G Do', 'a pattern': '/Pattern cs /P scn 0 0 5 5 re f', 'an appearance': '0 0 1 1 re f' }[painter],
    })),
    [
      { number: 7, body: streamBody(FORM, `%mark\n${CS1_PAINT}`) },
      { number: 8, body: streamBody(`${FORM}/Resources<</XObject<</In 7 0 R>>>>`, '/In Do') },
      { number: 9, body: streamBody(`${PATTERN}/Resources<</XObject<</In 7 0 R>>>>`, '/In Do') },
      { number: 13, body: '<</Type/Annot/Subtype/Square/Rect[0 0 10 10]/AP<</N 14 0 R>>>>' },
      { number: 14, body: streamBody(`${FORM}/Resources<</XObject<</In 7 0 R>>>>`, '/In Do') },
    ],
  );

/** A page that paints form 9, which has no Resources and paints Sh after a Perceptual ri operator, and paints shading 8 as Sh2; pattern 10, which nothing paints, names form 9 in resources whose Sh is shading 8. */
const unpaintedShadingFormPdf = (): LoadedDocument =>
  pdf(
    [{ page: '/Resources<</XObject<</G 9 0 R>>/Shading<</Sh 7 0 R/Sh2 8 0 R>>/Pattern<</P 10 0 R>>>>', content: '/G Do /Sh2 sh' }],
    [
      { number: 7, body: SHADING },
      { number: 8, body: SHADING },
      { number: 9, body: streamBody(FORM, '/Perceptual ri /Sh sh') },
      { number: 10, body: streamBody(`${PATTERN}/Resources<</XObject<</G 9 0 R>>/Shading<</Sh 8 0 R>>>>`, '/G Do') },
    ],
  );

// ISO 32000-1:2008, 7.8.3: the resources that forms without Resources of their own reference "shall be inherited from the resource dictionary of the page on which they are used", whatever content paints them.
describe('forms without Resources painted by content with Resources of its own', () => {
  it('gives each page that paints a form with Resources the conversion of the form without Resources it paints that the page’s colour space gives', () => {
    const document = twoPageInheritingPdf('a form')();
    convertToCmyk(document, FULL);
    expect([pageThroughForms(document, 0), pageThroughForms(document, 1)]).toStrictEqual([
      onPage(`/ColorSpace<</CS1 ${CALRGB}>>`, '', CS1_PAINT),
      onPage(`/ColorSpace<</CS1 ${GAMMA_ONE}>>`, '', CS1_PAINT),
    ]);
  });

  it('gives each page the conversion of a form that its own ColorSpace resource named RGB gives', () => {
    // ISO 32000-1:2008, 8.6.8, Table 74: cs looks the name RGB up in the ColorSpace resources.
    const paint = '/RGB cs 0.2 0.3 0.4 sc 0 0 1 1 re f';
    const spaces = [CALRGB, GAMMA_ONE].map(space => `/ColorSpace<</RGB ${space}>>`);
    const document = pdf(
      spaces.map(space => ({ page: `/Resources<<${space}/XObject<</F 7 0 R>>>>`, content: '/F Do' })),
      [{ number: 7, body: streamBody(FORM, `%mark\n${paint}`) }],
    );
    convertToCmyk(document, FULL);
    const painted = spaces.map((_, index) =>
      afterMark(streamText(document, throughDo(document, document.get(pdfReference(20 + 2 * index, 0)), pageText(document, index)))),
    );
    expect(painted).toStrictEqual(spaces.map(space => onPage(space, '', paint)));
  });

  it.each(['a pattern', 'an appearance'] as const)(
    'refuses %s with Resources that pages whose colour spaces differ paint when the form without Resources it paints converts differently on each',
    painter => {
      const run = attempt(twoPageInheritingPdf(painter));
      expect(run.convert).toThrow(expect.objectContaining(SHARED));
      expect(run.unchanged()).toBe(true);
    },
  );

  it('converts a form without Resources that a form with Resources paints with the colour space of the page, not of the form that paints it', () => {
    const document = nestedInheritingPdf(`/ColorSpace<</CS1 ${CALRGB}>>`, `/ColorSpace<</CS1 ${GAMMA_ONE}>>`, CS1_PAINT)();
    convertToCmyk(document, FULL);
    expect(afterMark(objectText(document, 7))).toBe(onPage(`/ColorSpace<</CS1 ${CALRGB}>>`, '/Perceptual ri', CS1_PAINT));
  });

  it('samples a shading pattern that the page defines, which a form without Resources painted by a form with Resources selects, with the intent the page starts with', () => {
    const build = nestedInheritingPdf('/Pattern<</SP 9 0 R>>', '/Pattern<</SP 9 0 R>>', '/Pattern cs /SP scn 0 0 5 5 re f', [
      { number: 9, body: `<</PatternType 2/Shading ${SHADING}>>` },
    ]);
    const outcome = byIntent(build, patternSample, 'relativeColorimetric', 'perceptual');
    expect(outcome.document).toStrictEqual(outcome.intent);
    expect(outcome.document).not.toStrictEqual(outcome.other);
  });

  it('converts a form without Resources that only a pattern nothing paints paints with the colour space of the pattern, as before', () => {
    const document = pdf(
      [{ page: `/Resources<</ColorSpace<</CS1 ${CALRGB}>>/Pattern<</P 9 0 R>>>>`, content: '0 0 1 1 re f' }],
      [
        { number: 9, body: streamBody(`${PATTERN}/Resources<</ColorSpace<</CS1 ${GAMMA_ONE}>>/XObject<</In 7 0 R>>>>`, '/In Do') },
        { number: 7, body: streamBody(FORM, `${CS1_PAINT} ${RED}`) },
      ],
    );
    convertToCmyk(document, FULL);
    // Recorded from the conversion before painted content was followed.
    expect(objectText(document, 7)).toBe('/DeviceCMYK cs 0.75128 0 0.33505 0.09224 sc 0 0 1 1 re f 0 0.9477 0.96311 0.00032 k 0 0 1 1 re f');
  });

  // The pattern paints nothing, and its Do operator names the original of the form, which the page paints and converts.
  it('converts a form without Resources that the page paints with the page’s colour space when a pattern that nothing paints names it in resources without that colour space', () => {
    const paint = '/CS1 cs 0.5 0.2 0.1 sc 0 0 1 1 re f';
    const document = pdf(
      [{ page: `/Resources<</ColorSpace<</CS1 ${CALRGB}>>/XObject<</G 9 0 R>>/Pattern<</P 10 0 R>>>>`, content: '/G Do' }],
      [
        { number: 9, body: streamBody(FORM, paint) },
        { number: 10, body: streamBody(`${PATTERN}/Resources<</XObject<</G 9 0 R>>>>`, '/G Do') },
      ],
    );
    convertToCmyk(document, FULL);
    expect(objectText(document, 9)).toBe(onPage(`/ColorSpace<</CS1 ${CALRGB}>>`, '', paint));
  });

  // Form 9 paints the page's Sh, shading 7, perceptually; in the resources of pattern 10, which nothing paints, its Sh would be shading 8, which the page paints relatively, but the page paints form 9, so content that nothing paints does not paint it again.
  it('samples a shading by the intent the page paints it with when a form the page paints would paint it under another in the resources of a pattern that nothing paints', () => {
    const outcome = byIntent(
      unpaintedShadingFormPdf,
      document => functionValue(document, document.get(pdfReference(8, 0))),
      'relativeColorimetric',
      'perceptual',
    );
    expect(outcome.document).toStrictEqual(outcome.intent);
    expect(outcome.document).not.toStrictEqual(outcome.other);
  });

  it('refuses a form without Resources that names a colour space only the form with Resources that paints it defines, and leaves the document unchanged', () => {
    const run = attempt(nestedInheritingPdf('', `/ColorSpace<</CS1 ${CALRGB}>>`, CS1_PAINT));
    expect(run.convert).toThrow(expect.objectContaining({ constructor: ValidationError, reason: 'color-space' }));
    expect(run.unchanged()).toBe(true);
  });
});

/** Shading pattern 9 with `extGState` in its dictionary, on a page with `page` and `content`. */
const shadingPattern = (extGState: string, page: string, content: string, objects: ReadonlyArray<TestObject>) => (): LoadedDocument =>
  pdf([{ page, content }], [...objects, { number: 9, body: `<</PatternType 2/Shading ${SHADING}${extGState}>>` }]);
const SHADING_FORM = [{ number: 8, body: streamBody(`${FORM}/Resources<</Pattern<</SP 9 0 R>>>>`, '/Pattern cs /SP scn 0 0 5 5 re f') }];
const patternSample = (document: LoadedDocument): ReadonlyArray<number> => functionValue(document, at(document, 9, ['Shading']));

/** A page that selects shading pattern 9 of shading 7, paints XObject 30, which `objects` defines, and then paints shading 7 after an ri operator. */
const patternThenShading = (objects: ReadonlyArray<TestObject>) => (): LoadedDocument =>
  pdf(
    [{ page: '/Resources<</Pattern<</SP 9 0 R>>/Shading<</Sh 7 0 R>>/XObject<</X 30 0 R>>>>', content: '/Pattern cs /SP scn /X Do /Perceptual ri /Sh sh' }],
    [{ number: 7, body: SHADING }, { number: 9, body: '<</PatternType 2/Shading 7 0 R>>' }, ...objects],
  );

/** Form 31, which fills with the colour it inherits. */
const INHERITING_FORM = { number: 31, body: streamBody(`${FORM}/Resources<<>>`, '0 0 1 1 re f') };

/** A page that shows text in Helvetica with `text` and then paints shading 7, which shading pattern 9 holds, after an ri operator. */
const textThenShading = (text: string) => (): LoadedDocument =>
  pdf(
    [{ page: '/Resources<</Pattern<</SP 9 0 R>>/Shading<</Sh 7 0 R>>/Font<</F 10 0 R>>>>', content: `BT /F 12 Tf ${text} ET /Perceptual ri /Sh sh` }],
    [
      { number: 7, body: SHADING },
      { number: 9, body: '<</PatternType 2/Shading 7 0 R>>' },
      { number: 10, body: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>' },
    ],
  );

const shadingSample = (document: LoadedDocument): ReadonlyArray<number> => functionValue(document, document.get(pdfReference(7, 0)));

/** A page that strokes with a shading pattern of shading 7 while it shows d1 glyph 6, whose shape is `procedure`, of font 5 with `resources`, and then paints the shading with sh after an ri operator; the page names `named`, an image mask unless given, as M. */
const strokedGlyphThenShading =
  (procedure: string, resources: string, named = MASK_IMAGE) =>
  (): LoadedDocument =>
    pdf(
      [
        {
          page: '/Resources<</Pattern<</SP 9 0 R>>/Shading<</Sh 7 0 R>>/Font<</F 5 0 R>>/XObject<</M 30 0 R>>>>',
          content: '/Pattern CS /SP SCN BT /F 12 Tf (A) Tj ET /Perceptual ri /Sh sh',
        },
      ],
      [
        { number: 5, body: type3('/A 6 0 R', resources) },
        { number: 6, body: streamBody('', `1000 0 0 0 1000 1000 d1 ${procedure}`) },
        { number: 7, body: SHADING },
        { number: 9, body: '<</PatternType 2/Shading 7 0 R>>' },
        { number: 30, body: named },
      ],
    );

/** Pages with resource dictionary 40 or 41 that run `content`, in which form 10 shows d1 glyph 6 of font 5, which has no Resources and paints Im, an image mask in 40 and an image in 41; both name tiling pattern 13 as T, shading pattern 12 of shading 7 as S, and shading 7 as Sh. */
const stencilPagesPdf = (pages: ReadonlyArray<{ readonly resources: 40 | 41; readonly content: string }>) => (): LoadedDocument =>
  pdf(
    pages.map(({ resources, content }) => ({ page: `/Resources ${String(resources)} 0 R`, content })),
    [
      ...[
        { number: 40, image: 31 },
        { number: 41, image: 32 },
      ].map(({ number, image }) => ({
        number,
        body: `<</XObject<</Fm 10 0 R/Im ${String(image)} 0 R>>/Pattern<</T 13 0 R/S 12 0 R>>/Shading<</Sh 7 0 R>>/Font<</F 5 0 R>>>>`,
      })),
      { number: 10, body: streamBody(`${FORM}/Resources<</Font<</F 5 0 R>>>>`, 'BT /F 12 Tf (A) Tj ET') },
      { number: 5, body: type3('/A 6 0 R') },
      { number: 6, body: streamBody('', '1000 0 0 0 1000 1000 d1 /Im Do') },
      { number: 7, body: SHADING },
      { number: 31, body: MASK_IMAGE },
      { number: 32, body: grayPixel(1) },
      { number: 13, body: streamBody(`${PATTERN}/Resources<<>>`, '0 0 1 1 re f') },
      { number: 12, body: '<</PatternType 2/Shading 7 0 R>>' },
    ],
  );

/** A page that strokes with shading pattern 9 of shading 7 while it shows d1 glyph 6 of font 5, which paints form 10 of the font's Resources, and then paints the shading with sh after an ri operator; form 10 paints Inner, which its own Resources name or, when `own` is false, the page's, as form 11, which runs `inner` with Resources `resources`. */
const nestedStencilPdf =
  (own: boolean, inner: string, resources = '') =>
  (): LoadedDocument =>
    pdf(
      [
        {
          page: `/Resources<</Pattern<</SP 9 0 R>>/Shading<</Sh 7 0 R>>/Font<</F 5 0 R>>${own ? '' : '/XObject<</Inner 11 0 R>>'}>>`,
          content: '/Pattern CS /SP SCN BT /F 12 Tf (A) Tj ET /Perceptual ri /Sh sh',
        },
      ],
      [
        { number: 5, body: type3('/A 6 0 R', '/Resources<</XObject<</Outer 10 0 R>>>>') },
        { number: 6, body: streamBody('', '1000 0 0 0 1000 1000 d1 /Outer Do') },
        { number: 7, body: SHADING },
        { number: 9, body: '<</PatternType 2/Shading 7 0 R>>' },
        { number: 10, body: streamBody(`${FORM}${own ? '/Resources<</XObject<</Inner 11 0 R>>>>' : ''}`, '/Inner Do') },
        { number: 11, body: streamBody(`${FORM}/Resources<<${resources}>>`, inner) },
      ],
    );

/** Pages with resource dictionary 40 or 41 that run `content`, in which form 14 shows d1 glyph 6 of font 5, whose Resources name form 10, without Resources, as Outer; form 10 runs `outer`, which paints Inner, which 40 names as form 11, which strokes, and 41 as form 13, which fills; both name tiling pattern 12 as T, shading pattern 9 of shading 7 as S and shading 7 as Sh. */
const nestedStencilPagesPdf =
  (pages: ReadonlyArray<{ readonly resources: 40 | 41; readonly content: string }>, outer = '/Inner Do') =>
  (): LoadedDocument =>
    pdf(
      pages.map(({ resources, content }) => ({ page: `/Resources ${String(resources)} 0 R`, content })),
      [
        ...[
          { number: 40, inner: 11 },
          { number: 41, inner: 13 },
        ].map(({ number, inner }) => ({
          number,
          body: `<</XObject<</Fm 14 0 R/Inner ${String(inner)} 0 R>>/Pattern<</T 12 0 R/S 9 0 R>>/Shading<</Sh 7 0 R>>>>`,
        })),
        { number: 14, body: streamBody(`${FORM}/Resources<</Font<</F 5 0 R>>>>`, 'BT /F 12 Tf (A) Tj ET') },
        { number: 5, body: type3('/A 6 0 R', '/Resources<</XObject<</Outer 10 0 R>>>>') },
        { number: 6, body: streamBody('', '1000 0 0 0 1000 1000 d1 /Outer Do') },
        { number: 7, body: SHADING },
        { number: 9, body: '<</PatternType 2/Shading 7 0 R>>' },
        { number: 10, body: streamBody(FORM, outer) },
        { number: 11, body: streamBody(`${FORM}/Resources<<>>`, '0 0 m 1 1 l S') },
        { number: 13, body: streamBody(`${FORM}/Resources<<>>`, '0 0 1 1 re f') },
        { number: 12, body: streamBody(`${PATTERN}/Resources<<>>`, '0 0 1 1 re f') },
      ],
    );

/** The steps of repeated work that the plan scan charges for four pages, with equal resource dictionaries of their own, that paint a form whose text under overprint mode 1 is in a font without Resources, of which the glyph runs `selected`. */
const pageGlyphSteps = (selected: string): number =>
  scanPaint(
    pdf(
      Array.from({ length: 4 }, () => ({ page: `/Resources<</XObject<</Fm 8 0 R>>/ExtGState<</S0<<>>/S1<<>>/S2<<>>>>>>`, content: '/Fm Do' })),
      [
        { number: 5, body: type3('/A 6 0 R') },
        { number: 6, body: streamBody('', `1000 0 d0 ${selected} 0 0 1 1 re f`) },
        { number: 8, body: streamBody(`${FORM}/Resources<</ExtGState<</GS ${OVERPRINT}>>/Font<</F 5 0 R>>>>`, '/GS gs 0 0 0 rg /F 1 Tf (A) Tj') },
      ],
    ),
    PASS,
  ).budget.used;

const INTENT_GLYPH = '1000 0 d0 BI /W 1 /H 1 /BPC 8 /CS /C ID \u0000 EI';

/** The steps of repeated work that the plan scan charges for a glyph that two pages show under two intents, whose inline image names an Indexed space over `base`. */
const intentGlyphSteps = (base: 'DeviceRGB' | 'DeviceGray'): number =>
  scanPaint(
    pdf(
      ['', '/AbsoluteColorimetric ri '].map(intent => ({ page: '/Resources<</Font<</F 5 0 R>>>>', content: `${intent}/F 1 Tf (A) Tj` })),
      [
        { number: 5, body: type3('/A 6 0 R', `/Resources<</ColorSpace<</C[/Indexed/${base} 0<${base === 'DeviceRGB' ? 'E6E6FF' : 'E6'}>]>>>>`) },
        { number: 6, body: streamBody('', INTENT_GLYPH) },
      ],
    ),
    PASS,
  ).budget.used;

/** The steps of repeated work that the plan scan of two pages of `nestedStencilPagesPdf` that paint form 14 charges, with form 10 running `outer`. */
const nestedStencilSteps = (outer: string): number =>
  scanPaint(
    nestedStencilPagesPdf(
      [
        { resources: 40, content: '/Fm Do' },
        { resources: 41, content: '/Fm Do' },
      ],
      outer,
    )(),
    PASS,
  ).budget.used;

describe('shading patterns', () => {
  // ISO 32000-1:2008, 11.6.7: a pattern's parameters "shall be initialized to their values at the beginning of the content stream ... in which the pattern shall be defined as a resource", augmented by its ExtGState (Table 76).
  it('samples a shading pattern defined in a form with the intent the form starts with', () => {
    const outcome = byIntent(
      shadingPattern('', '/Resources<</XObject<</Fm 8 0 R>>>>', '/Perceptual ri /Fm Do', SHADING_FORM),
      patternSample,
      'perceptual',
      'relativeColorimetric',
    );
    expect(outcome.document).toStrictEqual(outcome.intent);
    expect(outcome.document).not.toStrictEqual(outcome.other);
  });

  it('samples a shading pattern with the intent its ExtGState selects', () => {
    const build = shadingPattern('/ExtGState<</RI/Saturation>>', '/Resources<</XObject<</Fm 8 0 R>>>>', '/Perceptual ri /Fm Do', SHADING_FORM);
    const outcome = byIntent(build, patternSample, 'saturation', 'perceptual');
    expect(outcome.document).toStrictEqual(outcome.intent);
    expect(outcome.document).not.toStrictEqual(outcome.other);
  });

  it('samples a shading pattern that the page defines with the intent the page starts with', () => {
    const build = shadingPattern('', '/Resources<</Pattern<</SP 9 0 R>>>>', '/Perceptual ri /Pattern cs /SP scn 0 0 5 5 re f', []);
    const outcome = byIntent(build, patternSample, 'relativeColorimetric', 'perceptual');
    expect(outcome.document).toStrictEqual(outcome.intent);
    expect(outcome.document).not.toStrictEqual(outcome.other);
  });

  // ISO 32000-1:2008, 7.3.7 and 7.3.10: an entry whose value is null, as a reference to a missing object is, is treated as absent.
  it.each([
    { form: 'a form without Resources', resources: '', content: '/Pattern cs /SP scn 0 0 5 5 re f' },
    {
      form: 'a form without Resources whose conversion gives it Resources of its own',
      resources: '',
      content: `/Pattern cs /SP scn 0 0 5 5 re f ${MOVED_IMAGE}`,
    },
    {
      form: 'a form whose Resources is a reference to a missing object and whose conversion gives it Resources of its own',
      resources: '/Resources 99 0 R',
      content: `/Pattern cs /SP scn 0 0 5 5 re f ${MOVED_IMAGE}`,
    },
  ])('samples a shading pattern that the page defines with the intent the page starts with where $form selects it', ({ resources, content }) => {
    const form = [{ number: 8, body: streamBody(`${FORM}${resources}`, content) }];
    const build = shadingPattern('', '/Resources<</Pattern<</SP 9 0 R>>/XObject<</Fm 8 0 R>>>>', '/Perceptual ri /Fm Do', form);
    const outcome = byIntent(build, patternSample, 'relativeColorimetric', 'perceptual');
    expect(outcome.document).toStrictEqual(outcome.intent);
    expect(outcome.document).not.toStrictEqual(outcome.other);
  });

  it.each([
    { selection: 'selects it and restores the graphics state before filling', content: 'q /Pattern cs /SP scn Q 0 0 5 5 re f' },
    { selection: 'selects it and then another fill colour before filling', content: '/Pattern cs /SP scn 0 g 0 0 5 5 re f' },
    { selection: 'selects it for stroking and only fills', content: '/Pattern CS /SP SCN 0 0 5 5 re f' },
  ])('samples a shading with the intent sh paints it with when content $selection a shading pattern of it', ({ content }) => {
    const build = (): LoadedDocument =>
      pdf(
        [{ page: '/Resources<</Shading<</Sh 7 0 R>>/Pattern<</SP 9 0 R>>>>', content: `${content} /Perceptual ri /Sh sh` }],
        [
          { number: 7, body: SHADING },
          { number: 9, body: '<</PatternType 2/Shading 7 0 R>>' },
        ],
      );
    const outcome = byIntent(build, document => functionValue(document, document.get(pdfReference(7, 0))), 'perceptual', 'relativeColorimetric');
    expect(outcome.document).toStrictEqual(outcome.intent);
    expect(outcome.document).not.toStrictEqual(outcome.other);
  });

  it.each([
    { order: 'stroking text first', content: '1 Tr /Fm Do 0 Tr /Fm Do' },
    { order: 'filling text first', content: '0 Tr /Fm Do 1 Tr /Fm Do' },
  ])(
    'refuses a shading that sh paints with one intent and a shading pattern of it with another where a form fills text with the pattern, painted with $order',
    ({ content }) => {
      // ISO 32000-1:2008, 9.3.6: text in rendering mode 1 strokes and fills nothing, so only the painting in mode 0 fills with the pattern.
      const run = attempt(() =>
        pdf(
          [{ page: '/Resources<</XObject<</Fm 8 0 R>>/Shading<</Sh 7 0 R>>>>', content: `${content} /Perceptual ri /Sh sh` }],
          [
            { number: 7, body: SHADING },
            { number: 8, body: streamBody(`${FORM}/Resources<</Pattern<</SP 9 0 R>>/Font<</F 10 0 R>>>>`, '/Pattern cs /SP scn BT /F 12 Tf (A) Tj ET') },
            { number: 9, body: '<</PatternType 2/Shading 7 0 R>>' },
            { number: 10, body: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>' },
          ],
        ),
      );
      expect(run.convert).toThrow(expect.objectContaining({ constructor: ValidationError, reason: 'color-space' }));
      expect(run.unchanged()).toBe(true);
    },
  );

  // ISO 32000-1:2008, 8.9.6.2: an image mask is painted with the nonstroking colour, while an image paints with colours of its own, and a form paints with the colour it inherits only where its content does.
  it.each([
    { painter: 'an image', body: streamBody('/Type/XObject/Subtype/Image/Width 1/Height 1/ColorSpace/DeviceGray/BitsPerComponent 8', 'a') },
    { painter: 'a form that sets its own fill colour', body: streamBody(`${FORM}/Resources<<>>`, '0 g 0 0 1 1 re f') },
    {
      painter: 'a form that sets its own fill colour and then paints a form that fills with the colour it inherits',
      body: streamBody(`${FORM}/Resources<</XObject<</Y 31 0 R>>>>`, '0 g /Y Do'),
    },
  ])('samples a shading by its sh intent when content selects a shading pattern of it and paints $painter', ({ body }) => {
    const outcome = byIntent(patternThenShading([{ number: 30, body }, INHERITING_FORM]), shadingSample, 'perceptual', 'relativeColorimetric');
    expect(outcome.document).toStrictEqual(outcome.intent);
    expect(outcome.document).not.toStrictEqual(outcome.other);
  });

  it.each([
    { painter: 'an image mask', body: streamBody('/Type/XObject/Subtype/Image/Width 1/Height 1/ImageMask true', 'a') },
    { painter: 'a form that fills with the colour it inherits', body: streamBody(`${FORM}/Resources<<>>`, '0 0 1 1 re f') },
    { painter: 'a form that paints a form that fills with the colour it inherits', body: streamBody(`${FORM}/Resources<</XObject<</Y 31 0 R>>>>`, '/Y Do') },
  ])('refuses a shading that sh paints with one intent when content paints $painter with a shading pattern of it under another', ({ body }) => {
    const run = attempt(patternThenShading([{ number: 30, body }, INHERITING_FORM]));
    expect(run.convert).toThrow(expect.objectContaining({ constructor: ValidationError, reason: 'color-space' }));
    expect(run.unchanged()).toBe(true);
  });

  // ISO 32000-1:2008, Table 113 and 8.9.6.2: a d1 glyph paints its shape in the colours of the text that shows it, and an image mask in its shape paints with the nonstroking colour alone.
  it.each([
    { font: 'a font without Resources, which looks the mask up in the page resources', resources: '' },
    { font: 'a font whose Resources name the mask', resources: '/Resources<</XObject<</M 30 0 R>>>>' },
  ])(
    'samples a shading by its sh intent when content strokes with a shading pattern of it and shows a d1 glyph of $font that paints an image mask',
    ({ resources }) => {
      const outcome = byIntent(strokedGlyphThenShading('/M Do', resources), shadingSample, 'perceptual', 'relativeColorimetric');
      expect(outcome.document).toStrictEqual(outcome.intent);
      expect(outcome.document).not.toStrictEqual(outcome.other);
    },
  );

  // ISO 32000-1:2008, Table 113: a form that a d1 glyph paints paints in the colours of the text that shows it as its own operators do, so one that only fills paints nothing with the stroking colour.
  it('samples a shading by its sh intent when content strokes with a shading pattern of it and shows a d1 glyph that paints a form that only fills, and refuses one whose form strokes', () => {
    const outcome = byIntent(strokedGlyphThenShading('/M Do', '', streamBody(FORM, '0 0 1 1 re f')), shadingSample, 'perceptual', 'relativeColorimetric');
    expect(outcome.document).toStrictEqual(outcome.intent);
    expect(outcome.document).not.toStrictEqual(outcome.other);
    const run = attempt(strokedGlyphThenShading('/M Do', '', streamBody(FORM, '0 0 1 1 re S')));
    expect(run.convert).toThrow(expect.objectContaining({ constructor: ValidationError, reason: 'color-space' }));
    expect(run.unchanged()).toBe(true);
  });

  it('refuses a shading that sh paints with one intent when content strokes with a shading pattern of it under another and shows a d1 glyph that strokes a path', () => {
    const run = attempt(strokedGlyphThenShading('0 0 1 1 re S', ''));
    expect(run.convert).toThrow(expect.objectContaining({ constructor: ValidationError, reason: 'color-space' }));
    expect(run.unchanged()).toBe(true);
  });

  // ISO 32000-1:2008, Table 112: a glyph of a font without Resources looks its names up in the resources of the page, so a form that shows it on two pages can paint an image mask on one and an image on the other.
  it.each([
    { glyph: 'the form shows first', shown: [] },
    { glyph: 'an earlier page shows before the form', shown: [{ resources: 40, content: 'BT /F 12 Tf (A) Tj ET' }] },
  ] as const)(
    'samples a shading by its sh intent on a page where a shared form fills with a shading pattern of it and shows a d1 glyph that $glyph, which paints an image there and an image mask on an earlier page',
    ({ shown }) => {
      const build = stencilPagesPdf([
        ...shown,
        { resources: 40, content: '/Pattern cs /T scn /Fm Do' },
        { resources: 41, content: '/Pattern cs /S scn /Fm Do /Perceptual ri /Sh sh' },
      ]);
      const outcome = byIntent(build, shadingSample, 'perceptual', 'relativeColorimetric');
      expect(outcome.document).toStrictEqual(outcome.intent);
      expect(outcome.document).not.toStrictEqual(outcome.other);
    },
  );

  it('refuses a shading that sh paints with one intent on a page where a shared form fills with a shading pattern of it under another and shows a d1 glyph that paints an image mask there and an image on an earlier page', () => {
    const run = attempt(
      stencilPagesPdf([
        { resources: 41, content: '/Pattern cs /S scn /Fm Do' },
        { resources: 40, content: '/Pattern cs /S scn /Fm Do /Perceptual ri /Sh sh' },
      ]),
    );
    expect(run.convert).toThrow(expect.objectContaining({ constructor: ValidationError, reason: 'color-space' }));
    expect(run.unchanged()).toBe(true);
  });

  // ISO 32000-1:2008, Table 113 and 7.8.3: a form that a d1 glyph paints paints as its own operators do and the forms it paints through its own Resources or, without them, the page's resources.
  it.each([
    { form: 'its own Resources', own: true },
    { form: 'the page resources', own: false },
  ])(
    'samples a shading by its sh intent when content strokes with a shading pattern of it and shows a d1 glyph that paints a form whose form, named in $form, only fills, and refuses one that strokes',
    ({ own }) => {
      const outcome = byIntent(nestedStencilPdf(own, '0 0 1 1 re f'), shadingSample, 'perceptual', 'relativeColorimetric');
      expect(outcome.document).toStrictEqual(outcome.intent);
      expect(outcome.document).not.toStrictEqual(outcome.other);
      const run = attempt(nestedStencilPdf(own, '0 0 m 1 1 l S'));
      expect(run.convert).toThrow(expect.objectContaining({ constructor: ValidationError, reason: 'color-space' }));
      expect(run.unchanged()).toBe(true);
    },
  );

  it('counts a form that a d1 glyph paints through a cycle of forms as painting with both colours', () => {
    const run = attempt(nestedStencilPdf(true, '0 0 1 1 re f /Back Do', '/XObject<</Back 10 0 R>>'));
    expect(run.convert).toThrow(expect.objectContaining({ constructor: ValidationError, reason: 'color-space' }));
    expect(run.unchanged()).toBe(true);
  });

  it('samples a shading by its sh intent on a page where a shared form strokes with a shading pattern of it and shows a d1 glyph whose form paints a form of the page that fills, and refuses it where that form strokes', () => {
    const outcome = byIntent(
      nestedStencilPagesPdf([
        { resources: 40, content: '/Pattern CS /T SCN /Fm Do' },
        { resources: 41, content: '/Pattern CS /S SCN /Fm Do /Perceptual ri /Sh sh' },
      ]),
      shadingSample,
      'perceptual',
      'relativeColorimetric',
    );
    expect(outcome.document).toStrictEqual(outcome.intent);
    expect(outcome.document).not.toStrictEqual(outcome.other);
    const run = attempt(
      nestedStencilPagesPdf([
        { resources: 41, content: '/Pattern CS /S SCN /Fm Do' },
        { resources: 40, content: '/Pattern CS /S SCN /Fm Do /Perceptual ri /Sh sh' },
      ]),
    );
    expect(run.convert).toThrow(expect.objectContaining({ constructor: ValidationError, reason: 'color-space' }));
    expect(run.unchanged()).toBe(true);
  });

  // ISO 32000-1:2008, 9.3.6: text in rendering mode 3 neither fills nor strokes.
  it('samples a shading by its sh intent when text shows with a shading pattern of it in rendering mode 3', () => {
    const outcome = byIntent(textThenShading('/Pattern cs /SP scn 3 Tr (B) Tj'), shadingSample, 'perceptual', 'relativeColorimetric');
    expect(outcome.document).toStrictEqual(outcome.intent);
    expect(outcome.document).not.toStrictEqual(outcome.other);
  });

  // ISO 32000-1:2008, 9.4.3: a text-showing operator paints a glyph for each character code its string holds, so an empty string or a TJ array of only adjustments paints nothing.
  it.each(['() Tj', '[-250 100] TJ', "() '"])(
    'samples a shading by its sh intent when text that shows no characters, %s, selects a shading pattern of it',
    text => {
      const outcome = byIntent(textThenShading(`/Pattern cs /SP scn ${text}`), shadingSample, 'perceptual', 'relativeColorimetric');
      expect(outcome.document).toStrictEqual(outcome.intent);
      expect(outcome.document).not.toStrictEqual(outcome.other);
    },
  );

  it('refuses a shading that sh paints with one intent when text fills with a shading pattern of it under another after text in another colour', () => {
    const run = attempt(textThenShading('0 g (A) Tj /Pattern cs /SP scn (B) Tj'));
    expect(run.convert).toThrow(expect.objectContaining({ constructor: ValidationError, reason: 'color-space' }));
    expect(run.unchanged()).toBe(true);
  });

  it('refuses a shading that sh paints with one intent and a shading pattern with another', () => {
    const run = attempt(() =>
      pdf(
        [{ page: '/Resources<</Shading<</Sh 7 0 R>>/Pattern<</SP 9 0 R>>>>', content: '/Sh sh /Pattern cs /SP scn 0 0 5 5 re f' }],
        [
          { number: 7, body: SHADING },
          { number: 9, body: '<</PatternType 2/Shading 7 0 R/ExtGState<</RI/Perceptual>>>>' },
        ],
      ),
    );
    expect(run.convert).toThrow(expect.objectContaining({ constructor: ValidationError, reason: 'color-space' }));
    expect(run.unchanged()).toBe(true);
  });

  // Form 53 defines shading pattern 50 and starts after a Saturation ri operator in content that nothing paints, so its selection of the pattern paints nothing, and the page's selection alone decides the shading's intent.
  it.each([
    {
      carrier: 'a d0 glyph that no text shows',
      page: '/Font<</T 40 0 R>>',
      objects: [
        { number: 40, body: type3('/A 41 0 R', '/Resources<</XObject<</F 53 0 R>>>>') },
        { number: 41, body: streamBody('', '1000 0 d0 /Saturation ri /F Do') },
      ],
    },
    {
      carrier: 'a coloured tiling pattern that nothing paints',
      page: '',
      objects: [{ number: 41, body: streamBody(`${PATTERN}/Resources<</XObject<</F 53 0 R>>>>`, '/Saturation ri /F Do') }],
    },
  ])('samples a shading pattern that the page fills with by the page’s intent when $carrier selects it under another', ({ page, objects }) => {
    const build = (): LoadedDocument =>
      pdf(
        [{ page: `/Resources<</Pattern<</SP 50 0 R${page === '' ? '/TP 41 0 R' : ''}>>${page}>>`, content: '/Pattern cs /SP scn 0 0 1 1 re f' }],
        [
          { number: 50, body: '<</Type/Pattern/PatternType 2/Shading 51 0 R>>' },
          { number: 51, body: SHADING },
          { number: 53, body: streamBody(`${FORM}/Resources<</Pattern<</SP 50 0 R>>>>`, '/Pattern cs /SP scn 0 0 1 1 re f') },
          ...objects,
        ],
      );
    const outcome = byIntent(build, document => functionValue(document, document.get(pdfReference(51, 0))), 'relativeColorimetric', 'saturation');
    expect(outcome.document).toStrictEqual(outcome.intent);
    expect(outcome.document).not.toStrictEqual(outcome.other);
  });
});

const appearanceGlyphPdf = (): LoadedDocument =>
  pdf(
    [{ page: `/Resources<</Shading<</Sh1 ${SHADING}>>>>/Annots[11 0 R]`, content: '0 0 1 1 re f' }],
    [
      { number: 5, body: type3('/A 6 0 R') },
      { number: 6, body: streamBody('', '1000 0 d0 /Sh1 sh') },
      { number: 11, body: '<</Type/Annot/Subtype/Square/Rect[0 0 10 10]/AP<</N 12 0 R>>>>' },
      { number: 12, body: streamBody(`${FORM}/Resources<</Font<</F 5 0 R>>>>`, '/Perceptual ri BT /F 12 Tf (A) Tj ET') },
    ],
  );

/** A shown glyph that starts with `procedure` and paints form 8. */
const glyphFormPdf = (procedure: string): LoadedDocument =>
  pdf(
    [{ page: '/Resources<</Font<</F 5 0 R>>>>', content: 'BT /F 12 Tf (A) Tj ET' }],
    [
      { number: 5, body: type3('/A 6 0 R', '/Resources<</XObject<</Fm 8 0 R>>>>') },
      { number: 6, body: streamBody('', `${procedure} /Fm Do`) },
      { number: 8, body: streamBody(`${FORM}/Resources<<>>`, `%mark\n${RED}`) },
    ],
  );

/** A page that shows d1 glyph 6, and a second page that paints the same stream as form XObject Fm. */
const glyphAndFormPdf = (): LoadedDocument =>
  pdf(
    [
      { page: '/Resources<</Font<</F 5 0 R>>>>', content: 'BT /F 12 Tf (A) Tj ET' },
      { page: '/Resources<</XObject<</Fm 6 0 R>>>>', content: '/Fm Do' },
    ],
    [
      { number: 5, body: type3('/A 6 0 R', '/Resources<<>>') },
      { number: 6, body: streamBody(`${FORM}/Resources<<>>`, `1000 0 0 0 1000 1000 d1\n%mark\n${RED}`) },
    ],
  );

/** A page whose annotation's appearance 14, with Resources of its own, paints RGB image 30 after `state`, and which paints the image itself after `page` when `page` is given. */
const appearanceImagePdf = (state: string, page?: string) => (): LoadedDocument =>
  pdf(
    [{ page: `/Resources<</XObject<</Im 30 0 R>>>>/Annots[13 0 R]`, content: page === undefined ? '0 0 1 1 re f' : `${page} /Im Do` }],
    [
      { number: 13, body: '<</Type/Annot/Subtype/Square/Rect[0 0 10 10]/AP<</N 14 0 R>>>>' },
      { number: 14, body: streamBody(`${FORM}/Resources<</XObject<</Im 30 0 R>>>>`, `${state} /Im Do`) },
      {
        number: 30,
        body: streamBody('/Type/XObject/Subtype/Image/Width 2/Height 1/ColorSpace/DeviceRGB/BitsPerComponent 8/Filter/ASCIIHexDecode', 'ff0000 00ff80>'),
      },
    ],
  );

/** The samples of image 30 after saving and loading `document` again. */
const imageSamples = (document: LoadedDocument): ReadonlyArray<number> => {
  const reloaded = loadDocument(saved(document));
  const image = reloaded.get(pdfReference(30, 0));
  if (image.kind !== 'stream') {
    throw new Error('image is missing');
  }
  const data = decodedData(internalsFor(reloaded), image);
  if (typeof data === 'string') {
    throw new TypeError(data);
  }
  return [...data];
};

/** A page whose indirect resources name form 8 and image 30 and which paints the form under two intents, so that the form pass gives the page a copy of the form and new resources in place of those that name the image. */
const replacedResourcesImagePdf = (): LoadedDocument =>
  pdf(
    [{ page: '/Resources 9 0 R', content: '/Fm Do /Perceptual ri /Fm Do /Im Do' }],
    [
      { number: 8, body: streamBody(`${FORM}/Resources<<>>`, RED) },
      { number: 9, body: '<</XObject 10 0 R>>' },
      { number: 10, body: '<</Fm 8 0 R/Im 30 0 R>>' },
      {
        number: 30,
        body: streamBody('/Type/XObject/Subtype/Image/Width 2/Height 1/ColorSpace/DeviceRGB/BitsPerComponent 8/Filter/ASCIIHexDecode', 'ff0000 00ff80>'),
      },
    ],
  );

/** Where an image is painted in the default graphics state, with the page's content that paints it there. */
const IMAGE_SITES = [
  { site: 'a pattern', content: '/Pattern cs /P scn 0 0 10 10 re f' },
  { site: 'an appearance', content: '' },
  { site: 'a glyph', content: 'BT /F 12 Tf (A) Tj ET' },
  { site: 'a form', content: '/Fm Do' },
] as const;

/** A page that paints image 30, whose object is `image`, after an ri operator, and before it, with `content`, paints a pattern, an appearance, a glyph or a form, each with Resources of its own in which it paints the image. */
const imageSitePdf = (content: string, image: string) => (): LoadedDocument =>
  pdf(
    [
      {
        page: `/Resources<</XObject<</Im 30 0 R/Fm 8 0 R>>/Pattern<</P 9 0 R>>/Font<</F 5 0 R>>>>${content === '' ? '/Annots[13 0 R]' : ''}`,
        content: `${content} /Perceptual ri /Im Do`,
      },
    ],
    [
      { number: 5, body: type3('/A 6 0 R', '/Resources<</XObject<</Im 30 0 R>>>>') },
      { number: 6, body: streamBody('', '1000 0 d0 /Im Do') },
      { number: 8, body: streamBody(`${FORM}/Resources<</XObject<</Im 30 0 R>>>>`, '/Im Do') },
      { number: 9, body: streamBody(`${PATTERN}/Resources<</XObject<</Im 30 0 R>>>>`, '/Im Do') },
      { number: 13, body: '<</Type/Annot/Subtype/Square/Rect[0 0 10 10]/AP<</N 14 0 R>>>>' },
      { number: 14, body: streamBody(`${FORM}/Resources<</XObject<</Im 30 0 R>>>>`, '/Im Do') },
      { number: 30, body: image },
    ],
  );

const CMYK_IMAGE = streamBody('/Type/XObject/Subtype/Image/Width 1/Height 1/ColorSpace/DeviceCMYK/BitsPerComponent 8/Filter/ASCIIHexDecode', '00800000>');
const MASK_IMAGE = streamBody('/Type/XObject/Subtype/Image/Width 1/Height 1/ImageMask true/BitsPerComponent 1', 'a');
const RGB_IMAGE = streamBody('/Type/XObject/Subtype/Image/Width 2/Height 1/ColorSpace/DeviceRGB/BitsPerComponent 8/Filter/ASCIIHexDecode', 'ff0000 00ff80>');
const jpegImage = (filter: string): string =>
  streamBody(`/Type/XObject/Subtype/Image/Width 1/Height 1/ColorSpace/DeviceRGB/BitsPerComponent 8/Filter${filter}`, 'jpeg');
const SPOT = '[/Separation/Ink/DeviceRGB<</FunctionType 2/Domain[0 1]/C0[1 1 1]/C1[1 0 0]/N 1>>]';
const CMYK_DEVICE_N = `[/DeviceN[/Ink]/DeviceCMYK<</FunctionType 2/Domain[0 1]/C0[0 0 0 0]/C1[1 0 0 0]/N 1>><</Colorants<</Ink ${SPOT}>>>>]`;
const spotImage = (space: string): string => streamBody(`/Type/XObject/Subtype/Image/Width 1/Height 1/BitsPerComponent 8/ColorSpace ${space}`, 'a');
const ONE_COLOR_IMAGE = streamBody('/Type/XObject/Subtype/Image/Width 1/Height 1/ColorSpace[/Indexed/DeviceRGB 0<ff8000>]/BitsPerComponent 8', '\u0000');

/** Three pages that fill form 10 with a pattern; pages 1 and 3 share resource dictionary 40, in which the glyph that the form shows paints an image mask, and page 2's 41 gives it an image; only page 3 selects pattern 12, which paints RGB image 30 after an ri operator. */
const thirdPagePatternPdf = (): LoadedDocument =>
  pdf(
    [
      { page: '/Resources 40 0 R', content: '/Pattern cs /P1 scn /Fm Do' },
      { page: '/Resources 41 0 R', content: '/Pattern cs /P2 scn /Fm Do' },
      { page: '/Resources 40 0 R', content: '/Pattern cs /P3 scn /Fm Do' },
    ],
    [
      { number: 40, body: '<</XObject<</Fm 10 0 R/Im 31 0 R>>/Pattern<</P1 13 0 R/P3 12 0 R>>>>' },
      { number: 41, body: '<</XObject<</Fm 10 0 R/Im 32 0 R>>/Pattern<</P2 13 0 R>>>>' },
      { number: 10, body: streamBody(`${FORM}/Resources<</Font<</F 5 0 R>>>>`, 'BT /F 12 Tf (A) Tj ET') },
      { number: 5, body: type3('/A 6 0 R') },
      { number: 6, body: streamBody('', '1000 0 d0 /Im Do') },
      { number: 31, body: MASK_IMAGE },
      { number: 32, body: grayPixel(1) },
      { number: 13, body: streamBody(PATTERN, '0 0 1 1 re f') },
      { number: 12, body: streamBody(`${PATTERN}/Resources<</XObject<</Img 30 0 R>>>>`, '/Perceptual ri /Img Do') },
      { number: 30, body: RGB_IMAGE },
    ],
  );

/** Two pages with resource dictionaries of their own that show glyph 6 of font 5, which has no Resources, the first after an ri operator; the glyph paints form 8, which has no Resources either, selects the overprint state GS, paints black and paints `image` as Im. */
const glyphImageFormPdf = (image: string) => (): LoadedDocument =>
  pdf(
    ['/Perceptual ri ', ''].map(state => ({
      page: '/Resources<</Font<</F 5 0 R>>/XObject<</Fm 8 0 R/Im 30 0 R>>/ExtGState<</GS 15 0 R>>>>',
      content: `${state}BT /F 12 Tf (A) Tj ET`,
    })),
    [
      { number: 5, body: type3('/A 6 0 R') },
      { number: 6, body: streamBody('', '1000 0 d0 /Fm Do') },
      { number: 8, body: streamBody(FORM, '/GS gs 0 0 0 rg 0 0 1 1 re f /Im Do') },
      { number: 15, body: OVERPRINT },
      { number: 30, body: image },
    ],
  );

/** The names that the Do operators of `text` paint, in order. */
const doNames = (text: string): ReadonlyArray<string> => [...text.matchAll(/\/(\S+) Do/gu)].map(match => match[1] ?? '');

/** The XObject that `name` names in resource dictionary `resources`. */
const xobjectIn = (document: LoadedDocument, resources: PdfObject | undefined, name: string): PdfObject | undefined =>
  deref(document, entriesOf(deref(document, entriesOf(resources)?.get(pdfName('XObject').bytes)))?.get(pdfName(name).bytes));

describe('forms without Resources whose Do operators name forms that take copies', () => {
  // Form 8 has no Resources and paints E, which the first page names as form 30 and the second as form 31, an equal form that the second page also paints after an ri operator, so form 31 keeps a perceptual conversion and form 8 must paint a copy of it on the second page.
  it('paints on each page the conversion of the form its Do operator names there that the state at that Do gives', () => {
    const document = pdf(
      [
        { page: '/Resources<</XObject<</F0 8 0 R/E 30 0 R>>>>', content: '/F0 Do' },
        { page: '/Resources<</XObject<</F0 8 0 R/E 31 0 R>>>>', content: '/Perceptual ri /E Do /RelativeColorimetric ri /F0 Do' },
      ],
      [{ number: 8, body: streamBody(FORM, '/E Do') }, ...[30, 31].map(number => ({ number, body: streamBody(`${FORM}/Resources<<>>`, `%mark\n${RED}`) }))],
    );
    convertToCmyk(document, FULL);
    const page = deref(document, entriesOf(document.get(pdfReference(22, 0)))?.get(pdfName('Resources').bytes));
    const form = xobjectIn(document, page, doNames(pageText(document, 1)).at(-1) ?? '');
    const scope = deref(document, entriesOf(form)?.get(pdfName('Resources').bytes)) ?? page;
    const painted = xobjectIn(document, scope, doNames(streamText(document, form))[0] ?? '');
    expect(afterMark(streamText(document, painted))).toBe(onPage('', '', RED));
  });
});

/** Carriers with Resources of their own that name form 33, which has no Resources and paints G, as F and paint it: what a page adds to its resources and its dictionary to paint each, the content that paints it, and its objects. */
const F_PAINTERS = [
  {
    painter: 'a coloured tiling pattern',
    resources: '/Pattern<</P 40 0 R>>',
    page: '',
    content: '/Pattern cs /P scn 0 0 5 5 re f',
    objects: [{ number: 40, body: streamBody(`${PATTERN}/Resources<</XObject<</F 33 0 R>>>>`, '/F Do') }],
  },
  {
    painter: 'an appearance',
    resources: '',
    page: '/Annots[13 0 R]',
    content: '0 0 1 1 re f',
    objects: [
      { number: 13, body: '<</Type/Annot/Subtype/Square/Rect[0 0 10 10]/AP<</N 14 0 R>>>>' },
      { number: 14, body: streamBody(`${FORM}/Resources<</XObject<</F 33 0 R>>>>`, '/F Do') },
    ],
  },
  {
    painter: 'a d0 glyph',
    resources: '/Font<</T 5 0 R>>',
    page: '',
    content: 'BT /T 12 Tf (A) Tj ET',
    objects: [
      { number: 5, body: type3('/A 6 0 R', '/Resources<</XObject<</F 33 0 R>>>>') },
      { number: 6, body: streamBody('', '1000 0 d0 /F Do') },
    ],
  },
] as const;

const GREEN = '0 1 0 rg 0 0 1 1 re f';

/** Two pages that name forms 31 and 32, which have no Resources and paint `paints`, as G, paint G themselves when `direct`, and paint `painter`, whose form 33 paints the G of each page (ISO 32000-1:2008, 7.8.3). */
const pageFormsPdf = (
  painter: { readonly resources: string; readonly page: string; readonly content: string; readonly objects: ReadonlyArray<TestObject> },
  paints: readonly [string, string],
  direct: boolean,
): LoadedDocument =>
  pdf(
    [31, 32].map(number => ({
      page: `/Resources<</XObject<</G ${String(number)} 0 R>>${painter.resources}>>${painter.page}`,
      content: `${direct ? '/G Do ' : ''}${painter.content}`,
    })),
    [
      ...paints.map((paint, index) => ({ number: 31 + index, body: streamBody(FORM, paint) })),
      { number: 33, body: streamBody(FORM, '/G Do') },
      ...painter.objects,
    ],
  );

/** Carriers without Resources of their own that paint G and then red, and what a page adds to its resources and its dictionary to paint each. */
const G_PAINTERS = [
  {
    painter: 'a coloured tiling pattern',
    number: 40,
    resources: '/Pattern<</P 40 0 R>>',
    page: '',
    content: '/Pattern cs /P scn 0 0 5 5 re f',
    objects: [{ number: 40, body: streamBody(PATTERN, `/G Do ${RED}`) }],
  },
  {
    painter: 'an appearance',
    number: 14,
    resources: '',
    page: '/Annots[13 0 R]',
    content: '0 0 1 1 re f',
    objects: [
      { number: 13, body: '<</Type/Annot/Subtype/Square/Rect[0 0 10 10]/AP<</N 14 0 R>>>>' },
      { number: 14, body: streamBody(FORM, `/G Do ${RED}`) },
    ],
  },
] as const;

const BLUE_STROKE = '0 0 1 RG 0 0 1 1 re S';

describe('carriers whose Do operators name forms that keep their own conversions', () => {
  // Form 33 has no Resources, so its G is the G of the page on which it is used; each page's G keeps its own conversion, so form 33 needs no copy and the carrier that paints it converts once.
  it.each(
    F_PAINTERS.flatMap(painter =>
      [
        { forms: 'equal forms in objects of their own', paints: [RED, RED] as const },
        { forms: 'different forms', paints: [RED, GREEN] as const },
      ].flatMap(named =>
        [true, false].map(direct => ({ ...painter, ...named, direct, also: direct ? 'and paint G themselves' : 'and do not paint G themselves' })),
      ),
    ),
  )('converts $painter whose form without Resources paints the G of each page when the pages name $forms as G $also', ({ paints, direct, ...painter }) => {
    const document = pageFormsPdf(painter, paints, direct);
    const report = convertToCmyk(document, FULL);
    expect([objectText(document, 31), objectText(document, 32), objectText(document, 33), report.forms.clones]).toStrictEqual([
      onPage('', '', paints[0]),
      onPage('', '', paints[1]),
      '/G Do',
      0,
    ]);
  });

  // The carrier's G is the first page's form, which keeps its own conversion, and names nothing on the second page, so the carrier's Do operator needs no new name on either.
  it.each(G_PAINTERS)('converts $painter without Resources that pages paint when only the first names G', ({ number, ...painter }) => {
    const document = pdf(
      ['/XObject<</G 31 0 R>>', ''].map(named => ({ page: `/Resources<<${named}${painter.resources}>>${painter.page}`, content: painter.content })),
      [{ number: 31, body: streamBody(FORM, BLUE_STROKE) }, ...painter.objects],
    );
    convertToCmyk(document, FULL);
    expect([objectText(document, number), objectText(document, 31)]).toStrictEqual([`/G Do ${onPage('', '', RED)}`, onPage('', '', BLUE_STROKE)]);
  });
});

describe('content that only a carrier paints', () => {
  // The glyph cannot name a copy of the form, which takes Resources from the page that paints it; the black it paints converts alike under both intents, and so does a CMYK image, whose samples are kept, while an RGB image converts with the intent at its Do.
  it('converts once a form without Resources that a glyph paints under two intents when the image it paints keeps its samples, and refuses it when the image converts', () => {
    // A JPEG keeps its data, whichever spelling its Filter gives (8.9.7, Table 94).
    for (const kept of [CMYK_IMAGE, jpegImage('/DCTDecode'), jpegImage('/DCT')]) {
      expect(convertToCmyk(glyphImageFormPdf(kept)(), FULL).forms).toStrictEqual({ forms: 1, clones: 0 });
    }
    for (const converted of [RGB_IMAGE, ONE_COLOR_IMAGE]) {
      const run = attempt(glyphImageFormPdf(converted));
      expect(run.convert).toThrow(expect.objectContaining(SHARED));
      expect(run.unchanged()).toBe(true);
    }
  });

  // ISO 32000-1:2008, 8.6.5.8: the rendering intent applies to colours converted from a source space, which an image in DeviceCMYK, the output space, does not need, and an image mask paints with the fill colour rather than colours of its own (8.9.6.2).
  it.each(
    IMAGE_SITES.flatMap(({ site, content }) => [
      { site, content, image: 'a CMYK image', body: CMYK_IMAGE },
      { site, content, image: 'an image mask', body: MASK_IMAGE },
    ]),
  )('leaves $image that $site paints in the default state and the page paints after an ri operator as it is', ({ content, body }) => {
    const build = imageSitePdf(content, body);
    const document = build();
    convertToCmyk(document, FULL);
    expect(document.get(pdfReference(30, 0))).toStrictEqual(build().get(pdfReference(30, 0)));
  });

  // Pages 1 and 3 share one resource dictionary, in which the glyph's Do paints an image mask, which fills with the pattern that selects it (ISO 32000-1:2008, 8.9.6.2); page 2's names an image, which paints colours of its own.
  it('converts an image with the intent of a pattern that only the third page fills a form with, through a glyph that its resources give an image mask to paint', () => {
    const outcome = byIntent(thirdPagePatternPdf, imageSamples, 'perceptual', 'relativeColorimetric');
    expect(outcome.document).toStrictEqual(outcome.intent);
    expect(outcome.document).not.toStrictEqual(outcome.other);
  });

  it.each(IMAGE_SITES)('refuses an RGB image that $site paints in the default state and the page paints after an ri operator', ({ content }) => {
    const run = attempt(imageSitePdf(content, RGB_IMAGE));
    expect(run.convert).toThrow(expect.objectContaining({ constructor: ValidationError, reason: 'color-space' }));
    expect(run.unchanged()).toBe(true);
  });

  // ISO 32000-1:2008, 8.6.5.8: an image without an Intent entry is painted with the intent in force where Do paints it.
  it('converts an image that only an appearance paints after an ri operator with that intent', () => {
    const outcome = byIntent(appearanceImagePdf('/Perceptual ri'), imageSamples, 'perceptual', 'relativeColorimetric');
    expect(outcome.document).toStrictEqual(outcome.intent);
    expect(outcome.document).not.toStrictEqual(outcome.other);
  });

  it('converts an image that the page paints after an ri operator with that intent when the form pass replaces the resources that name it', () => {
    const outcome = byIntent(replacedResourcesImagePdf, imageSamples, 'perceptual', 'relativeColorimetric');
    expect(outcome.document).toStrictEqual(outcome.intent);
    expect(outcome.document).not.toStrictEqual(outcome.other);
  });

  it('refuses an image that an appearance paints with one intent and the page with another', () => {
    const run = attempt(appearanceImagePdf('', '/Perceptual ri'));
    expect(run.convert).toThrow(expect.objectContaining({ constructor: ValidationError, reason: 'color-space' }));
    expect(run.unchanged()).toBe(true);
  });

  it('samples a page shading that a glyph of a font without Resources paints, shown from an appearance with Resources of its own', () => {
    const outcome = byIntent(
      appearanceGlyphPdf,
      document => functionValue(document, at(document, 20, ['Resources', 'Shading', 'Sh1'])),
      'perceptual',
      'relativeColorimetric',
    );
    expect(outcome.document).toStrictEqual(outcome.intent);
    expect(outcome.document).not.toStrictEqual(outcome.other);
  });

  it('converts a stream that one page paints as a form after another shows it as a d1 glyph', () => {
    const document = glyphAndFormPdf();
    convertToCmyk(document, FULL);
    expect(afterMark(objectText(document, 6))).toBe(onPage('', '', RED));
  });

  it('converts a form that only a shown d0 glyph paints and leaves one that only a d1 glyph paints', () => {
    const shown = glyphFormPdf('1000 0 d0');
    const shape = glyphFormPdf('1000 0 0 0 1000 1000 d1');
    convertToCmyk(shown, FULL);
    convertToCmyk(shape, FULL);
    expect(afterMark(objectText(shown, 8))).toBe(onPage('', '', RED));
    expect(objectText(shape, 8)).toBe(`%mark\n${RED}`);
  });
});

const SHARED_GLYPH = '/CS1 cs 1 0 0 sc 0 0 1 1 re f';

/** Fonts 5 and 7 that share glyph 6, with CS1 `first` and `second`, on a page with `content`. */
const twoFontsPdf =
  (first: string, second: string, content: string, extra: ReadonlyArray<TestObject> = []) =>
  (): LoadedDocument =>
    pdf(
      [{ page: '/Resources<</Font<</F 5 0 R/G 7 0 R>>>>', content }],
      [
        { number: 5, body: type3('/A 6 0 R', `/Resources<</ColorSpace<</CS1 ${first}>>>>`) },
        { number: 7, body: type3('/A 6 0 R', `/Resources<</ColorSpace<</CS1 ${second}>>>>`) },
        glyph(6, SHARED_GLYPH),
        ...extra,
      ],
    );
const glyphWith = (space: string): string => onPage(`/ColorSpace<</CS1 ${space}>>`, '', SHARED_GLYPH);
const BOTH_FONTS = 'BT /F 12 Tf (A) Tj /G 12 Tf (A) Tj ET';

const twoIntentGlyph = (paint: string) => (): LoadedDocument =>
  pdf(
    [{ page: '/Resources<</Font<</F 5 0 R>>>>', content: 'BT /F 12 Tf (A) Tj ET /Perceptual ri BT /F 12 Tf (A) Tj ET' }],
    [{ number: 5, body: type3('/A 6 0 R', '/Resources<<>>') }, glyph(6, paint)],
  );

const defaultRgbPages = (paint: string) => (): LoadedDocument =>
  pdf(
    [
      { page: '/Resources<</Font<</F 5 0 R>>>>', content: 'BT /F 12 Tf (A) Tj ET' },
      { page: `/Resources<</Font<</F 5 0 R>>/ColorSpace<</DefaultRGB ${CALRGB}>>>>`, content: 'BT /F 12 Tf (A) Tj ET' },
    ],
    [{ number: 5, body: type3('/A 6 0 R') }, glyph(6, paint)],
  );

const FORM_PAINT = '/CS1 cs 0.2 0.3 0.4 sc 0 0 1 1 re f';

const twoPagesForm = (first: string, second: string): LoadedDocument =>
  pdf(
    [
      { page: `/Resources<</ColorSpace<</CS1 ${first}>>/XObject<</Fm 8 0 R>>>>`, content: '/Fm Do' },
      { page: `/Resources<</ColorSpace<</CS1 ${second}>>/XObject<</Fm 8 0 R>>>>`, content: '/Fm Do' },
    ],
    [
      { number: 8, body: streamBody(FORM, `%mark\n${FORM_PAINT}`) },
      { number: 200, body: CALRGB },
      { number: 201, body: CALRGB },
    ],
  );

const shadedForm = (paint: string) => (): LoadedDocument =>
  pdf(
    [{ page: '/Resources<</XObject<</Fm 8 0 R>>>>', content: '/Fm Do /Perceptual ri /Fm Do' }],
    [{ number: 8, body: streamBody(`${FORM}/Resources<</Shading<</Sh1 ${SHADING}>>>>`, paint) }],
  );
const formShading = (document: LoadedDocument): ReadonlyArray<number> => functionValue(document, at(document, 8, ['Resources', 'Shading', 'Sh1']));

const glyphForms = (content: string) => (): LoadedDocument =>
  pdf(
    [{ page: '/Resources<</Font<</F 5 0 R>>>>', content }],
    [
      { number: 5, body: type3('/A 6 0 R/B 7 0 R', '/Resources<</XObject<</Fm 8 0 R>>>>') },
      { number: 6, body: streamBody('', '1000 0 d0 /Fm Do') },
      { number: 7, body: streamBody('', '1000 0 d0 /Perceptual ri /Fm Do') },
      { number: 8, body: streamBody(`${FORM}/Resources<<>>`, `%mark\n${RED}`) },
    ],
  );

const pageFontsPdf = (): LoadedDocument =>
  pdf(
    [
      { page: '/Resources<</Font<</F1 5 0 R>>/XObject<</Fm 8 0 R/Fm2 9 0 R>>>>', content: '/Perceptual ri /Fm Do' },
      { page: '/Resources<</Font<</F1 7 0 R>>/XObject<</Fm 8 0 R/Fm2 9 0 R>>>>', content: '/Perceptual ri /Fm Do' },
    ],
    [
      { number: 5, body: type3('/A 6 0 R', '/Resources<<>>') },
      { number: 6, body: streamBody('', `1000 0 d0 ${RED}`) },
      { number: 7, body: type3('/A 10 0 R', '/Resources<<>>') },
      { number: 8, body: streamBody(FORM, '/F1 12 Tf /Fm2 Do') },
      { number: 9, body: streamBody(`${FORM}/Resources<<>>`, 'BT (A) Tj ET') },
      { number: 10, body: streamBody('', '1000 0 d0 0 1 0 rg 0 0 1 1 re f') },
    ],
  );

const appearanceFormPdf = (): LoadedDocument =>
  pdf(
    [{ page: '/Resources<</XObject<</Fm 7 0 R>>>>/Annots[10 0 R]', content: '/Perceptual ri /Fm Do' }],
    [
      { number: 7, body: streamBody(`${FORM}/Resources<<>>`, RED) },
      { number: 10, body: '<</Type/Annot/Subtype/Square/Rect[0 0 10 10]/AP<</N 7 0 R>>>>' },
    ],
  );

/** A page whose annotation 10 has form 7 as its appearance, which runs `content` and, when `glyph`, then shows after an ri operator a d0 glyph of font 5 that paints form 7 as Fm of the font's Resources. */
const appearanceFormGlyphPdf = (content: string, glyph: boolean) => (): LoadedDocument =>
  pdf(
    [
      {
        page: '/Resources<</XObject<</Fm 7 0 R>>/Font<</T 5 0 R>>>>/Annots[10 0 R]',
        content: `${content}${glyph ? ' q /Perceptual ri BT /T 12 Tf (A) Tj ET Q' : ''}`,
      },
    ],
    [
      { number: 5, body: type3('/A 6 0 R', '/Resources<</XObject<</Fm 7 0 R>>>>') },
      { number: 6, body: streamBody('', '1000 0 d0 /Fm Do') },
      { number: 7, body: streamBody(`${FORM}/Resources<<>>`, RED) },
      { number: 10, body: '<</Type/Annot/Subtype/Square/Rect[0 0 10 10]/AP<</N 7 0 R>>>>' },
    ],
  );

/** Two pages whose XObject categories name forms 9 and `second` as Fm, and which paint them through `paint`: a glyph of font 5, without Resources, that the page shows; glyph 6 that fonts 5 and 7 share, whose Resources name forms 9 and `second`; or appearance 14, without Resources, that annotations on both pages name. Forms 9 and 11 run `content`. */
const sharedSitePdf = (paint: 'page glyph' | 'font glyph' | 'appearance', second: number, content: string) => (): LoadedDocument => {
  const forms = [9, 11].map(number => ({ number, body: streamBody(`${FORM}/Resources<<>>`, `%mark\n${content}`) }));
  if (paint === 'font glyph') {
    return pdf(
      [{ page: '/Resources<</Font<</F 5 0 R/G 7 0 R>>>>', content: 'BT /F 12 Tf (A) Tj /G 12 Tf (A) Tj ET' }],
      [
        { number: 5, body: type3('/A 6 0 R', '/Resources<</XObject<</Fm 9 0 R>>>>') },
        { number: 7, body: type3('/A 6 0 R', `/Resources<</XObject<</Fm ${String(second)} 0 R>>>>`) },
        { number: 6, body: streamBody('', '1000 0 d0 /Fm Do') },
        ...forms,
      ],
    );
  }
  const glyphs = paint === 'page glyph';
  return pdf(
    [9, second].map(form => ({
      page: `/Resources<</XObject<</Fm ${String(form)} 0 R>>${glyphs ? '/Font<</F 5 0 R>>' : ''}>>${glyphs ? '' : '/Annots[13 0 R]'}`,
      content: glyphs ? 'BT /F 12 Tf (A) Tj ET' : '0 0 1 1 re f',
    })),
    [
      { number: 5, body: type3('/A 6 0 R') },
      { number: 6, body: streamBody('', '1000 0 d0 /Fm Do') },
      { number: 13, body: '<</Type/Annot/Subtype/Square/Rect[0 0 10 10]/AP<</N 14 0 R>>>>' },
      { number: 14, body: streamBody(FORM, '/Fm Do') },
      ...forms,
    ],
  );
};

describe('streams painted in more than one way', () => {
  it.each([
    { paint: 'page glyph', carrier: 'a glyph of a font without Resources that pages show' },
    { paint: 'font glyph', carrier: 'a glyph that two fonts with Resources of their own share' },
    { paint: 'appearance', carrier: 'an appearance without Resources that annotations on two pages name' },
  ] as const)(
    'converts $carrier whose Do operator names different forms in the resource dictionaries it is painted in, keeping the name and each form',
    ({ paint }) => {
      for (const content of ['0 0 0 1 k 0 0 1 1 re f', RED]) {
        for (const second of [11, 9]) {
          const document = sharedSitePdf(paint, second, content)();
          convertToCmyk(document, FULL);
          const carrier = paint === 'appearance' ? 14 : 6;
          expect([objectText(document, carrier), afterMark(objectText(document, 9)), afterMark(objectText(document, 11))]).toStrictEqual([
            paint === 'appearance' ? '/Fm Do' : '1000 0 d0 /Fm Do',
            onPage('', '', content),
            second === 11 ? onPage('', '', content) : content,
          ]);
        }
      }
    },
  );

  it('converts a glyph that two fonts show once when their colour spaces are equal values in separate objects', () => {
    const document = twoFontsPdf('200 0 R', '201 0 R', BOTH_FONTS, [
      { number: 200, body: CALRGB },
      { number: 201, body: CALRGB },
    ])();
    convertToCmyk(document, FULL);
    expect(afterMark(glyph6(document))).toBe(glyphWith(CALRGB));
  });

  it('converts a glyph that two fonts show once when their ICCBased spaces name separate streams of one profile', () => {
    const profile = latin1Text(srgbBytes);
    const document = twoFontsPdf('[/ICCBased 200 0 R]', '[/ICCBased 201 0 R]', BOTH_FONTS, [
      { number: 200, body: streamBody('/N 3', profile) },
      { number: 201, body: streamBody('/N 3', profile) },
    ])();
    convertToCmyk(document, FULL);
    expect(afterMark(glyph6(document))).toBe(glyphWith('/DeviceRGB'));
  });

  it('refuses a glyph that two fonts with different colour spaces show and converts it with the first font when neither is shown', () => {
    const run = attempt(twoFontsPdf('/DeviceRGB', CALRGB, BOTH_FONTS));
    expect(run.convert).toThrow(expect.objectContaining(SHARED));
    expect(run.convert).toThrow(SHARED_MESSAGE);
    expect(run.unchanged()).toBe(true);
    const document = twoFontsPdf('/DeviceRGB', CALRGB, '0 0 1 1 re f')();
    convertToCmyk(document, FULL);
    expect(afterMark(glyph6(document))).toBe(glyphWith('/DeviceRGB'));
  });

  it('refuses a glyph shown under two intents that sets an RGB colour and converts one that selects its own intent first', () => {
    const run = attempt(twoIntentGlyph(RED));
    expect(run.convert).toThrow(expect.objectContaining(SHARED));
    expect(run.convert).toThrow(SHARED_MESSAGE);
    expect(run.unchanged()).toBe(true);
    const own = twoIntentGlyph(`/Saturation ri ${RED}`);
    expect(converted(own, 'document', glyph6)).toBe(converted(own, 'saturation', glyph6));
  });

  it('converts a glyph of a font without Resources on pages whose resources differ only in a DefaultRGB it does not reach, and refuses one that sets an RGB colour', () => {
    const gray = defaultRgbPages('0.5 g 0 0 1 1 re f')();
    convertToCmyk(gray, FULL);
    expect(afterMark(glyph6(gray))).toBe('0.5 g 0 0 1 1 re f');
    const run = attempt(defaultRgbPages(RED));
    expect(run.convert).toThrow(expect.objectContaining(SHARED));
    expect(run.convert).toThrow(SHARED_MESSAGE);
    expect(run.unchanged()).toBe(true);
  });

  it('gives each page the copy of a form without Resources that its colour space converts it to, and one copy for equal spaces in separate objects', () => {
    const differing = twoPagesForm(CALRGB, '/DeviceRGB');
    expect(convertToCmyk(differing, FULL).forms.clones).toBe(1);
    expect([20, 22].map(page => afterMark(streamText(differing, at(differing, page, ['Resources', 'XObject', 'Fm']))))).toStrictEqual([
      onPage(`/ColorSpace<</CS1 ${CALRGB}>>`, '', FORM_PAINT),
      onPage('/ColorSpace<</CS1/DeviceRGB>>', '', FORM_PAINT),
    ]);
    expect(convertToCmyk(twoPagesForm('200 0 R', '201 0 R'), FULL).forms.clones).toBe(0);
  });

  it('samples a direct shading in each copy of a form painted under two intents, and refuses one form that both intents paint alike', () => {
    const document = shadedForm(`/Sh1 sh ${RED}`)();
    convertToCmyk(document, FULL);
    const keys = ['Resources', 'XObject', 'Fm', 'Resources', 'Shading', 'Sh1'];
    expect([functionValue(document, at(document, 20, keys)), functionValue(document, at(document, 20, keys.with(2, 'PWFORM0')))]).toStrictEqual([
      converted(shadedForm(`/Sh1 sh ${RED}`), 'relativeColorimetric', formShading),
      converted(shadedForm(`/Sh1 sh ${RED}`), 'perceptual', formShading),
    ]);
    const run = attempt(shadedForm('/Sh1 sh'));
    expect(run.convert).toThrow(expect.objectContaining({ constructor: ValidationError, reason: 'color-space' }));
    expect(run.unchanged()).toBe(true);
  });

  it('refuses a form that glyphs paint in two states and converts the original when they paint it in one', () => {
    const run = attempt(glyphForms('BT /F 12 Tf (AB) Tj ET'));
    expect(run.convert).toThrow(expect.objectContaining(SHARED));
    expect(run.convert).toThrow(SHARED_MESSAGE);
    expect(run.unchanged()).toBe(true);
    const document = glyphForms('BT /F 12 Tf (A) Tj ET')();
    convertToCmyk(document, FULL);
    expect(afterMark(objectText(document, 8))).toBe(onPage('', '', RED));
  });

  it('shows the glyphs of the font each page names when one form without Resources selects it for a form that shows text', () => {
    const outcome = byIntent(pageFontsPdf, document => [glyph6(document), objectText(document, 10)], 'perceptual', 'relativeColorimetric');
    expect(outcome.document).toStrictEqual(outcome.intent);
    expect(outcome.document).not.toStrictEqual(outcome.other);
  });

  it('keeps the original of a form that is also an appearance for the annotation and gives the page a copy, written by one pass', () => {
    const document = appearanceFormPdf();
    const set = vi.spyOn(document, 'set');
    const report = convertToCmyk(document, FULL);
    expect(set.mock.calls.filter(([reference]) => reference.objectNumber === 7)).toHaveLength(1);
    set.mockRestore();
    expect([report.forms.clones, objectText(document, 7), streamText(document, at(document, 20, ['Resources', 'XObject', 'Fm']))]).toStrictEqual([
      1,
      converted(appearanceFormPdf, 'relativeColorimetric', copy => objectText(copy, 7)),
      converted(appearanceFormPdf, 'perceptual', copy => objectText(copy, 7)),
    ]);
  });

  it('refuses a form that is an appearance and that a glyph paints under another intent, also when the page paints it in the state the appearance starts in', () => {
    for (const content of ['', '/Fm Do']) {
      const run = attempt(appearanceFormGlyphPdf(content, true));
      expect(run.convert).toThrow(expect.objectContaining(SHARED));
      expect(run.unchanged()).toBe(true);
    }
    const document = appearanceFormGlyphPdf('/Fm Do', false)();
    expect([convertToCmyk(document, FULL).forms, objectText(document, 7)]).toStrictEqual([
      { forms: 1, clones: 0 },
      converted(appearanceFormGlyphPdf('/Fm Do', false), 'relativeColorimetric', copy => objectText(copy, 7)),
    ]);
    expect(objectText(document, 7)).not.toBe(converted(appearanceFormGlyphPdf('/Fm Do', false), 'perceptual', copy => objectText(copy, 7)));
  });
});

const sharedFontFormsPdf = (): LoadedDocument =>
  pdf(
    [{ page: '/Resources<</XObject<</F1x 9 0 R/F2x 10 0 R>>>>', content: '/Perceptual ri /F1x Do /F2x Do' }],
    [
      { number: 6, body: streamBody('', '1000 0 d0 /Sh1 sh') },
      { number: 9, body: streamBody(`${FORM}/Resources 11 0 R`, 'BT /T3 1 Tf (A) Tj ET') },
      { number: 10, body: streamBody(`${FORM}/Resources 11 0 R`, 'BT /T3 1 Tf (A) Tj ET') },
      { number: 11, body: `<</Font<</T3 ${type3('/A 6 0 R', `/Resources<</Shading<</Sh1 ${SHADING}>>>>`)}>>>>` },
    ],
  );

const inheritedPagesPdf = (): LoadedDocument =>
  pdf(
    [{ content: '/Perceptual ri /Fm Do' }, { content: '/Perceptual ri /Fm Do' }],
    [
      { number: 9, body: streamBody(FORM, '/Sh1 sh') },
      { number: 11, body: `<</Shading<</Sh1 ${SHADING}>>/XObject<</Fm 9 0 R>>>>` },
    ],
    {},
    '/Resources 11 0 R',
  );

const pageShadings = (document: LoadedDocument): ReadonlyArray<ReadonlyArray<number>> =>
  [20, 22].map(page => functionValue(document, at(document, page, ['Resources', 'Shading', 'Sh1'])));

/** A page that paints form 8 in the default state through `painter`, which looks the name Fm up in the page's resources, and then after `/Perceptual ri` itself: a glyph of font 5, which has no Resources, or form 7, which has none either. */
const borrowedNamePdf = (painter: 'glyph' | 'form') => (): LoadedDocument =>
  pdf(
    [
      {
        page: '/Resources<</Font<</F 5 0 R>>/XObject<</G 7 0 R/Fm 8 0 R>>>>',
        content: `${painter === 'glyph' ? 'BT /F 12 Tf (A) Tj ET' : '/G Do'} /Perceptual ri /Fm Do`,
      },
    ],
    [
      { number: 5, body: type3('/A 6 0 R') },
      { number: 6, body: streamBody('', '1000 0 d0 /Fm Do') },
      { number: 7, body: streamBody(FORM, '/Fm Do') },
      { number: 8, body: streamBody(`${FORM}/Resources<<>>`, RED) },
    ],
  );

const BORROWED_OBJECTS = [
  { number: 5, body: type3('/A 6 0 R') },
  { number: 6, body: streamBody('', '1000 0 d0 /Fm Do') },
  { number: 8, body: streamBody(`${FORM}/Resources<<>>`, RED) },
  { number: 9, body: '<</Font<</F 5 0 R>>/XObject<</Fm 8 0 R>>>>' },
];
const BORROWED_CONTENT = 'BT /F 12 Tf (A) Tj ET /Perceptual ri /Fm Do';

/** The text of the form that name `name` of page `index`'s resources, its own or inherited, names. */
const pageForm = (document: LoadedDocument, index: number, name: string): string =>
  streamText(document, deref(document, entriesOf(deref(document, document.page(index).resources().get(pdfName('XObject').bytes)))?.get(pdfName(name).bytes)));

/** A page whose annotation's appearance 14, which has no Resources, paints form 8 under two intents and then fills with an overprinted black that the page's GS1 selects. */
const appearanceCopyPdf = (): LoadedDocument =>
  pdf(
    [{ page: '/Resources<</XObject<</Fm 8 0 R>>/ExtGState<</GS1 9 0 R>>>>/Annots[13 0 R]', content: '0 0 1 1 re f' }],
    [
      { number: 8, body: streamBody(`${FORM}/Resources<<>>`, RED) },
      { number: 9, body: OVERPRINT },
      { number: 13, body: '<</Type/Annot/Subtype/Square/Rect[0 0 10 10]/AP<</N 14 0 R>>>>' },
      { number: 14, body: streamBody(FORM, '/Fm Do /Perceptual ri /Fm Do /GS1 gs 0 0 0 rg 0 0 1 1 re f') },
    ],
  );

/** A baseline JPEG of 8 × 8 mid-grey RGB pixels in one MCU whose six blocks each hold a zero DC difference and an end of block, in one-bit codes, padded with one bits to a byte boundary. */
const GREY_JPEG = latin1Text(
  Uint8Array.from([
    0xff,
    0xd8,
    ...dqt(
      0,
      Array.from({ length: 64 }, () => 1),
    ),
    ...dht(0, [1], [0]),
    ...AC_EOB,
    ...segment(0xc0, [8, 0, 8, 0, 8, 3, 1, 0x22, 0, 2, 0x11, 0, 3, 0x11, 0]),
    ...segment(0xda, [3, 1, 0, 2, 0, 3, 0, 0, 63, 0]),
    0x00,
    0x0f,
    0xff,
    0xd9,
  ]),
);
const INLINE_JPEG = `BI /W 8 /H 8 /BPC 8 /CS /RGB /F /DCT ID\n${GREY_JPEG}\nEI`;

/** A page that paints form 8, which defines pattern 9, with `content`; the pattern draws an inline JPEG. */
const jpegPatternPdf = (content: string): LoadedDocument =>
  pdf(
    [{ page: '/Resources<</XObject<</Fm 8 0 R>>>>', content }],
    [
      { number: 8, body: streamBody(`${FORM}/Resources<</Pattern<</P 9 0 R>>>>`, '/Pattern cs /P scn 0 0 5 5 re f') },
      { number: 9, body: streamBody(`${PATTERN}/Resources<<>>`, INLINE_JPEG) },
    ],
  );

/** Two pages whose annotations name appearance 14, which has no Resources and draws an inline JPEG; the first page takes DefaultRGB from profile 200, an sRGB profile, and the second from profile `second`, 200 or the Display P3 profile 201. */
const jpegAppearancePdf = (second: number): LoadedDocument =>
  pdf(
    [200, second].map((profile, index) => ({
      page: `/Resources<</ColorSpace<</DefaultRGB[/ICCBased ${String(profile)} 0 R]>>>>/Annots[${String(13 + 2 * index)} 0 R]`,
      content: '0 0 1 1 re f',
    })),
    [
      { number: 13, body: '<</Type/Annot/Subtype/Square/Rect[0 0 10 10]/AP<</N 14 0 R>>>>' },
      { number: 14, body: streamBody(FORM, INLINE_JPEG) },
      { number: 15, body: '<</Type/Annot/Subtype/Square/Rect[0 0 10 10]/AP<</N 14 0 R>>>>' },
      { number: 200, body: streamBody('/N 3', latin1Text(srgbBytes)) },
      { number: 201, body: streamBody('/N 3', latin1Text(displayP3Bytes)) },
    ],
  );

const transcodePattern = (content: string) => (): void => {
  convertToCmyk(jpegPatternPdf(content), { ...FULL, compressedRgbImages: 'transcode' });
};

const keepAppearanceProfile = (second: number) => (): void => {
  convertToCmyk(jpegAppearancePdf(second), FULL);
};

/** Two pages that paint form 8, which has no Resources and draws a 40 by 40 inline RGB image that conversion moves to an image XObject, with `first` and `second` as the rest of their XObject categories. */
const occupiedNamesPdf = (first: string, second: string): LoadedDocument =>
  pdf(
    [first, second].map(names => ({ page: `/Resources<</XObject<</Fm 8 0 R${names}>>>>`, content: '/Fm Do' })),
    [
      { number: 8, body: streamBody(FORM, `BI /W 40 /H 40 /CS /RGB /BPC 8 /F /AHx ID ${'ff0000'.repeat(1600)}> EI`) },
      { number: 30, body: '<</Type/ExtGState>>' },
    ],
  );

/** The XObject that the Do operator of the form page `index` paints names in that form's resources, by its Subtype and colour space. */
const movedImage = (document: LoadedDocument, index: number): ReadonlyArray<unknown> => {
  const [, formName] = /\/(\S+) Do/u.exec(pageText(document, index)) ?? [];
  const form = deref(document, entriesOf(deref(document, document.page(index).resources().get(pdfName('XObject').bytes)))?.get(pdfName(formName ?? '').bytes));
  const [, imageName] = /\/(\S+) Do/u.exec(streamText(document, form)) ?? [];
  const image = deref(
    document,
    entriesOf(deref(document, entriesOf(deref(document, entriesOf(form)?.get(pdfName('Resources').bytes)))?.get(pdfName('XObject').bytes)))?.get(
      pdfName(imageName ?? '').bytes,
    ),
  );
  return ['Subtype', 'ColorSpace'].map(key => entriesOf(image)?.get(pdfName(key).bytes));
};

describe('inline images that carrier content converts', () => {
  it('gives the image XObject of a form without Resources a free name on each page when one page holds a name with a comma and the other the names it joins', () => {
    const document = occupiedNamesPdf('/PWIM0,PWIM1 30 0 R', '/PWIM0 30 0 R/PWIM1 30 0 R');
    convertToCmyk(document, FULL);
    const expected = [pdfName('Image'), pdfName('DeviceCMYK')];
    expect([movedImage(document, 0), movedImage(document, 1)]).toStrictEqual([expected, expected]);
  });

  it('refuses a pattern whose transcoded inline JPEG two intents convert differently, and converts one that one intent paints', () => {
    expect(transcodePattern('/Fm Do /Perceptual ri /Fm Do')).toThrow(expect.objectContaining(SHARED));
    expect(transcodePattern('/Fm Do /Perceptual ri /Fm Do')).toThrow(SHARED_MESSAGE);
    expect(transcodePattern('/Perceptual ri /Fm Do')).not.toThrow();
  });

  it('refuses an appearance without Resources whose inline JPEG would keep a different DefaultRGB profile on each page that names it, and converts it when the profiles are one', () => {
    expect(keepAppearanceProfile(201)).toThrow(expect.objectContaining(SHARED));
    expect(keepAppearanceProfile(201)).toThrow(SHARED_MESSAGE);
    expect(keepAppearanceProfile(200)).not.toThrow();
  });
});

describe('names that content without Resources of its own looks up in its painter’s resources', () => {
  it('keeps the name the form pass gave a copy that an appearance without Resources paints when converting the appearance adds overprint states', () => {
    const document = appearanceCopyPdf();
    convertToCmyk(document, FULL);
    const names = [...objectText(document, 14).matchAll(/\/(\S+) Do/gu)].map(([, name]) => name ?? '');
    expect(names.map(name => streamText(document, at(document, 14, ['Resources', 'XObject', name])))).toStrictEqual([
      onPage('', '', RED),
      onPage('', '/Perceptual ri', RED),
    ]);
  });

  it.each(['glyph', 'form'] as const)(
    'keeps the form that a %s without Resources names in the page resources and gives the page its copy under another name',
    painter => {
      const document = borrowedNamePdf(painter)();
      convertToCmyk(document, FULL);
      const [, renamed] = /\/Perceptual ri \/(\S+) Do/u.exec(pageText(document, 0)) ?? [];
      expect([
        streamText(document, at(document, 20, ['Resources', 'XObject', 'Fm'])),
        renamed === undefined ? 'no Do' : streamText(document, at(document, 20, ['Resources', 'XObject', renamed])),
      ]).toStrictEqual([onPage('', '', RED), onPage('', '/Perceptual ri', RED)]);
    },
  );

  it.each([
    { sharing: 'name one resource dictionary', pages: '/Resources 9 0 R', tree: '' },
    { sharing: 'inherit one resource dictionary', pages: '', tree: '/Resources 9 0 R' },
  ])('keeps the form that a glyph without Resources names on each of two pages that $sharing', ({ pages, tree }) => {
    const document = pdf(
      [0, 1].map(() => ({ page: pages, content: BORROWED_CONTENT })),
      BORROWED_OBJECTS,
      {},
      tree,
    );
    convertToCmyk(document, FULL);
    const shown = [0, 1].map(index => {
      const [, renamed] = /\/Perceptual ri \/(\S+) Do/u.exec(pageText(document, index)) ?? [];
      return [pageForm(document, index, 'Fm'), renamed === undefined ? 'no Do' : pageForm(document, index, renamed)];
    });
    const expected = [onPage('', '', RED), onPage('', '/Perceptual ri', RED)];
    expect(shown).toStrictEqual([expected, expected]);
  });
});

/** Two pages with resource dictionaries of their own that differ only in a Properties entry no content names, each holding `page` and the overprint state GS, and painting `content`; form 9, which has no Resources, sets GS before a mark and then paints red. */
const propertiesPagesPdf = (page: (index: number) => string, content: string, objects: ReadonlyArray<TestObject>): LoadedDocument =>
  pdf(
    [0, 1].map(index => ({ page: `/Resources<</XObject<</Fm 9 0 R>>/ExtGState<</GS 12 0 R>>/Properties<</X${String(index)} 1>>${page(index)}`, content })),
    [{ number: 9, body: streamBody(FORM, `/GS gs\n%mark\n${RED}`) }, { number: 12, body: OVERPRINT }, ...objects],
  );

const propertiesCarriers = [
  {
    carrier: 'an appearance',
    number: 13,
    build: (): LoadedDocument =>
      propertiesPagesPdf(index => `>>/Annots[${String(15 + index)} 0 R]`, '0 0 1 1 re f', [
        { number: 13, body: streamBody(FORM, '/Fm Do') },
        ...[15, 16].map(number => ({ number, body: '<</Type/Annot/Subtype/Square/Rect[0 0 10 10]/AP<</N 13 0 R>>>>' })),
      ]),
  },
  {
    carrier: 'a coloured tiling pattern',
    number: 10,
    build: (): LoadedDocument =>
      propertiesPagesPdf(() => '/Pattern<</P 10 0 R>>>>', '/Pattern cs /P scn 0 0 1 1 re f', [{ number: 10, body: streamBody(PATTERN, '/Fm Do') }]),
  },
];

const COPY_PAGES = 4;

/** COPY_PAGES pages with resource dictionaries of their own that differ only in a Properties entry no content names, and paint form 8 after Perceptual and form 9, which has no Resources and runs `form`, after RelativeColorimetric. */
const sharedCopyPdf = (form: string): LoadedDocument =>
  pdf(
    Array.from({ length: COPY_PAGES }, (_, index) => ({
      page: `/Resources<</XObject<</G 8 0 R/Fm 9 0 R>>/ExtGState<</GS 12 0 R>>/Properties<</X${String(index)} 1>>>>`,
      content: '/Perceptual ri /G Do /RelativeColorimetric ri /Fm Do',
    })),
    [
      { number: 8, body: streamBody(`${FORM}/Resources<<>>`, RED) },
      { number: 9, body: streamBody(FORM, form) },
      { number: 12, body: OVERPRINT },
    ],
  );

/** A one-pixel gray image whose sample is `value`, so that images of different values differ. */
const grayPixel = (value: number): string =>
  streamBody('/Type/XObject/Subtype/Image/Width 1/Height 1/ColorSpace/DeviceGray/BitsPerComponent 8', String.fromCodePoint(value));

/** Two pages whose resource dictionaries of their own name images `images` as Im and the overprint state GS1, and that each show annotation 13, whose appearance 14 has no Resources, sets GS1, paints black and then Im. */
const imageAppearancePdf = (images: readonly [number, number]): LoadedDocument =>
  pdf(
    images.map(image => ({ page: `/Resources<</XObject<</Im ${String(image)} 0 R>>/ExtGState<</GS1 12 0 R>>>>/Annots[13 0 R]`, content: '0 0 1 1 re f' })),
    [
      { number: 12, body: OVERPRINT },
      { number: 13, body: '<</Type/Annot/Subtype/Square/Rect[0 0 10 10]/AP<</N 14 0 R>>>>' },
      { number: 14, body: streamBody(FORM, '/GS1 gs 0 0 0 rg 0 0 1 1 re f /Im Do') },
      ...[30, 31].map(number => ({ number, body: grayPixel(number) })),
    ],
  );

/** COPY_PAGES pages with resource dictionaries of their own that each name, as GS, an overprint state of their own whose text `state` gives, and paint form 9, which has no Resources, sets GS and paints red. */
const ownStatesPdf = (state: (index: number) => string): LoadedDocument =>
  pdf(
    Array.from({ length: COPY_PAGES }, (_, index) => ({
      page: `/Resources<</XObject<</Fm 9 0 R>>/ExtGState<</GS ${String(200 + index)} 0 R>>>>`,
      content: '/Fm Do',
    })),
    [
      { number: 9, body: streamBody(FORM, `/GS gs ${RED}`) },
      ...Array.from({ length: COPY_PAGES }, (_, index) => ({ number: 200 + index, body: state(index) })),
    ],
  );

/** What content names under E in each page's resources, and how it paints it: an image, a font that is not a Type 3 font, a Type 3 font, a form, a shading and a pattern, each in two objects of equal content. */
const EQUAL_ENTRIES = [
  { entry: 'images', category: 'XObject', body: grayPixel(1), paint: '/E Do', content: true },
  { entry: 'Type1 fonts', category: 'Font', body: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>', paint: 'BT /E 12 Tf (x) Tj ET', content: true },
  { entry: 'Type 3 fonts', category: 'Font', body: type3('/A 6 0 R', '/Resources<<>>'), paint: 'BT /E 12 Tf (A) Tj ET', content: false },
  { entry: 'forms', category: 'XObject', body: streamBody(`${FORM}/Resources<<>>`, '0 0 1 1 re f'), paint: '/E Do', content: true },
  { entry: 'shadings', category: 'Shading', body: SHADING, paint: '/E sh', content: true },
  {
    entry: 'patterns',
    category: 'Pattern',
    body: streamBody(`${PATTERN}/Resources<<>>`, '0 0 1 0 k 0 0 1 1 re f'),
    paint: '/Pattern cs /E scn 0 0 1 1 re f',
    content: true,
  },
] as const;

/** Two pages with resource dictionaries of their own that name the overprint state 15 as GS and objects `named` as E in `category`, and paint content without Resources, a pattern, an appearance or a form, that selects GS, paints red and then `paint`. */
const equalEntriesPdf = (
  carrier: 'pattern' | 'appearance' | 'form',
  entry: { readonly category: string; readonly body: string; readonly paint: string },
  named: readonly [number, number],
): LoadedDocument => {
  const paint = `/GS gs ${RED} ${entry.paint}`;
  const forms = carrier === 'form' ? '/Fm 8 0 R' : '';
  return pdf(
    named.map(number => {
      const named = (category: string): string => (entry.category === category ? `/E ${String(number)} 0 R` : '');
      const categories = `/Pattern<</P 9 0 R${named('Pattern')}>>/XObject<<${forms}${named('XObject')}>>/Font<<${named('Font')}>>/Shading<<${named('Shading')}>>`;
      return {
        page: `/Resources<<${categories}/ExtGState<</GS 15 0 R>>>>${carrier === 'appearance' ? '/Annots[13 0 R]' : ''}`,
        content: { pattern: '/Pattern cs /P scn 0 0 10 10 re f', appearance: '0 0 1 1 re f', form: '/Fm Do' }[carrier],
      };
    }),
    [
      { number: 15, body: OVERPRINT },
      { number: 9, body: streamBody(PATTERN, paint) },
      { number: 8, body: streamBody(FORM, paint) },
      { number: 13, body: '<</Type/Annot/Subtype/Square/Rect[0 0 10 10]/AP<</N 14 0 R>>>>' },
      { number: 14, body: streamBody(FORM, paint) },
      { number: 6, body: streamBody('', '1000 0 d0 0 0 1 1 re f') },
      ...[30, 31].map(number => ({ number, body: entry.body })),
    ],
  );
};

/** The carriers that are converted once, pattern 9 and appearance 14. */
const SHARING_CARRIERS = [
  { carrier: 'a pattern', kind: 'pattern', number: 9 },
  { carrier: 'an appearance', kind: 'appearance', number: 14 },
] as const;

/** What converting a document with pattern 9 or appearance 14 writes for it: its content and the object its Resources name as E. */
const carrierWritten = (document: LoadedDocument, number: number, category: string): ReadonlyArray<unknown> => [
  objectText(document, number),
  entriesOf(at(document, number, ['Resources', category]))?.get(pdfName('E').bytes),
];

/** The CalRGB parameters that CALRGB holds. */
const CALRGB_PARAMETERS = '<</WhitePoint[0.9505 1 1.089]/Gamma[1.8 1.8 1.8]/Matrix[0.4497 0.2446 0.0252 0.3163 0.672 0.1412 0.1845 0.0833 0.9227]>>';

/** A colour space CS1 and a graphics state GS1 that a page holds as a value in an object of its own, with the objects that hold it: equal to CALRGB and OVERPRINT. */
const INDIRECT_VALUES = [
  { value: 'a CalRGB dictionary', space: '[/CalRGB 30 0 R]', state: OVERPRINT, objects: [{ number: 30, body: CALRGB_PARAMETERS }] },
  { value: 'a colour space array', space: '30 0 R', state: OVERPRINT, objects: [{ number: 30, body: CALRGB }] },
  {
    value: 'a colour space array and its CalRGB dictionary each',
    space: '31 0 R',
    state: OVERPRINT,
    objects: [
      { number: 31, body: '[/CalRGB 30 0 R]' },
      { number: 30, body: CALRGB_PARAMETERS },
    ],
  },
  { value: 'an overprint mode', space: CALRGB, state: '<</Type/ExtGState/OP true/op true/OPM 30 0 R>>', objects: [{ number: 30, body: '1' }] },
];

const INDIRECT_PAINT = '/GS1 gs /CS1 cs 0.5 0.2 0.1 sc 0 0 1 1 re f';

/** Two pages with resource dictionaries of their own, the first holding CS1 as CALRGB and GS1 as OVERPRINT directly and the second as `second` holds them, that paint pattern 5 or form 8, which have no Resources, select GS1 and fill in CS1. */
const indirectValuesPdf = (
  carrier: 'pattern' | 'form',
  second: { readonly space: string; readonly state: string; readonly objects: ReadonlyArray<TestObject> },
): LoadedDocument =>
  pdf(
    [{ space: CALRGB, state: OVERPRINT }, second].map(({ space, state }) => ({
      page: `/Resources<</Pattern<</Q 5 0 R>>/XObject<</Fm 8 0 R>>/ExtGState<</GS1 ${state}>>/ColorSpace<</CS1 ${space}>>>>`,
      content: carrier === 'pattern' ? '/Pattern cs /Q scn 0 0 5 5 re f' : '/Fm Do',
    })),
    [{ number: 5, body: streamBody(PATTERN, INDIRECT_PAINT) }, { number: 8, body: streamBody(FORM, INDIRECT_PAINT) }, ...second.objects],
  );

/** CALRGB with a gamma of 1.0, which converts colours differently. */
const LINEAR_CALRGB = '[/CalRGB<</WhitePoint[0.9505 1 1.089]/Gamma[1 1 1]/Matrix[0.4497 0.2446 0.0252 0.3163 0.672 0.1412 0.1845 0.0833 0.9227]>>]';

/** What pattern 10 or appearance 11 paints after its own colours, and on the second page the form that the pages name as X. */
const UNREAD_DEFAULTS = [
  { painted: 'a form with Resources that sets an RGB colour', paint: '/X Do', second: 15 },
  { painted: 'equal forms with Resources that set an RGB colour in objects of their own', paint: '/X Do', second: 16 },
  { painted: 'a tiling pattern with Resources that sets an RGB colour', paint: '/Pattern cs /Q scn 0 0 5 5 re f', second: 15 },
  { painted: 'a form without Resources that fills in CS1', paint: '/Y Do', second: 15 },
  { painted: 'a CalRGB shading', paint: '/E sh', second: 15 },
  { painted: 'a shading pattern in CalRGB', paint: '/Pattern cs /SC scn 0 0 5 5 re f', second: 15 },
] as const;

/** Two pages that paint pattern 10, or whose annotations 12 and 13 name appearance 11, which have no Resources, select the overprint state GS1, fill in CS1 and then `paint`; the pages name form `second` as X on the second page and form 15 on the first, and the second page also holds DefaultRGB when `defaults` is set. */
const unreadDefaultsPdf = (
  carrier: 'pattern' | 'appearance',
  fixture: { readonly paint: string; readonly second: number },
  defaults: boolean,
): LoadedDocument => {
  const paint = `/GS1 gs /CS1 cs 0.9 0.1 0.1 sc 0 0 10 10 re f ${fixture.paint}`;
  return pdf(
    [15, fixture.second].map((form, index) => ({
      page: `/Resources<</ColorSpace<</CS1 30 0 R${index === 1 && defaults ? '/DefaultRGB 31 0 R' : ''}>>/Pattern<</P 10 0 R/Q 19 0 R/R 9 0 R/SC 33 0 R/SR 35 0 R>>/XObject<</X ${String(form)} 0 R/Y 18 0 R/Z 8 0 R>>/Shading<</E 32 0 R>>/ExtGState<</GS1 17 0 R>>>>${carrier === 'appearance' ? `/Annots[${String(12 + index)} 0 R]` : ''}`,
      content: carrier === 'pattern' ? '0 0 0 0.5 k 0 0 100 100 re f /Pattern cs /P scn 0 0 100 100 re f' : '0 0 0 0.5 k 0 0 100 100 re f',
    })),
    [
      { number: 10, body: streamBody(PATTERN, paint) },
      { number: 11, body: streamBody(FORM, paint) },
      ...[12, 13].map(number => ({ number, body: '<</Type/Annot/Subtype/Square/Rect[0 0 10 10]/AP<</N 11 0 R>>>>' })),
      ...[15, 16].map(number => ({ number, body: streamBody(`${FORM}/Resources<<>>`, '0.2 0.8 0.3 rg 20 20 30 30 re f') })),
      { number: 18, body: streamBody(FORM, '/CS1 cs 0.2 0.8 0.3 sc 20 20 30 30 re f') },
      { number: 8, body: streamBody(FORM, '0.2 0.8 0.3 rg 20 20 30 30 re f') },
      { number: 19, body: streamBody(`${PATTERN}/Resources<<>>`, '0.2 0.8 0.3 rg 0 0 1 1 re f') },
      { number: 9, body: streamBody(PATTERN, '0.2 0.8 0.3 rg 0 0 1 1 re f') },
      { number: 32, body: SHADING.replace('/DeviceRGB', CALRGB) },
      { number: 33, body: '<</Type/Pattern/PatternType 2/Shading 32 0 R>>' },
      { number: 34, body: SHADING },
      { number: 35, body: '<</Type/Pattern/PatternType 2/Shading 34 0 R>>' },
      { number: 17, body: OVERPRINT },
      { number: 30, body: CALRGB },
      { number: 31, body: LINEAR_CALRGB },
    ],
  );
};

/** Two pages that paint pattern 10, or whose annotations 12 and 13 name appearance 11, which have no Resources, select the overprint state GS1, fill in CS1 and then `paint`; form 14 has no Resources and paints G, which the first page names as form 15 and the second as form `second`, and form 16 has Resources that name form 14 as F. */
const eachPageFormPdf = (carrier: 'pattern' | 'appearance', paint: string, second: number): LoadedDocument => {
  const content = `/GS1 gs /CS1 cs 0.9 0.1 0.1 sc 0 0 10 10 re f ${paint}`;
  return pdf(
    [15, second].map((form, index) => ({
      page: `/Resources<</ColorSpace<</CS1 30 0 R>>/Pattern<</P 10 0 R>>/XObject<</F 14 0 R/G ${String(form)} 0 R/H 16 0 R>>/ExtGState<</GS1 17 0 R>>>>${carrier === 'appearance' ? `/Annots[${String(12 + index)} 0 R]` : ''}`,
      content: carrier === 'pattern' ? '0 0 0 0.5 k 0 0 100 100 re f /Pattern cs /P scn 0 0 100 100 re f' : '0 0 0 0.5 k 0 0 100 100 re f',
    })),
    [
      { number: 10, body: streamBody(PATTERN, content) },
      { number: 11, body: streamBody(FORM, content) },
      ...[12, 13].map(number => ({ number, body: '<</Type/Annot/Subtype/Square/Rect[0 0 10 10]/AP<</N 11 0 R>>>>' })),
      { number: 14, body: streamBody(FORM, '/G Do') },
      { number: 16, body: streamBody(`${FORM}/Resources<</XObject<</F 14 0 R>>>>`, '/F Do') },
      { number: 15, body: streamBody(`${FORM}/Resources<<>>`, '0 0.8 0.3 0 k 20 20 30 30 re f') },
      { number: 18, body: streamBody(`${FORM}/Resources<<>>`, '0.7 0 0.3 0 k 20 20 30 30 re f') },
      { number: 17, body: OVERPRINT },
      { number: 30, body: CALRGB },
    ],
  );
};

/** What `defaultsThroughForm` paints: the page resources that name it, the operator that paints it and its object. */
const THROUGH_FORM = {
  shading: { resources: '/XObject<</Z 8 0 R>>/Shading<</E 34 0 R>>', paint: '/E sh', object: { number: 34, body: SHADING } },
  image: { resources: '/XObject<</Z 8 0 R/Im 40 0 R>>', paint: '/Im Do', object: { number: 40, body: RGB_IMAGE } },
} as const;

/** The text of `value` with each object that conversion added numbered by where `value` names it first, as a shading that takes another space on another page adds one of its own before them. */
const newObjectsInOrder = (value: PdfObject | undefined): string => {
  const added: Array<string> = [];
  return JSON.stringify(value).replaceAll(/"objectNumber":(\d+)/gu, (text, number: string) => {
    if (Number(number) <= 35) {
      return text;
    }
    if (!added.includes(number)) {
      added.push(number);
    }
    return `new ${String(added.indexOf(number))}`;
  });
};

/** Two pages, of which only the second holds a DefaultRGB, whose content paints pattern 10, which has no Resources, selects the overprint state GS1, fills in CS1 and paints form 8, or with `carrier` false paints `painted` itself; form 8 has no Resources and paints `painted`, the only thing in DeviceRGB that either page names. */
const defaultsThroughForm = (painted: keyof typeof THROUGH_FORM, carrier: boolean): LoadedDocument => {
  const { resources, paint, object } = THROUGH_FORM[painted];
  return pdf(
    [0, 1].map(index => ({
      page: `/Resources<</ColorSpace<</CS1 30 0 R${index === 1 ? '/DefaultRGB 31 0 R' : ''}>>/Pattern<</P 10 0 R>>${resources}/ExtGState<</GS1 17 0 R>>>>`,
      content: carrier ? '/Pattern cs /P scn 0 0 100 100 re f' : paint,
    })),
    [
      { number: 10, body: streamBody(PATTERN, '/GS1 gs /CS1 cs 0.9 0.1 0.1 sc 0 0 10 10 re f /Z Do') },
      { number: 8, body: streamBody(FORM, paint) },
      object,
      { number: 17, body: OVERPRINT },
      { number: 30, body: CALRGB },
      { number: 31, body: LINEAR_CALRGB },
    ],
  );
};

describe('content without Resources of its own that pages with resource dictionaries of their own paint', () => {
  // An image converts from its own content and the intent at the Do that paints it, a font other than a Type 3 font paints from its content alone, and equal forms, shadings and patterns that convert alike where they are painted paint alike, so Resources written from the first page's dictionary serve the second; a Type 3 font's glyphs are converted as the objects they are.
  it.each(EQUAL_ENTRIES.filter(entry => entry.content).flatMap(entry => SHARING_CARRIERS.map(carrier => ({ ...entry, ...carrier }))))(
    'converts $carrier without Resources whose conversion adds overprint states on pages that name equal $entry in objects of their own as when they name one',
    entry => {
      const shared = equalEntriesPdf(entry.kind, entry, [30, 30]);
      const separate = equalEntriesPdf(entry.kind, entry, [30, 31]);
      convertToCmyk(shared, FULL);
      convertToCmyk(separate, FULL);
      expect(carrierWritten(separate, entry.number, entry.category)).toStrictEqual(carrierWritten(shared, entry.number, entry.category));
    },
  );

  it.each(EQUAL_ENTRIES.filter(entry => !entry.content).flatMap(entry => SHARING_CARRIERS.map(carrier => ({ ...entry, ...carrier }))))(
    'refuses $carrier without Resources whose conversion adds overprint states on pages that name equal $entry in objects of their own',
    entry => {
      const run = attempt(() => equalEntriesPdf(entry.kind, entry, [30, 31]));
      expect(run.convert).toThrow(expect.objectContaining(SHARED));
      expect(run.unchanged()).toBe(true);
    },
  );

  it.each(EQUAL_ENTRIES)(
    'gives a form without Resources whose conversion adds overprint states a copy for a page that names equal $entry in an object of its own only when they convert by identity',
    entry => {
      const shared = convertForms(equalEntriesPdf('form', entry, [30, 30]), PASS);
      expect(convertForms(equalEntriesPdf('form', entry, [30, 31]), PASS).clones).toBe(shared.clones + (entry.content ? 0 : 1));
    },
  );

  // ISO 32000-1:2008, 8.6.5.6: an image or shading in DeviceRGB is painted in the DefaultRGB of the resource dictionary its name resolves in, so a page whose DefaultRGB differs paints the equal image or shading differently, although the pattern's own colours read no DefaultRGB.
  it.each([
    { entry: 'images', category: 'XObject', body: RGB_IMAGE, paint: '/E Do' },
    { entry: 'Colorants of images', category: 'XObject', body: spotImage(CMYK_DEVICE_N), paint: '/E Do' },
    { entry: 'shadings', category: 'Shading', body: SHADING, paint: '/E sh' },
    {
      entry: 'Colorants of shadings',
      category: 'Shading',
      body: `<</ShadingType 2/ColorSpace ${CMYK_DEVICE_N}/Coords[0 0 9 0]/Function<</FunctionType 2/Domain[0 1]/N 1>>>>`,
      paint: '/E sh',
    },
  ])(
    'refuses a pattern without Resources whose conversion adds overprint states on pages that name equal DeviceRGB $entry in objects of their own and hold different DefaultRGB spaces',
    ({ category, body, paint }) => {
      const run = attempt(() =>
        pdf(
          [30, 31].map(number => ({
            page: `/Resources<</Pattern<</P 9 0 R>>/ExtGState<</GS 15 0 R>>/${category}<</E ${String(number)} 0 R>>/ColorSpace<</CS1 ${CALRGB}${number === 31 ? `/DefaultRGB ${CALRGB}` : ''}>>>>`,
            content: '/Pattern cs /P scn 0 0 10 10 re f',
          })),
          [
            { number: 15, body: OVERPRINT },
            { number: 9, body: streamBody(PATTERN, `/GS gs /CS1 cs 1 0 0 sc 0 0 1 1 re f ${paint}`) },
            ...[30, 31].map(number => ({ number, body })),
          ],
        ),
      );
      expect(run.convert).toThrow(expect.objectContaining(SHARED));
      expect(run.unchanged()).toBe(true);
    },
  );

  // ISO 32000-1:2008, 8.6.5.6: DefaultRGB is looked up in "the ColorSpace subdictionary of the current resource dictionary", which for a form or pattern with Resources is its own, and the colours of a form or pattern without them read it where they are converted, so only a shading's colour space in DeviceRGB reads the DefaultRGB of the dictionary that names it.
  it.each(
    UNREAD_DEFAULTS.flatMap(fixture =>
      (
        [
          { carrier: 'a pattern', kind: 'pattern', number: 10 },
          { carrier: 'an appearance', kind: 'appearance', number: 11 },
        ] as const
      ).map(carrier => ({ ...fixture, ...carrier })),
    ),
  )(
    'converts $carrier without Resources whose conversion adds overprint states and paints $painted on pages whose DefaultRGB differs as on pages without one',
    ({ kind, number, paint, second }) => {
      const written = (defaults: boolean): ReadonlyArray<unknown> => {
        const document = unreadDefaultsPdf(kind, { paint, second }, defaults);
        convertToCmyk(document, FULL);
        return [objectText(document, number), newObjectsInOrder(at(document, number, ['Resources']))];
      };
      expect(written(true)).toStrictEqual(written(false));
    },
  );

  // ISO 32000-1:2008, 7.8.3: the resources of a form without Resources "shall be inherited from the resource dictionary of the page on which they are used", so form 14 paints each page's G whatever Resources the conversion gives the content that paints it.
  it.each(
    [
      { painted: 'a form without Resources', paint: '/F Do' },
      { painted: 'a form with Resources that paints a form without them', paint: '/H Do' },
    ].flatMap(fixture =>
      (
        [
          { carrier: 'a pattern', kind: 'pattern', number: 10 },
          { carrier: 'an appearance', kind: 'appearance', number: 11 },
        ] as const
      ).map(carrier => ({ ...fixture, ...carrier })),
    ),
  )(
    'converts $carrier without Resources whose conversion adds overprint states and paints $painted that paints a different form on each page as when it paints the same',
    ({ kind, number, paint }) => {
      const written = (second: number): ReadonlyArray<unknown> => {
        const document = eachPageFormPdf(kind, paint, second);
        convertToCmyk(document, FULL);
        return [objectText(document, number), at(document, number, ['Resources']), objectText(document, 14), at(document, 14, ['Resources'])];
      };
      const document = eachPageFormPdf(kind, paint, 18);
      convertToCmyk(document, FULL);
      expect(written(18)).toStrictEqual(written(15));
      expect([
        objectText(document, 14),
        at(document, 14, ['Resources']),
        entriesOf(at(document, 22, ['Resources', 'XObject']))?.get(pdfName('G').bytes),
      ]).toStrictEqual(['/G Do', undefined, pdfReference(18, 0)]);
    },
  );

  // ISO 32000-1:2008, 7.8.3 and 8.6.5.6: form 8 looks E up in each page's resources, where one DeviceRGB shading takes a different DefaultRGB on each page and so becomes an object for each, so the carrier converts as the pages painting E themselves do.
  it('converts a pattern without Resources that paints a form without Resources painting a DeviceRGB shading on pages whose DefaultRGB differs as the pages painting the shading convert it', () => {
    const written = (carrier: boolean): ReadonlyArray<unknown> => {
      const document = defaultsThroughForm('shading', carrier);
      convertToCmyk(document, FULL);
      return [20, 22].map(page => resolvedValue(document, entriesOf(at(document, page, ['Resources', 'Shading']))?.get(pdfName('E').bytes)));
    };
    const document = defaultsThroughForm('shading', true);
    convertToCmyk(document, FULL);
    const [first, second] = written(true);
    expect(first).not.toStrictEqual(second);
    expect([first, second]).toStrictEqual(written(false));
    expect([objectText(document, 8), at(document, 8, ['Resources'])]).toStrictEqual(['/E sh', undefined]);
  });

  // ISO 32000-1:2008, 7.8.3 and 8.6.5.6: the image pass refuses one DeviceRGB image object that pages name under different DefaultRGB spaces, so the plan leaves the form without Resources that paints it from a carrier to that pass rather than refusing the carrier.
  it('leaves a DeviceRGB image that a pattern without Resources paints through a form without Resources on pages whose DefaultRGB differs to the image pass, which refuses it as it does when the pages paint it', () => {
    for (const carrier of [true, false]) {
      const run = attempt(() => defaultsThroughForm('image', carrier));
      expect(run.convert).toThrow(expect.objectContaining({ constructor: ValidationError, reason: 'color-space' }));
      expect(run.unchanged()).toBe(true);
    }
  });

  it.each([
    { painted: 'a form without Resources that sets an RGB colour', paint: '/Z Do' },
    { painted: 'a tiling pattern without Resources that sets an RGB colour', paint: '/Pattern cs /R scn 0 0 5 5 re f' },
    { painted: 'a shading pattern in DeviceRGB', paint: '/Pattern cs /SR scn 0 0 5 5 re f' },
  ])('refuses a pattern without Resources whose conversion adds overprint states and paints $painted on pages whose DefaultRGB differs', ({ paint }) => {
    const run = attempt(() => unreadDefaultsPdf('pattern', { paint, second: 15 }, true));
    expect(run.convert).toThrow(expect.objectContaining(SHARED));
    expect(run.unchanged()).toBe(true);
  });

  // Pattern 9 is defined in forms 40 and 41, which start under different intents, and so does each pattern or form that the second names as E; equal as they are, the second's E converts under the second form's intent, which Resources written from the first form's dictionary would not give it.
  it.each([
    { entry: 'patterns', category: 'Pattern', body: streamBody(`${PATTERN}/Resources<<>>`, RED), paint: '/Pattern cs /E scn 0 0 1 1 re f' },
    { entry: 'forms', category: 'XObject', body: streamBody(`${FORM}/Resources<<>>`, RED), paint: '/E Do' },
  ])(
    'refuses a pattern without Resources whose conversion adds overprint states in forms that start under different intents and name equal $entry in objects of their own that set an RGB colour',
    ({ category, body, paint }) => {
      const run = attempt(() =>
        pdf(
          [{ page: '/Resources<</XObject<</G1 40 0 R/G2 41 0 R>>>>', content: '/Perceptual ri /G1 Do /RelativeColorimetric ri /G2 Do' }],
          [
            ...[40, 41].map((number, index) => ({
              number,
              body: streamBody(
                `${FORM}/Resources<<${category === 'Pattern' ? `/Pattern<</P 9 0 R/E ${String(30 + index)} 0 R>>` : `/Pattern<</P 9 0 R>>/XObject<</E ${String(30 + index)} 0 R>>`}/ExtGState<</GS 15 0 R>>>>`,
                '/Pattern cs /P scn 0 0 5 5 re f',
              ),
            })),
            { number: 15, body: OVERPRINT },
            { number: 9, body: streamBody(PATTERN, `/GS gs 0 0 0 rg 0 0 1 1 re f ${paint}`) },
            ...[30, 31].map(number => ({ number, body })),
          ],
        ),
      );
      expect(run.convert).toThrow(expect.objectContaining(SHARED));
      expect(run.unchanged()).toBe(true);
    },
  );

  it.each(propertiesCarriers)(
    'converts once a form without Resources that $carrier without Resources paints on pages whose resources differ only in names it does not look up',
    ({ build, number }) => {
      const document = build();
      expect(convertToCmyk(document, FULL).forms).toStrictEqual({ forms: 1, clones: 0 });
      expect([objectText(document, number), afterMark(objectText(document, 9))]).toStrictEqual([
        '/Fm Do',
        onPage(`/ExtGState<</GS ${OVERPRINT}>>`, '/GS gs', RED),
      ]);
    },
  );

  it.each([
    { conversion: 'names a copy of the form it paints', form: '/G Do', report: { forms: 3, clones: 1 } },
    { conversion: 'adds overprint states', form: `/GS gs ${RED}`, report: { forms: 2, clones: 0 } },
    {
      conversion: 'moves an inline image to an image XObject',
      form: `q BI /W 40 /H 40 /CS /RGB /BPC 8 /F /AHx ID ${'ff0000'.repeat(1600)}> EI Q`,
      report: { forms: 2, clones: 0 },
    },
  ])(
    'writes one form without Resources whose conversion $conversion for pages whose resources differ only in names it does not look up',
    ({ form, report }) => {
      expect(convertForms(sharedCopyPdf(form), PASS)).toStrictEqual(report);
    },
  );

  it('writes one form without Resources whose conversion adds overprint states for pages that name equal overprint states in objects of their own, and one for each page whose state differs in an entry conversion does not read', () => {
    expect([
      convertForms(
        ownStatesPdf(() => OVERPRINT),
        PASS,
      ),
      convertForms(
        ownStatesPdf(index => overprintWidth(index)),
        PASS,
      ),
    ]).toStrictEqual([
      { forms: 1, clones: 0 },
      { forms: COPY_PAGES, clones: COPY_PAGES - 1 },
    ]);
  });

  // The form's black converts alike under both intents, but an RGB image, and a converted tint transform of an image, take the intent in force at the Do that paints it, which differs on the two pages, so the image the second page names cannot stand in for the first page's however equal their content, while one that keeps its tint transform takes none.
  it.each([
    { name: 'RGB image object', body: RGB_IMAGE, clones: 1 },
    { name: 'image object in a Separation', body: spotImage(SPOT), clones: 1 },
    { name: 'image object in an Indexed space over a Separation', body: spotImage(`[/Indexed ${SPOT} 0<80>]`), clones: 1 },
    { name: 'image object in a DeviceN', body: spotImage('[/DeviceN[/Ink]/DeviceRGB<</FunctionType 2/Domain[0 1]/C0[1 1 1]/C1[1 0 0]/N 1>>]'), clones: 1 },
    { name: 'image object in a DeviceN over DeviceCMYK', body: spotImage(CMYK_DEVICE_N), clones: 0 },
  ])(
    'gives a form without Resources whose conversion adds overprint states $clones copies for a page that names another $name of the same content',
    ({ body, clones }) => {
      const document = pdf(
        [30, 31].map((image, index) => ({
          page: `/Resources<</XObject<</Fm 9 0 R/Im ${String(image)} 0 R>>/ExtGState<</GS 12 0 R>>>>`,
          content: index === 0 ? '/Fm Do' : '/Perceptual ri /Fm Do',
        })),
        [
          { number: 9, body: streamBody(FORM, '/GS gs 0 0 0 rg 0 0 1 1 re f /Im Do') },
          { number: 12, body: OVERPRINT },
          ...[30, 31].map(number => ({ number, body })),
        ],
      );
      expect(convertForms(document, PASS)).toStrictEqual({ forms: 1 + clones, clones });
    },
  );

  // A Type 3 glyph is converted in the state of the text that shows it, which differs on the two pages, so a font stored in the second page's resources cannot stand in for the first page's however equal their content, as its glyph is an object of its own.
  it('gives a form without Resources whose conversion adds overprint states a copy for a page that stores a Type 3 font of the same content in its resources', () => {
    expect(convertForms(directType3Pdf(), PASS)).toStrictEqual({ forms: 2, clones: 1 });
  });

  // ISO 32000-1:2008, 7.3.8.1: a stream is an indirect object, so the scan reads its data once whatever names it; finding that two images hold equal data reads nothing again.
  it('charges nothing for the data of the images that pages name in objects of their own when comparing them', () => {
    expect(equalImagesSteps(2000)).toBe(equalImagesSteps(1000));
  });

  // The second page's DefaultRGB is the base of its Indexed space, or the alternate of a colorant of its DeviceN space, so the definition that a later pass converts in each page's resources differs although the two spaces are equal arrays and the form's bytes convert alike.
  it.each([
    { reads: 'the Indexed space it selects', space: '[/Indexed/DeviceRGB 0 <ff0000>]' },
    { reads: 'the Colorants of the DeviceN space it selects', space: CMYK_DEVICE_N },
  ])('gives a form without Resources whose Do operator names a copy a copy for a page whose DefaultRGB changes $reads', ({ space }) => {
    const document = pdf(
      [0, 1].map(index => ({
        page: `/Resources<</XObject<</G 8 0 R/Fm 9 0 R>>/ColorSpace<</CS1 ${space}${index === 0 ? '' : '/DefaultRGB[/ICCBased 201 0 R]'}>>>>`,
        content: '/Perceptual ri /G Do /RelativeColorimetric ri /Fm Do',
      })),
      [
        { number: 8, body: streamBody(`${FORM}/Resources<<>>`, RED) },
        { number: 9, body: streamBody(FORM, '/CS1 cs 0 sc 0 0 1 1 re f /G Do') },
        { number: 201, body: streamBody('/N 3', latin1Text(displayP3Bytes)) },
      ],
    );
    expect(convertForms(document, PASS)).toStrictEqual({ forms: 4, clones: 2 });
  });

  it('converts an appearance without Resources whose conversion adds overprint states once for pages that name the same image', () => {
    const document = imageAppearancePdf([30, 30]);
    convertToCmyk(document, FULL);
    expect([objectText(document, 14), entriesOf(at(document, 14, ['Resources', 'XObject']))?.get(pdfName('Im').bytes)]).toStrictEqual([
      '/GS1 gs 0 0 0 1 k /PWOPM0 gs\n0 0 1 1 re f\n/PWOPM1 gs /Im Do',
      pdfReference(30, 0),
    ]);
  });

  // ISO 32000-1:2008, 7.3.10: an indirect reference stands for the object it names, so a value held in an object of its own is the value held directly.
  it.each(INDIRECT_VALUES)(
    'converts a pattern without Resources whose conversion adds overprint states on pages of which the second holds $value in an object of its own as when both hold it directly',
    second => {
      const direct = indirectValuesPdf('pattern', { space: CALRGB, state: OVERPRINT, objects: [] });
      const indirect = indirectValuesPdf('pattern', second);
      convertToCmyk(direct, FULL);
      convertToCmyk(indirect, FULL);
      expect(objectText(indirect, 5)).toBe(objectText(direct, 5));
    },
  );

  it.each(INDIRECT_VALUES)(
    'writes one form without Resources whose conversion adds overprint states for pages of which the second holds $value in an object of its own',
    second => {
      expect(convertForms(indirectValuesPdf('form', second), PASS)).toStrictEqual({ forms: 1, clones: 0 });
    },
  );
});

describe('direct shadings that carriers reached from several holders paint', () => {
  it('samples the shading of a direct Type 3 font in a resource dictionary that two forms share for both forms', () => {
    // Each holder of a shared resource dictionary gets its own copy of a directly stored font, so each copy's shading takes the intent of the text that shows it.
    const keys = ['Resources', 'Font', 'T3', 'Resources', 'Shading', 'Sh1'];
    const outcome = byIntent(
      sharedFontFormsPdf,
      document => [9, 10].map(form => functionValue(document, at(document, form, keys))),
      'perceptual',
      'relativeColorimetric',
    );
    expect(outcome.document).toStrictEqual(outcome.intent);
    expect(outcome.document).not.toStrictEqual(outcome.other);
  });

  it('samples the direct shading of resources that pages inherit for each page that paints it through a form without Resources', () => {
    const outcome = byIntent(inheritedPagesPdf, pageShadings, 'perceptual', 'relativeColorimetric');
    expect(outcome.document).toStrictEqual(outcome.intent);
    expect(outcome.document).not.toStrictEqual(outcome.other);
  });
});

/** Counts the `PdfDictionaryEntries.get` calls for key `name` that `run` makes. */
const getsOf = (name: string, run: () => void): number => {
  const key = pdfName(name).bytes;
  const gets = vi.spyOn(PdfDictionaryEntries.prototype, 'get');
  try {
    run();
    return gets.mock.calls.filter(([asked]) => asked.length === key.length && asked.every((byte, index) => byte === key[index])).length;
  } finally {
    gets.mockRestore();
  }
};

const CS1_PAINT = '/CS1 cs 0.2 0.3 0.4 sc 0 0 1 1 re f';

/** A chain of `depth` forms from object 200, each painting the next under two intents, whose last sets CS1. */
const formChain = (depth: number): LoadedDocument =>
  pdf(
    [{ page: '/Resources<</XObject<</N 200 0 R>>>>', content: '/N Do' }],
    Array.from({ length: depth }, (_, index) => ({
      number: 200 + index,
      body:
        index === depth - 1
          ? streamBody(`${FORM}/Resources<</ColorSpace<</CS1 ${CALRGB}>>>>`, CS1_PAINT)
          : streamBody(`${FORM}/Resources<</XObject<</N ${String(201 + index)} 0 R>>>>`, '/N Do /Perceptual ri /N Do'),
    })),
  );

/** A form that shows text in the font it inherits and sets CS1, painted after `count` selections of font 5, whose dictionary is `font`. */
const fontSelectionsPdf = (font: string, count: number): LoadedDocument =>
  pdf(
    [
      {
        page: `/Resources<</XObject<</Fm 8 0 R>>/Font<<${Array.from({ length: count }, (_, index) => `/F${String(index)} 5 0 R`).join('')}>>>>`,
        content: Array.from({ length: count }, (_, index) => `/F${String(index)} 1 Tf /Fm Do`).join('\n'),
      },
    ],
    [
      { number: 5, body: font },
      { number: 6, body: streamBody('', '1000 0 d0 0 0 1 1 re f') },
      { number: 8, body: streamBody(`${FORM}/Resources<</ColorSpace<</CS1 ${CALRGB}>>>>`, `BT (A) Tj ET ${CS1_PAINT}`) },
    ],
  );

/** A form that sets CS1 and shows no text, painted after `count` states that `state` selects, with `count` Type 3 fonts from object 200. */
const variationPdf = (state: (index: number) => string, count: number): LoadedDocument =>
  pdf(
    [
      {
        page: `/Resources<</XObject<</Fm 8 0 R>>/Font<<${Array.from({ length: count }, (_, index) => `/F${String(index)} ${String(200 + index)} 0 R`).join('')}>>>>`,
        content: Array.from({ length: count }, (_, index) => `${state(index)} /Fm Do`).join('\n'),
      },
    ],
    [
      { number: 6, body: streamBody('', '1000 0 d0 0 0 1 1 re f') },
      { number: 8, body: streamBody(`${FORM}/Resources<</ColorSpace<</CS1 ${CALRGB}>>>>`, CS1_PAINT) },
      ...Array.from({ length: count }, (_, index) => ({ number: 200 + index, body: type3('/A 6 0 R', '/Resources<<>>') })),
    ],
  );

const profilePatternPdf = (count: number): LoadedDocument =>
  pdf(
    [{ page: '/Resources<</Pattern<</P 9 0 R>>>>', content: '/Pattern cs /P scn 0 0 5 5 re f' }],
    [
      { number: 9, body: streamBody(`${PATTERN}/Resources<</ColorSpace<</CS1[/ICCBased 200 0 R]>>>>`, '/CS1 cs 0.1 0.2 0.3 sc 0 0 1 1 re f\n'.repeat(count)) },
      { number: 200, body: streamBody('/N 3', latin1Text(srgbBytes)) },
    ],
  );

const profileResolves = (count: number): number => {
  const document = profilePatternPdf(count);
  const resolve = vi.spyOn(internalsFor(document).objects, 'resolve');
  try {
    convertOtherCarriers(document, PASS);
    return resolve.mock.calls.filter(([number]) => number === 200).length;
  } finally {
    resolve.mockRestore();
  }
};

/** Pages that share resource dictionary 9 and show a glyph of font 5, without Resources, that holds a dash array of `names` names. */
const dashPagesPdf = (pages: number, names: number): LoadedDocument =>
  pdf(
    Array.from({ length: pages }, () => ({ page: '/Resources 9 0 R', content: 'BT /F 12 Tf (A) Tj ET' })),
    [
      { number: 5, body: type3('/A 6 0 R') },
      {
        number: 6,
        body: streamBody('', `1000 0 d0 1 0 0 rg [${Array.from({ length: names }, (_, index) => `/n${String(index)}`).join(' ')}] 0 d 0 0 1 1 re f`),
      },
      { number: 9, body: '<</Font<</F 5 0 R>>>>' },
    ],
  );

const allGets = (pages: number, names: number): number => {
  const document = dashPagesPdf(pages, names);
  const gets = vi.spyOn(PdfDictionaryEntries.prototype, 'get');
  try {
    convertOtherCarriers(document, PASS);
    return gets.mock.calls.length;
  } finally {
    gets.mockRestore();
  }
};

/** Pages that each name CS1 as an Indexed space over DeviceRGB whose lookup is stream 7, decoded through Filter object 200, in resource dictionaries of their own, and paint form 8, which has no Resources. */
const lookupPagesPdf = (pages: number): LoadedDocument =>
  pdf(
    Array.from({ length: pages }, () => ({ page: '/Resources<</ColorSpace<</CS1[/Indexed/DeviceRGB 0 7 0 R]>>/XObject<</Fm 8 0 R>>>>', content: '/Fm Do' })),
    [
      { number: 7, body: streamBody('/Filter 200 0 R', 'ff0000>') },
      { number: 8, body: streamBody(FORM, '/CS1 cs 0 sc 0 0 1 1 re f') },
      { number: 200, body: '/ASCIIHexDecode' },
    ],
  );

const lookupFilterResolves = (pages: number): number => {
  const document = lookupPagesPdf(pages);
  const resolve = vi.spyOn(internalsFor(document).objects, 'resolve');
  try {
    convertForms(document, PASS);
    return resolve.mock.calls.filter(([number]) => number === 200).length;
  } finally {
    resolve.mockRestore();
  }
};

/** A page that shows glyph A of font 5, whose Resources name form 100, the first of `depth` forms that each paint the next `fan` times, the last of which paints form `100 + depth`, which sets an RGB colour. */
const glyphChainPdf = (depth: number, fan: number): LoadedDocument =>
  pdf(
    [{ page: '/Resources<</Font<</F 5 0 R>>>>', content: 'BT /F 12 Tf (A) Tj ET' }],
    [
      { number: 5, body: type3('/A 6 0 R', '/Resources<</XObject<</X 100 0 R>>>>') },
      { number: 6, body: streamBody('', `1000 0 d0 ${'/X Do '.repeat(fan)}`) },
      ...Array.from({ length: depth }, (_, index) => ({
        number: 100 + index,
        body: streamBody(`${FORM}/Resources<</XObject<</X ${String(101 + index)} 0 R>>>>`, '/X Do '.repeat(fan)),
      })),
      { number: 100 + depth, body: streamBody(`${FORM}/Resources<<>>`, RED) },
    ],
  );

const ALL_CODES = `<${Array.from({ length: 256 }, (_, code) => code.toString(16).padStart(2, '0')).join('')}>`;
/** A Type 3 font without Resources whose Encoding names every code and whose glyphs are all procedure 600. */
const ALL_CODES_FONT = `<</Type/Font/Subtype/Type3/FontBBox[0 0 1000 1000]/FontMatrix[0.001 0 0 0.001 0 0]/Encoding<</Differences[0 ${Array.from({ length: 256 }, (_, code) => `/g${String(code)}`).join(' ')}]>>/FirstChar 0/LastChar 255/Widths[${'1000 '.repeat(256)}]/CharProcs<<${Array.from({ length: 256 }, (_, code) => `/g${String(code)} 600 0 R`).join('')}>>>>`;
const ALL_CODES_GLYPH = { number: 600, body: streamBody('', '1000 0 d0 0 0 1 1 re f') };
/** Text that selects font F and shows every code `uses` times, each time after selecting the font again. */
const showAllCodes = (uses: number): string => `BT ${`/F 12 Tf ${ALL_CODES} Tj `.repeat(uses)}ET`;

/** `pages` pages that share resource dictionary 9 and paint form 8, whose text shows every code of font 5 `uses` times. */
const allCodesPagesPdf = (pages: number, uses: number): LoadedDocument =>
  pdf(
    Array.from({ length: pages }, () => ({ page: '/Resources 9 0 R', content: '/Fm Do' })),
    [
      { number: 5, body: ALL_CODES_FONT },
      ALL_CODES_GLYPH,
      { number: 8, body: streamBody(`${FORM}/Resources<</Font<</F 5 0 R>>>>`, showAllCodes(uses)) },
      { number: 9, body: '<</XObject<</Fm 8 0 R>>>>' },
    ],
  );

/** A page that fills and strokes in CS1, a Separation space whose colorant name has `length` bytes, and paints form 8, whose text shows every code of font 5 eight times. */
const colorantPdf = (length: number): LoadedDocument =>
  pdf(
    [
      {
        page: `/Resources<</XObject<</Fm 8 0 R>>/ColorSpace<</CS1[/Separation/${'N'.repeat(length)}/DeviceRGB<</FunctionType 2/Domain[0 1]/C0[0 0 0]/C1[1 1 1]/N 1>>]>>>>`,
        content: '/CS1 cs /CS1 CS /Fm Do',
      },
    ],
    [{ number: 5, body: ALL_CODES_FONT }, ALL_CODES_GLYPH, { number: 8, body: streamBody(`${FORM}/Resources<</Font<</F 5 0 R>>>>`, showAllCodes(8)) }],
  );

/** A page that paints forms 100 to 99 + `forms`, or fills with coloured tiling patterns of those numbers, which each run `content` with Resources 9, holding `category`; `names` entries named `prefix` and 0 up to `names` - 1 in it name object 30. */
const sharedResourcesPdf = (shape: {
  carrier?: 'form' | 'pattern';
  forms: number;
  names: number;
  category: string;
  prefix: string;
  content: string;
}): LoadedDocument => {
  const patterns = shape.carrier === 'pattern';
  const numbers = Array.from({ length: shape.forms }, (_, index) => index);
  return pdf(
    [
      {
        page: `/Resources<</${patterns ? 'Pattern' : 'XObject'}<<${numbers.map(index => `/F${String(index)} ${String(100 + index)} 0 R`).join('')}>>>>`,
        content: numbers.map(index => (patterns ? `/Pattern cs /F${String(index)} scn 0 0 1 1 re f` : `/F${String(index)} Do`)).join(' '),
      },
    ],
    [
      { number: 9, body: `<</${shape.category}<<${Array.from({ length: shape.names }, (_, index) => `/${shape.prefix}${String(index)} 30 0 R`).join('')}>>>>` },
      { number: 30, body: '<</Type/ExtGState>>' },
      ...numbers.map(index => ({ number: 100 + index, body: streamBody(`${patterns ? PATTERN : FORM}/Resources 9 0 R`, shape.content) })),
    ],
  );
};

/** The `PdfDictionaryEntries.has` calls that `run` makes for `document`. */
const hasCalls = (
  document: LoadedDocument,
  run: (document: LoadedDocument) => void = (scanned): void => {
    scanPaint(scanned, PASS);
  },
): number => {
  const has = vi.spyOn(PdfDictionaryEntries.prototype, 'has');
  try {
    run(document);
    return has.mock.calls.length;
  } finally {
    has.mockRestore();
  }
};

const INLINE_RGB = 'BI /W 1 /H 1 /CS /RGB /BPC 8 /F /AHx ID ff0000> EI';

/** A page that paints form 100, the first of `depth` forms that each paint the next twice, the last of which sets an RGB colour. */
const doublingChainPdf = (depth: number): LoadedDocument =>
  pdf(
    [{ page: '/Resources<</XObject<</N 100 0 R>>>>', content: '/N Do' }],
    Array.from({ length: depth + 1 }, (_, index) => ({
      number: 100 + index,
      body:
        index === depth
          ? streamBody(`${FORM}/Resources<<>>`, RED)
          : streamBody(`${FORM}/Resources<</XObject<</N ${String(101 + index)} 0 R>>>>`, '/N Do /N Do'),
    })),
  );

/** The `PdfDictionaryEntries.get` calls that collecting the intents images are painted with makes for `document`. */
const imageScanGets = (document: LoadedDocument): number => {
  const gets = vi.spyOn(PdfDictionaryEntries.prototype, 'get');
  try {
    convertImages(document, PASS);
    return gets.mock.calls.length;
  } finally {
    gets.mockRestore();
  }
};

/** A page that shows glyph A of font 5, whose Resources are empty, after selecting each of `count` CalRGB spaces whose red gammas differ, so that the glyph starts in `count` states. */
const glyphStatesPdf = (count: number): LoadedDocument =>
  pdf(
    [
      {
        page: `/Resources<</ColorSpace<<${Array.from({ length: count }, (_, index) => `/C${String(index)}[/CalRGB<</WhitePoint[0.9505 1 1.089]/Gamma[${String(1 + index / 1000)} 1.8 1.8]>>]`).join('')}>>/Font<</F 5 0 R>>>>`,
        content: Array.from({ length: count }, (_, index) => `/C${String(index)} cs BT /F 12 Tf (A) Tj ET`).join('\n'),
      },
    ],
    [
      { number: 5, body: type3('/A 6 0 R', '/Resources<<>>') },
      { number: 6, body: streamBody('', '1000 0 d0 0 0 1 1 re f') },
    ],
  );

/** The `Array.prototype.filter` calls that planning `document` makes. */
const filterCalls = (document: LoadedDocument): number => {
  const filters = vi.spyOn(Array.prototype, 'filter');
  try {
    scanPaint(document, PASS);
    return filters.mock.calls.length;
  } finally {
    filters.mockRestore();
  }
};

/** `pages` pages with resource dictionaries of their own that paint form 8 after Perceptual and form 9 after RelativeColorimetric; form 9 has no Resources, is encoded as ASCIIHex digits, ends with `padding`, selects GS, a state each page holds in an object of its own with another line width, and paints form 8. */
const hexCopiesPdf = (pages: number, options: LoadOptions = {}, padding = ''): LoadedDocument =>
  pdf(
    Array.from({ length: pages }, (_, index) => ({
      page: `/Resources<</XObject<</G 8 0 R/Fm 9 0 R>>/ExtGState<</GS ${String(200 + index)} 0 R>>>>`,
      content: '/Perceptual ri /G Do /RelativeColorimetric ri /Fm Do',
    })),
    [
      { number: 8, body: streamBody(`${FORM}/Resources<<>>`, RED) },
      {
        number: 9,
        body: streamBody(
          `${FORM}/Filter/ASCIIHexDecode`,
          `${Array.from(`/GS gs /G Do${padding}`, character => (character.codePointAt(0) ?? 0).toString(16).padStart(2, '0')).join('')}>`,
        ),
      },
      ...Array.from({ length: pages }, (_, index) => ({ number: 200 + index, body: `<</Type/ExtGState/LW ${String(index)}>>` })),
    ],
    options,
  );

/** The streams that ASCIIHexDecode and the other filters that bound their output decode while the form pass writes what `scanPaint` planned for `document`, and the forms it writes. */
const writerDecodes = (document: LoadedDocument): readonly [number, FormConversionReport] => {
  const plan = scanPaint(document, PASS);
  const decodes = vi.spyOn(BoundedOutput.prototype, 'toUint8Array');
  try {
    const report = convertForms(document, PASS, plan);
    return [decodes.mock.calls.length, report];
  } finally {
    decodes.mockRestore();
  }
};

const UNSHOWN_GLYPHS = 50;

/** `pages` pages with resource dictionaries of their own that name font 5, a Type 3 font with empty Resources whose CharProcs hold UNSHOWN_GLYPHS glyphs that no text shows, and differ in a Properties entry. */
const unshownGlyphsPdf = (pages: number): LoadedDocument =>
  pdf(
    Array.from({ length: pages }, (_, index) => ({ page: `/Resources<</Font<</F 5 0 R>>/Properties<</X${String(index)} 1>>>>`, content: '0 0 1 1 re f' })),
    [
      {
        number: 5,
        body: type3(Array.from({ length: UNSHOWN_GLYPHS }, (_, index) => `/g${String(index)} ${String(200 + index)} 0 R`).join(''), '/Resources<<>>'),
      },
      ...Array.from({ length: UNSHOWN_GLYPHS }, (_, index) => ({ number: 200 + index, body: streamBody('', `1000 0 d0 ${RED}`) })),
    ],
  );

/** How often the plan scan of `document` goes through the entries of the CharProcs dictionary of font 5, as the document's parsed objects hold it. */
const charProcsWalks = (document: LoadedDocument): number => {
  const charProcs = entriesOf(entriesOf(deref(document, pdfReference(5, 0)))?.get(pdfName('CharProcs').bytes));
  const entries = vi.spyOn(PdfDictionaryEntries.prototype, 'entries');
  try {
    scanPaint(document, PASS);
    return entries.mock.contexts.filter(context => context === charProcs).length;
  } finally {
    entries.mockRestore();
  }
};

const UNPAINTED_PATTERNS = 20;

/** `pages` pages that name Pattern category 11, which holds UNPAINTED_PATTERNS coloured tiling patterns that nothing paints, through one shared resource dictionary or through dictionaries of their own. */
const unpaintedPatternsPdf = (pages: number, shared: boolean): LoadedDocument =>
  pdf(
    Array.from({ length: pages }, (_, index) => ({
      page: shared ? '/Resources 10 0 R' : `/Resources<</Pattern 11 0 R/Properties<</X${String(index)} 1>>>>`,
      content: '0 0 1 1 re f',
    })),
    [
      { number: 10, body: '<</Pattern 11 0 R>>' },
      { number: 11, body: `<<${Array.from({ length: UNPAINTED_PATTERNS }, (_, index) => `/P${String(index)} ${String(200 + index)} 0 R`).join('')}>>` },
      ...Array.from({ length: UNPAINTED_PATTERNS }, (_, index) => ({ number: 200 + index, body: streamBody(`${PATTERN}/Resources<<>>`, RED) })),
    ],
  );

/** How often the plan scan of `document` goes through the entries of Pattern category 11, as the document's parsed objects hold it. */
const patternCategoryWalks = (document: LoadedDocument): number => {
  const category = entriesOf(deref(document, pdfReference(11, 0)));
  const entries = vi.spyOn(PdfDictionaryEntries.prototype, 'entries');
  try {
    scanPaint(document, PASS);
    return entries.mock.contexts.filter(context => context === category).length;
  } finally {
    entries.mockRestore();
  }
};

describe('repeated work of the carrier scan', () => {
  it('goes through a Pattern category of patterns that nothing paints once however many pages name it, through one resource dictionary or dictionaries of their own', () => {
    expect(
      [2, 8].flatMap(pages => [patternCategoryWalks(unpaintedPatternsPdf(pages, true)), patternCategoryWalks(unpaintedPatternsPdf(pages, false))]),
    ).toStrictEqual([1, 1, 1, 1]);
  });

  it('decodes a filtered form without Resources that pages give copies of their own once when it writes the copies', () => {
    expect([writerDecodes(hexCopiesPdf(2)), writerDecodes(hexCopiesPdf(6))]).toStrictEqual([
      [1, { forms: 4, clones: 2 }],
      [1, { forms: 8, clones: 6 }],
    ]);
  });

  it('goes through the glyphs of a Type 3 font that pages with resource dictionaries of their own name once for every page', () => {
    expect([charProcsWalks(unshownGlyphsPdf(2)), charProcsWalks(unshownGlyphsPdf(8))]).toStrictEqual([1, 1]);
  });

  it('sorts the reaches of a glyph that text shows in 40 states as often as those of one shown in 20', () => {
    expect(filterCalls(glyphStatesPdf(40))).toBe(filterCalls(glyphStatesPdf(20)));
  });

  it('looks up the procedure that a code of a font names once however many text operators on however many pages show it', () => {
    expect(getsOf('g7', () => scanPaint(allCodesPagesPdf(4, 8), PASS))).toBe(1);
  });

  it('visits the sites of a form whose glyphs take the page resources once for pages that share one resource dictionary', () => {
    // The first page reaches the glyph again from each text operator after the first, and each further page only reaches the form again, one step and its one read.
    expect(scanPaint(allCodesPagesPdf(4, 8), PASS).budget.used).toBe(7 + 3 * (1 + 1));
  });

  it('charges looking up again for another page each name of a form without Resources that a d1 glyph paints', () => {
    // The second page looks up again the glyph's one name and every name of form 10; only the latter grows with the three added names.
    expect(nestedStencilSteps('/Inner Do /M1 Do /M2 Do /M3 Do') - nestedStencilSteps('/Inner Do')).toBe(3);
  });

  it('charges for another page each name of it that a glyph looks up behind the conversion of the form that shows it', () => {
    // A name that the glyph adds is looked up on each of the three further pages for the conversion of the form and for that of the glyph, and its value there, found once for both, takes a step.
    expect(pageGlyphSteps('/S0 gs /S1 gs /S2 gs') - pageGlyphSteps('/S0 gs')).toBe(2 * 3 * (1 + 1 + 1));
  });

  it('charges reading a glyph again to keep the space that its inline image names, and deciding the plan again', () => {
    // The place under another intent reads the glyph again, and the two pages and the two starts of the glyph are the reaches of the plan.
    expect(intentGlyphSteps('DeviceRGB') - intentGlyphSteps('DeviceGray')).toBe(2 * INTENT_GLYPH.length + 4);
  });

  it('charges each further reach of a known glyph one step whatever the length of the colorant name of the space its text fills with', () => {
    // The glyph has no reads, and the second to eighth text operators reach it again in the state the first did.
    expect([20, 20_000].map(length => scanPaint(colorantPdf(length), PASS).budget.used)).toStrictEqual([7, 7]);
  });

  it('reads the innermost form of a chain that paints each form twice as often at depth 6 as at depth 3', () => {
    expect(getsOf('CS1', () => convertForms(formChain(6), PASS))).toBe(getsOf('CS1', () => convertForms(formChain(3), PASS)));
  });

  it('converts once each form of a chain of 40 that a shown glyph paints, each form painting the next four times', () => {
    const document = glyphChainPdf(40, 4);
    const report = convertToCmyk(document, FULL);
    expect([report.forms, objectText(document, 140)]).toStrictEqual([{ forms: 41, clones: 0 }, onPage('', '', RED)]);
  });

  it.each([
    { selections: 'Tf operators naming one TrueType font', font: '<</Type/Font/Subtype/TrueType/BaseFont/Arial>>' },
    { selections: 'Tf operators naming one Type 3 font', font: type3('/A 6 0 R', '/Resources<<>>') },
  ])('reads a form shown after 1,000 $selections as often as after 2', ({ font }) => {
    expect(getsOf('CS1', () => convertForms(fontSelectionsPdf(font, 1000), PASS))).toBe(getsOf('CS1', () => convertForms(fontSelectionsPdf(font, 2), PASS)));
  });

  it('reads a form painted after 1,000 Type 3 fonts when it shows no text as often as after 2', () => {
    const [many, two] = [1000, 2].map(count =>
      getsOf('CS1', () =>
        convertForms(
          variationPdf(index => `/F${String(index)} 1 Tf`, count),
          PASS,
        ),
      ),
    );
    expect(many).toBe(two);
  });

  it.each([
    // ISO 32000-1:2008, 9.3.6, Table 106: mode 4 fills as mode 0 does, and 6 fills and strokes as 2 does.
    [0, 4],
    [2, 6],
  ])('reads a form painted after text rendering modes %i and %i, which select the same painting, as often as after the first alone', (first, second) => {
    const [both, one] = [second, first].map(other =>
      getsOf('CS1', () =>
        convertForms(
          variationPdf(index => `${String(index % 2 === 0 ? first : other)} Tr`, 4),
          PASS,
        ),
      ),
    );
    expect(both).toBe(one);
  });

  it('decodes an Indexed lookup that pages name in colour space categories of their own as often for eight pages as for two', () => {
    expect(lookupFilterResolves(8)).toBe(lookupFilterResolves(2));
  });

  it('resolves the profile of a pattern that sets its ICCBased space 1,000 times as often as one that sets it twice', () => {
    expect(profileResolves(1000)).toBe(profileResolves(2));
  });

  it.each([
    { search: 'free overprint state names', category: 'ExtGState', prefix: 'PWOPM', content: RED },
    { search: 'free inline image names', category: 'XObject', prefix: 'PWIM', content: `${RED} ${INLINE_RGB}` },
  ])('searches the $search of a direct category in a resource dictionary that forms share once, not once for each form', shape => {
    // Each further form costs the same whatever the number of names the search passes over.
    const calls = (forms: number, names: number): number => hasCalls(sharedResourcesPdf({ ...shape, forms, names }));
    expect(calls(20, 400) - calls(10, 400)).toBe(calls(20, 200) - calls(10, 200));
  });

  it.each([
    { search: 'free overprint state names', category: 'ExtGState', prefix: 'PWOPM', content: RED },
    { search: 'free inline image names', category: 'XObject', prefix: 'PWIM', content: `${RED} ${INLINE_RGB}` },
  ])('searches the $search of a direct category in a resource dictionary that patterns share once when it converts them', shape => {
    const calls = (forms: number, names: number): number =>
      hasCalls(sharedResourcesPdf({ ...shape, carrier: 'pattern', forms, names }), (document): void => {
        convertOtherCarriers(document, PASS);
      });
    expect(calls(20, 400) - calls(10, 400)).toBe(calls(20, 200) - calls(10, 200));
  });

  it('reads a chain of forms that each paint the next twice linearly in its depth when it collects the intents images are painted with', () => {
    const [six, nine, twelve] = [imageScanGets(doublingChainPdf(6)), imageScanGets(doublingChainPdf(9)), imageScanGets(doublingChainPdf(12))];
    expect(twelve - nine).toBe(nine - six);
  });

  it('reads a glyph of a font without Resources that pages sharing one resource dictionary show linearly in the pages and not at all for its dash array names', () => {
    const [two, four, eight] = [allGets(2, 8), allGets(4, 8), allGets(8, 8)];
    expect([eight - four, allGets(4, 64)]).toStrictEqual([2 * (four - two), four]);
  });
});

interface LimitRuns {
  readonly atLimit: () => void;
  readonly pastLimit: () => void;
}

/** Runs the form pass on documents from `build` with `maxCarrierScanSteps` set to `limit` and to one less. */
const limitRuns = (build: () => LoadedDocument, limit: number): LimitRuns => ({
  atLimit: () => {
    convertForms(build(), { ...PASS, maxCarrierScanSteps: limit });
  },
  pastLimit: () => {
    convertForms(build(), { ...PASS, maxCarrierScanSteps: limit - 1 });
  },
});

const PADDED_FORM = `${CS1_PAINT} %${'x'.repeat(2000)}`;
const PAGES = 20;

/** Pages from 20 that each paint form 8, without Resources, and define CS1 as a CalRGB space whose red gamma `gamma` gives. */
const formPagesPdf = (gamma: (index: number) => string): LoadedDocument =>
  pdf(
    Array.from({ length: PAGES }, (_, index) => ({
      page: `/Resources<</ColorSpace<</CS1[/CalRGB<</WhitePoint[0.9505 1 1.089]/Gamma[${gamma(index)} 1.8 1.8]>>]>>/XObject<</Fm 8 0 R>>>>`,
      content: '/Fm Do',
    })),
    [{ number: 8, body: streamBody(FORM, PADDED_FORM) }],
  );

const STATES = 6;
const HEX_DECODED = `0 0 1 1 re f${' '.repeat(3000)}`;
const hexEncoded = (spacing: string): string =>
  `${Array.from({ length: HEX_DECODED.length }, (_, index) => HEX_DECODED.charCodeAt(index).toString(16).padStart(2, '0')).join(spacing)}>`;

/** A page that paints form 8, encoded as ASCIIHex digits separated by `spacing`, in STATES fill spaces. */
const hexFormPdf = (spacing: string): LoadedDocument =>
  pdf(
    [
      {
        page: `/Resources<</XObject<</Fm 8 0 R>>/ColorSpace<<${Array.from({ length: STATES }, (_, index) => `/CS${String(index)}[/CalRGB<</WhitePoint[0.9505 1 1.089]/Gamma[${String(1 + index / 10)} 1.8 1.8]>>]`).join('')}>>>>`,
        content: Array.from({ length: STATES }, (_, index) => `/CS${String(index)} cs /Fm Do`).join('\n'),
      },
    ],
    [{ number: 8, body: streamBody(`${FORM}/Resources<<>>/Filter/ASCIIHexDecode`, hexEncoded(spacing)) }],
  );

const IMAGE_SIDE = 20;
// The image samples are hexadecimal digits, so the form holds twice the bytes that decoding the image gives.
const IMAGE_FORM = `0.5 0.5 0.5 sc 0 0 1 1 re f q BI /W ${String(IMAGE_SIDE)} /H ${String(IMAGE_SIDE)} /CS /RGB /BPC 8 /F /AHx ID ${'ff8000'.repeat(IMAGE_SIDE * IMAGE_SIDE)}> EI Q`;

/** A page that paints form 8, unfiltered, which fills in the space it inherits and draws an inline RGB image, in STATES fill spaces. */
const imageFormPdf = (): LoadedDocument =>
  pdf(
    [
      {
        page: `/Resources<</XObject<</Fm 8 0 R>>/ColorSpace<<${Array.from({ length: STATES }, (_, index) => `/CS${String(index)}[/CalRGB<</WhitePoint[0.9505 1 1.089]/Gamma[${String(1 + index / 10)} 1.8 1.8]>>]`).join('')}>>>>`,
        content: Array.from({ length: STATES }, (_, index) => `/CS${String(index)} cs /Fm Do`).join('\n'),
      },
    ],
    [{ number: 8, body: streamBody(`${FORM}/Resources<<>>`, IMAGE_FORM) }],
  );

const JPEG_FORM = `0.5 0.5 0.5 sc 0 0 1 1 re f q ${INLINE_JPEG} Q`;

/** A page that paints form 8, unfiltered, which fills in the space it inherits and draws an 8 by 8 inline JPEG, in STATES fill spaces. */
const jpegFormPdf = (): LoadedDocument =>
  pdf(
    [
      {
        page: `/Resources<</XObject<</Fm 8 0 R>>/ColorSpace<<${Array.from({ length: STATES }, (_, index) => `/CS${String(index)}[/CalRGB<</WhitePoint[0.9505 1 1.089]/Gamma[${String(1 + index / 10)} 1.8 1.8]>>]`).join('')}>>>>`,
        content: Array.from({ length: STATES }, (_, index) => `/CS${String(index)} cs /Fm Do`).join('\n'),
      },
    ],
    [{ number: 8, body: streamBody(`${FORM}/Resources<<>>`, JPEG_FORM) }],
  );

/** Runs the form pass on `jpegFormPdf` with `steps` as `maxCarrierScanSteps`, transcoding its inline JPEG. */
const transcode = (steps: number) => (): void => {
  convertForms(jpegFormPdf(), { ...PASS, compressedRgbImages: 'transcode', maxCarrierScanSteps: steps });
};

const REVISIT_PAGES = 40;
const REVISIT_USES = 4;
const LONG_FONT = `F${'f'.repeat(99)}`;

/** Pages with resource dictionaries of their own that paint form 8, whose text shows every code of font 5, a Type 3 font without Resources that form 8 names by a 100-byte name, REVISIT_USES times. */
const revisitPdf = (): LoadedDocument =>
  pdf(
    Array.from({ length: REVISIT_PAGES }, () => ({ page: '/Resources<</XObject<</Fm 8 0 R>>>>', content: '/Fm Do' })),
    [
      { number: 5, body: ALL_CODES_FONT },
      ALL_CODES_GLYPH,
      {
        number: 8,
        body: streamBody(`${FORM}/Resources<</Font<</${LONG_FONT} 5 0 R>>>>`, `BT ${`/${LONG_FONT} 12 Tf ${ALL_CODES} Tj `.repeat(REVISIT_USES)}ET`),
      },
    ],
  );

const CARRIER_PAGES = 40;
const carrierPagesPdf = (): LoadedDocument =>
  pdf(
    Array.from({ length: CARRIER_PAGES }, () => ({ page: '/Resources<</XObject<</Fm 8 0 R>>>>', content: '/Fm Do' })),
    [
      { number: 5, body: type3('/A 6 0 R') },
      { number: 6, body: streamBody('', '1000 0 d0 0 0 1 1 re f') },
      { number: 8, body: streamBody(`${FORM}/Resources<</Font<</F 5 0 R>>>>`, 'BT /F 12 Tf (A) Tj ET') },
    ],
  );

// Code 65, which the fonts show, names A, and the 99 codes after it name glyphs of 21 or 22 bytes.
const SHARED_NAMES = ['A', ...Array.from({ length: 99 }, (_, index) => `${'n'.repeat(20)}${String(index)}`)];
const SHARED_DIFFERENCES = `65 ${SHARED_NAMES.map(name => `/${name}`).join(' ')}`;
const sharedEncodingFont = (charProc: number): string =>
  `<<${TYPE3.replace('/Encoding<</Type/Encoding/Differences[65/A/B]>>', '/Encoding<</Type/Encoding/Differences 200 0 R>>')}/CharProcs<</A ${String(charProc)} 0 R>>/Resources<<>>>>`;
const sharedDifferencesPdf = (): LoadedDocument =>
  pdf(
    [{ page: '/Resources<</Font<</F 5 0 R/G 7 0 R>>>>', content: BOTH_FONTS }],
    [
      { number: 5, body: sharedEncodingFont(6) },
      { number: 6, body: streamBody('', '1000 0 d0 0 0 1 1 re f') },
      { number: 7, body: sharedEncodingFont(8) },
      { number: 8, body: streamBody('', '1000 0 d0 0 0 1 1 re f') },
      { number: 200, body: `[${SHARED_DIFFERENCES}]` },
    ],
  );

const SPOT_PAGES = 8;
const COLORANT = 2000;

/** Pages with resource dictionaries of their own that each name, as CS1, Separation space 200, whose colorant name has COLORANT bytes and whose alternate is DeviceRGB, and paint form 8, which has no Resources and selects CS1. */
const spotPagesPdf = (): LoadedDocument =>
  pdf(
    Array.from({ length: SPOT_PAGES }, () => ({ page: '/Resources<</ColorSpace<</CS1 200 0 R>>/XObject<</Fm 8 0 R>>>>', content: '/Fm Do' })),
    [
      { number: 8, body: streamBody(FORM, '/CS1 cs 0.5 sc 0 0 1 1 re f') },
      { number: 200, body: `[/Separation/${'N'.repeat(COLORANT)}/DeviceRGB<</FunctionType 2/Domain[0 1]/C0[1 1 1]/C1[1 0 0]/N 1>>]` },
    ],
  );

const OVERPRINT_PAGES = 8;
/** Walking an `overprintWidth` state the first time costs a step for each of its five entries and for each byte of its keys and of the name ExtGState. */
const OVERPRINT_WALK = 5 + 'TypeOPopOPMLW'.length + 'ExtGState'.length;
/** Comparing what a name of a form names walks that form's dictionary once: a step for each entry and each byte of its keys `keys`, the bytes of the names XObject and Form, and a step for each of the four numbers of its BBox. */
const formWalk = (keys: ReadonlyArray<string>): number => keys.length + keys.join('').length + 'XObjectForm'.length + 4;
const OVERPRINT_FORM = `/GS1 gs 0 0 0 rg 0 0 1 1 re f %${'x'.repeat(2000)}`;

/** Pages with resource dictionaries of their own that each name, as GS1, an overprint state of their own that differs from the others only in its line width, and paint form 8, which has no Resources and selects GS1. */
const overprintPagesPdf = (): LoadedDocument =>
  pdf(
    Array.from({ length: OVERPRINT_PAGES }, (_, index) => ({
      page: `/Resources<</ExtGState<</GS1 ${String(200 + index)} 0 R>>/XObject<</Fm 8 0 R>>>>`,
      content: '/Fm Do',
    })),
    [
      { number: 8, body: streamBody(FORM, OVERPRINT_FORM) },
      ...Array.from({ length: OVERPRINT_PAGES }, (_, index) => ({ number: 200 + index, body: overprintWidth(index) })),
    ],
  );

const INDEXED_FORM = `/CS1 cs 0 sc 0 0 1 1 re f %${'x'.repeat(2000)}`;

/** Two pages that paint form 8, without Resources, and define CS1 as an Indexed space over DeviceRGB with one colour whose lookup holds `first` and `second`. */
const indexedPagesPdf = (first: string, second: string): LoadedDocument =>
  pdf(
    [first, second].map(lookup => ({ page: `/Resources<</ColorSpace<</CS1[/Indexed/DeviceRGB 0 <${lookup}>]>>/XObject<</Fm 8 0 R>>>>`, content: '/Fm Do' })),
    [{ number: 8, body: streamBody(FORM, INDEXED_FORM) }],
  );

// The form is long enough that the limit leaves room for decoding the output intent profile the conversion writes.
const BUDGET_FORM = `0 0 1 1 re f %${'x'.repeat(60_000)}`;
const CMYK_SHADING = '<</ShadingType 2/ColorSpace/DeviceCMYK/Coords[0 0 10 0]/Function<</FunctionType 2/Domain[0 1]/C0[0 0 0 0]/C1[1 0 0 0]/N 1>>>>';

/** A page that paints form 8, which holds a shading and converts alike in every state, under three intents. */
const sharedBudgetPdf = (): LoadedDocument =>
  pdf(
    [{ page: '/Resources<</XObject<</Fm 8 0 R>>>>', content: '/Fm Do /Perceptual ri /Fm Do /Saturation ri /Fm Do' }],
    [{ number: 8, body: streamBody(`${FORM}/Resources<</Shading<</Sh1 ${CMYK_SHADING}>>>>`, BUDGET_FORM) }],
  );

const CASCADE_INNER = '/GS1 gs 0 0 0 rg 0 0 1 1 re f';
const CASCADE_OUTER = '/Fm2 Do';

/** Two pages with resource dictionaries of their own, which name as GS1 overprint states 9 and 10 that differ only in their line width, and paint form 8, without Resources, which paints form 7, also without Resources, whose conversion adds overprint states. */
const cascadePdf = (): LoadedDocument =>
  pdf(
    [9, 10].map(state => ({ page: `/Resources<</ExtGState<</GS1 ${String(state)} 0 R>>/XObject<</Fm1 8 0 R/Fm2 7 0 R>>>>`, content: '/Fm1 Do' })),
    [
      { number: 7, body: streamBody(FORM, CASCADE_INNER) },
      { number: 8, body: streamBody(FORM, CASCADE_OUTER) },
      { number: 9, body: overprintWidth(1) },
      { number: 10, body: overprintWidth(2) },
    ],
  );

const CASCADE_IMAGE = `/Fm2 Do q BI /W 40 /H 40 /CS /RGB /BPC 8 /F /AHx ID ${'ff0000'.repeat(1600)}> EI Q`;

/** The two pages of `cascadePdf`, whose form 8 also draws a 40 by 40 inline RGB image that conversion moves to an image XObject. */
const cascadeImagePdf = (): LoadedDocument =>
  pdf(
    [9, 10].map(state => ({ page: `/Resources<</ExtGState<</GS1 ${String(state)} 0 R>>/XObject<</Fm1 8 0 R/Fm2 7 0 R>>>>`, content: '/Fm1 Do' })),
    [
      { number: 7, body: streamBody(FORM, CASCADE_INNER) },
      { number: 8, body: streamBody(FORM, CASCADE_IMAGE) },
      { number: 9, body: overprintWidth(1) },
      { number: 10, body: overprintWidth(2) },
    ],
  );

/** `inner` inside `levels` nested arrays. */
const nested = (levels: number, inner: string): string => `${'['.repeat(levels)}${inner}${']'.repeat(levels)}`;

/** `count` objects from `first` on, each `levels` arrays deep around a reference to the next, and the last around 0. */
const chain = (first: number, count: number, levels: number): ReadonlyArray<TestObject> =>
  Array.from({ length: count }, (_, index) => ({
    number: first + index,
    body: nested(levels, index === count - 1 ? '0' : `${String(first + index + 1)} 0 R`),
  }));

/** Two pages with resource dictionaries of their own that each store in their Font category a Type 3 font whose glyph A is an object of its own, glyphs 30 and 31 of equal content, and paint form 9, which has no Resources, sets overprint mode 1, paints black and shows A, the second page after an ri operator. */
const directType3Pdf = (): LoadedDocument =>
  pdf(
    [30, 31].map((number, index) => ({
      page: `/Resources<</XObject<</Fm 9 0 R>>/ExtGState<</GS 12 0 R>>/Font<</F ${type3(`/A ${String(number)} 0 R`, '/Resources<<>>')}>>>>`,
      content: index === 0 ? '/Fm Do' : '/Perceptual ri /Fm Do',
    })),
    [
      { number: 9, body: streamBody(FORM, '/GS gs 0 0 0 rg 0 0 1 1 re f BT /F 12 Tf (A) Tj ET') },
      { number: 12, body: OVERPRINT },
      ...[30, 31].map(number => glyph(number, RED)),
    ],
  );

/** The steps of the plan scan for two pages that name, as E, images of their own of equal content with `pixels` gray samples each, and paint pattern 9, which has no Resources, sets overprint mode 1, paints red and paints E. */
const equalImagesSteps = (pixels: number): number =>
  planSteps(() =>
    pdf(
      [30, 31].map(number => ({
        page: `/Resources<</Pattern<</P 9 0 R>>/ExtGState<</GS 15 0 R>>/XObject<</E ${String(number)} 0 R>>>>`,
        content: '/Pattern cs /P scn 0 0 10 10 re f',
      })),
      [
        { number: 15, body: OVERPRINT },
        { number: 9, body: streamBody(PATTERN, `/GS gs ${RED} /E Do`) },
        ...[30, 31].map(number => ({
          number,
          body: streamBody(`/Type/XObject/Subtype/Image/Width ${String(pixels)}/Height 1/ColorSpace/DeviceGray/BitsPerComponent 8`, 'a'.repeat(pixels)),
        })),
      ],
    ),
  );

/** Two pages with resource dictionaries of their own whose graphics state GS, which sets overprint mode 1, holds `value(page)` under a key that conversion does not read, and that paint pattern 9, which has no Resources and sets GS before painting red. */
const deepStatePdf = (value: (page: number) => string, objects: ReadonlyArray<TestObject>) => (): LoadedDocument =>
  pdf(
    [0, 1].map(page => ({
      page: `/Resources<</Pattern<</P 9 0 R>>/ExtGState<</GS <</Type/ExtGState/OP true/op true/OPM 1/X ${value(page)}>>>>>>`,
      content: '/Pattern cs /P scn 0 0 10 10 re f',
    })),
    [{ number: 9, body: streamBody(PATTERN, `/GS gs ${RED}`) }, ...objects],
  );

/** Two pages with resource dictionaries of their own whose graphics states GS differ in line width and hold `value`, which can name objects 100 to 119, a chain of references each 250 arrays deep, and that paint pattern 9, which has no Resources and sets GS before painting red. */
const widthStatePdf = (value: string) => (): LoadedDocument =>
  pdf(
    [1, 2].map(width => ({
      page: `/Resources<</Pattern<</P 9 0 R>>/ExtGState<</GS <</Type/ExtGState/LW ${String(width)}/X ${value}>>>>>>`,
      content: '/Pattern cs /P scn 0 0 10 10 re f',
    })),
    [{ number: 9, body: streamBody(PATTERN, `/GS gs ${RED}`) }, ...chain(100, 20, 250)],
  );

/** `pages` pages that inherit from the Pages node one direct resource dictionary, whose graphics state GS sets overprint mode 1 and holds an array of `items` integers, and that paint pattern 9, which has no Resources and sets GS before painting red. */
const inheritedStatePdf = (pages: number, items: number) => (): LoadedDocument =>
  pdf(
    Array.from({ length: pages }, () => ({ content: '/Pattern cs /P scn 0 0 10 10 re f' })),
    [{ number: 9, body: streamBody(PATTERN, `/GS gs ${RED}`) }],
    {},
    `/Resources<</Pattern<</P 9 0 R>>/ExtGState<</GS <</Type/ExtGState/OP true/op true/OPM 1/X[${Array.from({ length: items }, (_, index) => String(index)).join(' ')}]>>>>>>`,
  );

const INDEXED_LOOKUP = 'ff0000'.repeat(256);
const INDEXED_IMAGE = streamBody(`/Type/XObject/Subtype/Image/Width 1/Height 1/ColorSpace[/Indexed/DeviceRGB 255 <${INDEXED_LOOKUP}>]/BitsPerComponent 8`, 'a');

/** `pages` pages with resource dictionaries of their own that name image 30, whose object is `image`, as E, and paint pattern 9, which has no Resources, selects the overprint state GS, paints red and paints E. */
const sameImagePdf = (image: string, pages: number) => (): LoadedDocument =>
  pdf(
    Array.from({ length: pages }, () => ({
      page: `/Resources<</Pattern<</P 9 0 R>>/ExtGState<</GS 15 0 R>>/XObject<</E 30 0 R>>>>`,
      content: '/Pattern cs /P scn 0 0 10 10 re f',
    })),
    [
      { number: 15, body: OVERPRINT },
      { number: 9, body: streamBody(PATTERN, `/GS gs ${RED} /E Do`) },
      { number: 30, body: image },
    ],
  );

/** The steps that a third page of `sameImagePdf` adds to the plan scan. */
const furtherImageSteps = (image: string): number => planSteps(sameImagePdf(image, 3)) - planSteps(sameImagePdf(image, 2));

/** A colorant name of 120 bytes. */
const LONG_COLORANT = 'Spot'.repeat(30);
/** An axial shading in `space` with a one-component function. */
const axialIn = (space: string): string => `<</ShadingType 2/ColorSpace${space}/Coords[0 0 10 0]/Function<</FunctionType 2/Domain[0 1]/C0[0]/C1[1]/N 1>>>>`;

/** `pages` pages with resource dictionaries of their own that name shading 30, whose object is `shading`, as E, and paint pattern 9, which has no Resources, selects the overprint state GS, paints red and paints E. */
const sameShadingPdf = (shading: string, pages: number) => (): LoadedDocument =>
  pdf(
    Array.from({ length: pages }, () => ({
      page: `/Resources<</Pattern<</P 9 0 R>>/ExtGState<</GS 15 0 R>>/Shading<</E 30 0 R>>>>`,
      content: '/Pattern cs /P scn 0 0 10 10 re f',
    })),
    [
      { number: 15, body: OVERPRINT },
      { number: 9, body: streamBody(PATTERN, `/GS gs ${RED} /E sh`) },
      { number: 30, body: shading },
    ],
  );

/** The steps that a third page of `sameShadingPdf` adds to the plan scan. */
const furtherShadingSteps = (shading: string): number => planSteps(sameShadingPdf(shading, 3)) - planSteps(sameShadingPdf(shading, 2));

/** The steps the plan scan of a document from `build` charges. */
const planSteps = (build: () => LoadedDocument): number => {
  const budget = carrierScanBudget(Number.MAX_SAFE_INTEGER);
  scanPaint(build(), PASS, budget);
  return budget.used;
};

/** Two pages with resource dictionaries of their own that paint pattern 9, which has no Resources, selects the overprint state GS and paints red; each page's GS holds, under a key conversion does not read, `value` with string 50, whose object holds `length` bytes, also named `50 0 R`. */
const stringStatePdf = (values: readonly [string, string], length: number) => (): LoadedDocument =>
  pdf(
    values.map(value => ({
      page: `/Resources<</Pattern<</P 9 0 R>>/ExtGState<</GS <</Type/ExtGState/OP true/op true/OPM 1/X ${value}>>>>>>`,
      content: '/Pattern cs /P scn 0 0 10 10 re f',
    })),
    [
      { number: 9, body: streamBody(PATTERN, `/GS gs ${RED}`) },
      { number: 50, body: `(${'s'.repeat(length)})` },
    ],
  );

/** `references` references to string 50 in an array. */
const stringReferences = (references: number): string => `[${Array.from({ length: references }, () => '50 0 R').join(' ')}]`;

/** The steps the plan scan of a document from `build` charges, and the characters of the texts that `Array.prototype.join` builds meanwhile. */
const planWork = (build: () => LoadedDocument) => {
  const document = build();
  const budget = carrierScanBudget(Number.MAX_SAFE_INTEGER);
  const joins = vi.spyOn(Array.prototype, 'join');
  try {
    scanPaint(document, PASS, budget);
    return { steps: budget.used, built: joins.mock.results.reduce((sum, result) => sum + (result.type === 'return' ? result.value.length : 0), 0) };
  } finally {
    joins.mockRestore();
  }
};

/** What `references` references to an indirect string of `length` bytes on each page cost the plan scan. */
const stringWork = (references: number, length: number) => planWork(stringStatePdf([stringReferences(references), stringReferences(references)], length));

/** The steps that ten more pages inheriting the dictionary of `inheritedStatePdf` with `items` values add. */
const furtherPagesSteps = (items: number): number => planSteps(inheritedStatePdf(20, items)) - planSteps(inheritedStatePdf(10, items));

// Each page holds its own objects, so the two graphics states are equal only by content; the values are walked without the call stack, and each value held, here an array item or the reference an object names, costs a step the first time it is walked.
const DEEP_VALUES = [
  { nesting: 'direct nesting 250 arrays deep', value: (): string => nested(250, '0'), objects: [], steps: 250 },
  {
    nesting: 'a chain of 300 references',
    value: (page: number): string => `${String(1000 * (page + 1))} 0 R`,
    objects: [...chain(1000, 300, 1), ...chain(2000, 300, 1)],
    steps: 300,
  },
  {
    nesting: 'a chain of 20 references each 250 arrays deep',
    value: (page: number): string => `${String(1000 * (page + 1))} 0 R`,
    objects: [...chain(1000, 20, 250), ...chain(2000, 20, 250)],
    steps: 20 * 250,
  },
];

describe('values that content without Resources of its own looks up in resource dictionaries of their own', () => {
  it.each(DEEP_VALUES)('writes one set of Resources for a pattern on pages whose graphics states are equal values holding $nesting', ({ value, objects }) => {
    const document = deepStatePdf(value, objects)();
    convertToCmyk(document, FULL);
    // The written Resources are a copy of the first page's, whose graphics state names the first page's objects.
    expect([objectText(document, 9), at(document, 9, ['Resources', 'ExtGState', 'GS'])]).toStrictEqual([
      '/GS gs 0 0.9477 0.96311 0.00032 k /PWOPM0 gs\n0 0 1 1 re f\n/PWOPM1 gs',
      at(document, 20, ['Resources', 'ExtGState', 'GS']),
    ]);
  });

  it.each(DEEP_VALUES)('charges walking $nesting once for each page, at the limit and one step past it', ({ value, objects, steps }) => {
    const deep = deepStatePdf(value, objects);
    const used = planSteps(deep);
    expect(used - planSteps(deepStatePdf(() => '0', objects))).toBe(2 * steps);
    expect(() => scanPaint(deep(), PASS, carrierScanBudget(used))).not.toThrow();
    expect(() => scanPaint(deep(), PASS, carrierScanBudget(used - 1))).toThrow(ResourceLimitError);
    expect(() => scanPaint(deep(), PASS, carrierScanBudget(used - 1))).toThrow(expect.objectContaining({ reason: 'max-carrier-scan-steps' }));
  });

  it('converts a pattern on pages whose graphics states hold a chain of 20 references each 250 arrays deep under a key conversion does not read', () => {
    const document = widthStatePdf('100 0 R')();
    convertToCmyk(document, FULL);
    expect(objectText(document, 9)).toBe('/GS gs 0 0.9477 0.96311 0.00032 k 0 0 1 1 re f');
  });

  // Resolving an Indexed space costs a step for it, one for its base and one for each byte of its lookup, and a DeviceGray space one step.
  it('charges resolving the colour space of an image that a further page names again in its own resources one step for each space it holds and each byte of its lookup', () => {
    expect(furtherImageSteps(INDEXED_IMAGE) - furtherImageSteps(grayPixel(1))).toBe(INDEXED_LOOKUP.length / 2 + 1);
  });

  // Resolving a Separation space costs a step for it, one for each byte of its colorant name and one for its alternate space, and a DeviceGray space one step.
  it('charges resolving the colour space of a shading that a further page names again in its own resources one step for each space it holds and each byte of its colorant names', () => {
    expect(
      furtherShadingSteps(axialIn(`[/Separation/${LONG_COLORANT}/DeviceRGB<</FunctionType 2/Domain[0 1]/C0[1 1 1]/C1[1 0 0]/N 1>>]`)) -
        furtherShadingSteps(axialIn('/DeviceGray')),
    ).toBe(LONG_COLORANT.length + 1);
  });

  // ISO 32000-1:2008, 7.7.3.4: a page without Resources inherits them from the page tree, so the pages hold one dictionary however many name it.
  it('charges each further page that inherits one direct resource dictionary the same steps however many values its graphics state holds', () => {
    expect(furtherPagesSteps(2000)).toBe(furtherPagesSteps(4000));
  });

  // String 50 is one indirect object, so its bytes cost steps when it is first walked and every further reference to it a step, and the texts compared hold a token of the same size for it however long it is.
  it('charges and builds for references to one indirect string the steps and text of each reference and, once, of each byte of the string', () => {
    const lengthCost = (references: number) => {
      const [short, long] = [stringWork(references, 100), stringWork(references, 1000)];
      return { steps: long.steps - short.steps, built: long.built - short.built };
    };
    expect([stringWork(20, 100).steps - stringWork(10, 100).steps, stringWork(20, 1000).steps - stringWork(10, 1000).steps]).toStrictEqual([20, 20]);
    expect(lengthCost(40)).toStrictEqual(lengthCost(10));
    expect(lengthCost(10).steps).toBe(900);
  });

  // ISO 32000-1:2008, 7.3.10: a string held directly and the same string in an object of its own are equal values, and different strings are not.
  it('writes one set of Resources for a pattern on pages whose graphics states hold one string directly and in an object of its own, and refuses one whose strings differ', () => {
    const document = stringStatePdf([`(${'s'.repeat(100)})`, '50 0 R'], 100)();
    convertToCmyk(document, FULL);
    expect([objectText(document, 9), at(document, 9, ['Resources', 'ExtGState', 'GS'])]).toStrictEqual([
      '/GS gs 0 0.9477 0.96311 0.00032 k /PWOPM0 gs\n0 0 1 1 re f\n/PWOPM1 gs',
      at(document, 20, ['Resources', 'ExtGState', 'GS']),
    ]);
    const run = attempt(stringStatePdf([`(${'t'.repeat(100)})`, '50 0 R'], 100));
    expect(run.convert).toThrow(expect.objectContaining(SHARED));
    expect(run.unchanged()).toBe(true);
  });

  // The pattern paints no form and its conversion adds nothing to Resources, so whether the two pages hold equal values decides nothing.
  it('charges nothing for the values of a pattern on pages with resource dictionaries of their own when its conversion adds no resources and it paints no form', () => {
    expect(planSteps(widthStatePdf('100 0 R'))).toBe(planSteps(widthStatePdf('0')));
  });

  it('converts an appearance without Resources that annotations on two pages show in a CalRGB space holding a chain of 12 references each 250 arrays deep', () => {
    const document = pdf(
      [0, 1].map(() => ({
        page: '/Resources<</ColorSpace<</CS1 [/CalRGB<</WhitePoint[0.9505 1 1.089]/X 100 0 R>>]>>>>/Annots[50 0 R]',
        content: '0 0 1 1 re f',
      })),
      [
        { number: 50, body: '<</Type/Annot/Subtype/Square/Rect[0 0 10 10]/AP<</N 51 0 R>>>>' },
        { number: 51, body: streamBody(FORM, '/CS1 cs 1 0 0 sc 0 0 1 1 re f') },
        ...chain(100, 12, 250),
      ],
    );
    convertToCmyk(document, FULL);
    expect(objectText(document, 51)).toBe('/DeviceCMYK cs 0 1 0.20635 0 sc 0 0 1 1 re f');
  });

  // ISO 32000-1:2008, 7.3.7: a dictionary is an associative table, so the order its entries are written in means nothing.
  it('writes one set of Resources for an appearance without Resources on pages whose equal graphics states list their entries in different orders', () => {
    const document = pdf(
      ['<</Type/ExtGState/OP true/op true/OPM 1>>', '<</OPM 1/op true/OP true/Type/ExtGState>>'].map(state => ({
        page: `/Resources<</ExtGState<</GS ${state}>>>>/Annots[50 0 R]`,
        content: '0 0 1 1 re f',
      })),
      [
        { number: 50, body: '<</Type/Annot/Subtype/Square/Rect[0 0 10 10]/AP<</N 51 0 R>>>>' },
        { number: 51, body: streamBody(FORM, `/GS gs ${RED}`) },
      ],
    );
    convertToCmyk(document, FULL);
    expect([objectText(document, 51), resolvedValue(document, at(document, 51, ['Resources', 'ExtGState', 'GS']))]).toStrictEqual([
      '/GS gs 0 0.9477 0.96311 0.00032 k /PWOPM0 gs\n0 0 1 1 re f\n/PWOPM1 gs',
      resolvedValue(document, at(document, 20, ['Resources', 'ExtGState', 'GS'])),
    ]);
  });
});

const pixelIn = (space: string): string => `BI /W 1 /H 1 /BPC 8 /CS ${space} ID abc EI`;

describe('the limit on repeated work of the carrier scan', () => {
  // ISO 32000-1:2008, 8.9.7: an inline image can name a colour space of the resources, whose size tells where its data ends.
  it('charges reaching a form again for each space its inline images name, and reading it again where one has another size', () => {
    const used = (spaces: ReadonlyArray<string>, second = '/DeviceGray'): number => {
      const resources = (space: string): string => `/Resources<</XObject<</Fm 5 0 R>>/ColorSpace<<${spaces.map(name => `${name} ${space}`).join('')}>>>>`;
      const content = spaces.length === 0 ? `${pixelIn('/G')} ${pixelIn('/G')}` : spaces.map(name => pixelIn(name)).join(' ');
      const pages = ['/DeviceGray', second].map(space => ({ page: resources(space), content: '/Fm Do' }));
      return scanPaint(pdf(pages, [{ number: 5, body: streamBody(FORM, content) }]), PASS).budget.used;
    };
    // The second page reaches the form again, one step and one for each of its three reads, the free names of images and overprint states and DefaultRGB, whose values cost one more each in its own resources.
    const again = 1 + 3 + 3;
    // Each space is asked for its size, read and resolved. A space of another size ends the search for a reading at the first, and the form is read again rather than reached: its encoded and decoded length, and five values resolved.
    const { length } = `${pixelIn('/Y')} ${pixelIn('/Z')}`;
    expect([used([]), used(['/Y', '/Z']), used(['/Y', '/Z'], '/DeviceRGB')]).toStrictEqual([again, again + 2 * 3, 1 + 2 * length + 5]);
  });

  it('limits repeated carrier work by maxCarrierScanSteps rather than by maxDecodedBytes, which limits each decoded stream', () => {
    const padding = ' '.repeat(1000);
    // The repeated work of these pages takes more steps than the decoded length of any of their streams.
    const steps = 6299;
    expect(() => convertForms(hexCopiesPdf(COPY_PAGES, { maxDecodedBytes: steps - 1 }, padding), PASS)).not.toThrow();
    expect(() => convertForms(hexCopiesPdf(COPY_PAGES, {}, padding), { ...PASS, maxCarrierScanSteps: steps - 1 })).toThrow(ResourceLimitError);
    expect(() => convertForms(hexCopiesPdf(COPY_PAGES, {}, padding), { ...PASS, maxCarrierScanSteps: steps - 1 })).toThrow(
      expect.objectContaining({ reason: 'max-carrier-scan-steps' }),
    );
  });

  it.each([-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])(
    'refuses %d as maxCarrierScanSteps before it reads the profiles or the document, whether or not any work repeats',
    maxCarrierScanSteps => {
      const document = pdf([{ content: RED }], []);
      const before = objectText(document, 21);
      const budget = createBudget([document]);
      budget.run(() => {
        expect(() => convertToCmyk(document, { ...FULL, maxCarrierScanSteps })).toThrow(InvalidArgumentError);
        // A profile that cannot be parsed is refused with another class, once something reads it.
        expect(() => convertToCmyk(document, { ...FULL, sourceRgbProfile: new Uint8Array(), maxCarrierScanSteps })).toThrow(InvalidArgumentError);
      });
      expect(budget.processedBytes.spent).toBe(0);
      expect(objectText(document, 21)).toBe(before);
    },
  );

  it('allows 16,777,216 steps when maxCarrierScanSteps is absent', () => {
    expect(scanPaint(pdf([{ content: '' }], []), PASS).budget.limit).toBe(16_777_216);
  });

  it('draws the form plan and the scan for shading intents from one limit', () => {
    // The form plan reads the form again for two further intents, which costs about four times its length, and so does the scan for shading intents, which reads it as the form pass wrote it; a limit of five lengths takes either scan alone but not both.
    const length = BUDGET_FORM.length;
    expect(convertForms(sharedBudgetPdf(), { ...PASS, maxCarrierScanSteps: 5 * length })).toStrictEqual({ forms: 1, clones: 0 });
    expect(convertShadings(sharedBudgetPdf(), { ...PASS, maxCarrierScanSteps: 5 * length }).shadings).toBe(0);
    expect(() => convertToCmyk(sharedBudgetPdf(), { ...FULL, maxCarrierScanSteps: 5 * length })).toThrow(ResourceLimitError);
    expect(() => convertToCmyk(sharedBudgetPdf(), { ...FULL, maxCarrierScanSteps: 5 * length })).toThrow(
      expect.objectContaining({ reason: 'max-carrier-scan-steps' }),
    );
    expect(convertToCmyk(sharedBudgetPdf(), { ...FULL, maxCarrierScanSteps: 7 * length }).forms.forms).toBe(1);
  });

  // ISO 32000-1:2008, 8.6.6.3: "The colour table data shall be m × (hival + 1) bytes long", so bytes past it do not change a conversion, and a second interpretation would cost more than this limit.
  it('converts a form without Resources once for pages whose Indexed lookups differ only past the colour table, and again for lookups that differ in it', () => {
    const limit = INDEXED_FORM.length + 10;
    expect(convertForms(indexedPagesPdf('ff0000aaaa', 'ff0000bbbb'), { ...PASS, maxCarrierScanSteps: limit })).toStrictEqual({ forms: 1, clones: 0 });
    expect(() => convertForms(indexedPagesPdf('ff0000aaaa', '00ff00aaaa'), { ...PASS, maxCarrierScanSteps: limit })).toThrow(ResourceLimitError);
    expect(() => convertForms(indexedPagesPdf('ff0000aaaa', '00ff00aaaa'), { ...PASS, maxCarrierScanSteps: limit })).toThrow(
      expect.objectContaining({ reason: 'max-carrier-scan-steps' }),
    );
  });

  it('charges each page after the first a form without Resources whose colour space it defines differently its reads and its encoded and decoded length', () => {
    // Reaching the form again costs one step and its two reads, CS1 and the first free overprint state names, resolving each in the page's resources costs one step, as CS1 is a CalRGB space, and its unfiltered content is its encoded and decoded length.
    const runs = limitRuns(() => formPagesPdf(index => String(1 + index / 10)), (PAGES - 1) * (1 + 2 + (1 + 1) + 2 * PADDED_FORM.length));
    expect(runs.atLimit).not.toThrow();
    expect(runs.pastLimit).toThrow(ResourceLimitError);
    expect(runs.pastLimit).toThrow(expect.objectContaining({ reason: 'max-carrier-scan-steps' }));
  });

  it('converts a form without Resources that pages with equal colour spaces in resource dictionaries of their own paint within one interpretation', () => {
    expect(
      convertForms(
        // A second interpretation would cost more than this limit, which leaves room for the converted form.
        formPagesPdf(() => '1.8'),
        { ...PASS, maxCarrierScanSteps: 2 * PADDED_FORM.length + 1 },
      ),
    ).toStrictEqual({ forms: 1, clones: 0 });
  });

  it.each([
    { encoding: 'ASCIIHex digits', spacing: '' },
    { encoding: 'ASCIIHex digits with a space after each', spacing: ' ' },
  ])('charges each further start state of a form encoded as $encoding its reads and its encoded and decoded length', ({ spacing }) => {
    // Each further state costs reaching the form again, one step and the one read of the free overprint state names, and a decode of the form.
    const runs = limitRuns(() => hexFormPdf(spacing), (STATES - 1) * (1 + 1 + hexEncoded(spacing).length + HEX_DECODED.length));
    expect(runs.atLimit).not.toThrow();
    expect(runs.pastLimit).toThrow(ResourceLimitError);
    expect(runs.pastLimit).toThrow(expect.objectContaining({ reason: 'max-carrier-scan-steps' }));
  });

  it('charges each further start state of a form the decoded samples of the inline images it converts again', () => {
    // Each further state costs reaching the form again, one step and its three reads (DefaultRGB, the free inline image names and the free overprint state names), a decode of the unfiltered form, its length twice, and decoding the image again, three bytes for each pixel.
    const runs = limitRuns(imageFormPdf, (STATES - 1) * (1 + 3 + 2 * IMAGE_FORM.length + 3 * IMAGE_SIDE * IMAGE_SIDE));
    expect(runs.atLimit).not.toThrow();
    expect(runs.pastLimit).toThrow(ResourceLimitError);
    expect(runs.pastLimit).toThrow(expect.objectContaining({ reason: 'max-carrier-scan-steps' }));
  });

  it('charges each further start state of a form the samples of the inline JPEG it transcodes again', () => {
    // Each further state costs reaching the form again, one step and its three reads (DefaultRGB, the free inline image names and the free overprint state names), a decode of the unfiltered form, its length twice, and decoding the JPEG again, three bytes for each of its 8 by 8 pixels.
    const limit = (STATES - 1) * (1 + 3 + 2 * JPEG_FORM.length + 3 * 8 * 8);
    expect(transcode(limit)).not.toThrow();
    expect(transcode(limit - 1)).toThrow(ResourceLimitError);
    expect(transcode(limit - 1)).toThrow(expect.objectContaining({ reason: 'max-carrier-scan-steps' }));
  });

  it('charges each copy after the first of a filtered form without Resources the content it converts and writes, which it decodes once for every copy', () => {
    // The first page resolves the free overprint state names again in form 8's resources (one step), reaches form 8 again under its second intent (one step and its two reads, DefaultRGB and the free overprint state names) and converts it again (its unfiltered length twice).
    // Each page after the first reaches form 9 again (one step and its two reads, GS and the free overprint state names), resolves both in its own resources (one step each), resolves its Do again (one step and the name G), reaches form 8 again from it and from the page (one step and its two reads each time) and looks up again the objects that form 9's two names, GS and G, name; each copy of form 9 after the first costs the content it converts and writes, which names form 8's copy by a generated name.
    // Comparing what GS names walks each page's state once: a step for each of its two entries and each byte of its keys and of the name ExtGState; comparing what G names walks form 8 once.
    const padding = ' '.repeat(1000);
    const decoded = `/GS gs /G Do${padding}`.length;
    const written = `/GS gs /PWFORM0 Do${padding}`.length;
    const walk = 2 + 'TypeLW'.length + 'ExtGState'.length;
    const limit =
      1 +
      3 +
      2 * RED.length +
      COPY_PAGES * walk +
      formWalk(['Type', 'Subtype', 'BBox', 'Resources', 'Length']) +
      (COPY_PAGES - 1) * (3 + 2 + 2 + 3 + 3 + 2 + decoded + written);
    const runs = limitRuns(() => hexCopiesPdf(COPY_PAGES, {}, padding), limit);
    expect(runs.atLimit).not.toThrow();
    expect(runs.pastLimit).toThrow(ResourceLimitError);
    expect(runs.pastLimit).toThrow(expect.objectContaining({ reason: 'max-carrier-scan-steps' }));
  });

  it('charges each page after the first the text operators of a form whose glyphs take the page resources one step and the length of the font name each', () => {
    // The first page reaches the glyph again from each text operator after the first; each page after the first reaches the form again (one step and its one read), visits each text operator again (one step and the font name it looks up), and reaches the glyph again from each.
    const runs = limitRuns(revisitPdf, REVISIT_USES - 1 + (REVISIT_PAGES - 1) * (1 + 1 + REVISIT_USES * (1 + LONG_FONT.length) + REVISIT_USES));
    expect(runs.atLimit).not.toThrow();
    expect(runs.pastLimit).toThrow(ResourceLimitError);
    expect(runs.pastLimit).toThrow(expect.objectContaining({ reason: 'max-carrier-scan-steps' }));
  });

  it('charges each page after the first the sites of a carrier with Resources of its own whose text shows a font without Resources', () => {
    // The form's glyph resolves in each page's resources, so each page after the first costs reaching the form again with its one read, its one text site with the one-byte name of the font it looks up, and reaching the glyph again.
    const runs = limitRuns(carrierPagesPdf, (CARRIER_PAGES - 1) * (1 + 1 + (1 + 1) + 1));
    expect(runs.atLimit).not.toThrow();
    expect(runs.pastLimit).toThrow(ResourceLimitError);
    expect(runs.pastLimit).toThrow(expect.objectContaining({ reason: 'max-carrier-scan-steps' }));
  });

  it('charges resolving a colour space that pages share again in each further page’s resources one step for each space it holds and each byte of its colorant names', () => {
    // Each page after the first reaches the form again (one step and its two reads) and resolves the values of both reads in its own resources: CS1, a Separation space and its DeviceRGB alternate with a colorant name of COLORANT bytes, and the free overprint state names, one step.
    const runs = limitRuns(spotPagesPdf, (SPOT_PAGES - 1) * (1 + 2 + (1 + COLORANT + 1) + 1));
    expect(runs.atLimit).not.toThrow();
    expect(runs.pastLimit).toThrow(ResourceLimitError);
    expect(runs.pastLimit).toThrow(expect.objectContaining({ reason: 'max-carrier-scan-steps' }));
  });

  it('charges a second walk of a Differences array that two fonts share one step for each of its items and each byte of its names', () => {
    const runs = limitRuns(sharedDifferencesPdf, 1 + SHARED_NAMES.length + SHARED_NAMES.reduce((bytes, name) => bytes + name.length, 0));
    expect(runs.atLimit).not.toThrow();
    expect(runs.pastLimit).toThrow(ResourceLimitError);
    expect(runs.pastLimit).toThrow(expect.objectContaining({ reason: 'max-carrier-scan-steps' }));
  });

  it('charges keying every reach again when copying one form without Resources makes the form that paints it take copies too', () => {
    // The second page reaches each form again (one step and one name for form 8, one step and three names for form 7), resolves the three distinct names they read, the free overprint state names, GS1 and DefaultRGB, in its own resources (one step each) and resolves form 8's Do again (one step and the name Fm2); form 7 takes a copy for each page because it adds overprint states and the pages name different objects as GS1, so form 8 does too, which a further pass over the six reaches finds; looking up again the objects each form names costs form 7 its two names, GS1 and DefaultRGB, and form 8 its one name, as form 7 looks its names up in the page's resources whatever Resources form 8 is given; each second copy costs the content it converts and writes, which for form 8 names form 7's copy by a generated name, as form 8 looks Fm2 up in the page's resources.
    // Comparing what GS1 names walks each page's state once, and comparing what Fm2 names walks form 7 once.
    const written = '/GS1 gs 0 0 0 1 k /PWOPM0 gs\n0 0 1 1 re f\n/PWOPM1 gs';
    const runs = limitRuns(
      cascadePdf,
      1 +
        1 +
        (1 + 3) +
        1 +
        3 +
        3 +
        6 +
        2 +
        1 +
        CASCADE_OUTER.length +
        '/PWFORM0 Do'.length +
        CASCADE_INNER.length +
        written.length +
        2 * OVERPRINT_WALK +
        formWalk(['Type', 'Subtype', 'BBox', 'Length']),
    );
    expect(runs.atLimit).not.toThrow();
    expect(runs.pastLimit).toThrow(ResourceLimitError);
    expect(runs.pastLimit).toThrow(expect.objectContaining({ reason: 'max-carrier-scan-steps' }));
  });

  it('charges the copy that renames a form without Resources again the samples of the inline image it converts again', () => {
    // The second page reaches form 8 again (one step and its three reads, the free overprint state and image names and DefaultRGB) and form 7 (one step and its three reads), resolves the four distinct names in its own resources (one step each, and one for each of the two entries of its XObject category for the image names) and resolves form 8's Do again (one step and the name Fm2); both forms take a copy for each page in the first pass, as the pages name different objects as GS1, and looking up again the objects each names costs form 7 its two names, GS1 and DefaultRGB, and form 8 its two names, Fm2 and DefaultRGB, as form 7 looks its names up in the page's resources whatever Resources form 8 is given; form 8's second copy names form 7's copy by a generated name, so it is converted again, which costs its content, the 40 by 40 RGB samples of its image and what it writes.
    const written = '/GS1 gs 0 0 0 1 k /PWOPM0 gs\n0 0 1 1 re f\n/PWOPM1 gs';
    const runs = limitRuns(
      cascadeImagePdf,
      1 +
        3 +
        (1 + 3) +
        (3 + 2) +
        (1 + 3) +
        2 +
        2 +
        CASCADE_IMAGE.length +
        3 * 40 * 40 +
        '/PWFORM0 Do q /PWIM0 Do Q'.length +
        CASCADE_INNER.length +
        written.length +
        // Comparing what GS1 names walks each page's state once, and comparing what Fm2 names walks form 7 once.
        2 * OVERPRINT_WALK +
        formWalk(['Type', 'Subtype', 'BBox', 'Length']),
    );
    expect(runs.atLimit).not.toThrow();
    expect(runs.pastLimit).toThrow(ResourceLimitError);
    expect(runs.pastLimit).toThrow(expect.objectContaining({ reason: 'max-carrier-scan-steps' }));
  });

  it('charges every copy of a form without Resources after the first that one interpretation writes its decoded and written length', () => {
    // Each page after the first costs reaching the form again, one step and its three reads (GS1, DefaultRGB and the free overprint state names), resolving each of the three in its own resources, one step each, and looking up again the objects its two names, GS1 and DefaultRGB, name, which differ for GS1; each copy after the first costs the content it converts and the content it writes, which brackets the fill with the two generated states.
    // Comparing what GS1 names walks each page's state once.
    const written = `/GS1 gs 0 0 0 1 k /PWOPM0 gs\n0 0 1 1 re f\n/PWOPM1 gs %${'x'.repeat(2000)}`.length;
    const runs = limitRuns(overprintPagesPdf, OVERPRINT_PAGES * OVERPRINT_WALK + (OVERPRINT_PAGES - 1) * (1 + 3 + 3 + 2 + OVERPRINT_FORM.length + written));
    expect(runs.atLimit).not.toThrow();
    expect(runs.pastLimit).toThrow(ResourceLimitError);
    expect(runs.pastLimit).toThrow(expect.objectContaining({ reason: 'max-carrier-scan-steps' }));
  });
});

const refusals = [
  {
    refusal: 'an appearance without Resources that pages with different resources share and that needs a copy of a form a glyph keeps',
    expected: SHARED,
    message: SHARED_MESSAGE,
    build: (): LoadedDocument =>
      pdf(
        [
          { page: '/Resources<</XObject<</Fm 8 0 R/Im 30 0 R>>/Font<</F 5 0 R>>>>/Annots[13 0 R]', content: '/Perceptual ri BT /F 12 Tf (A) Tj ET' },
          { page: '/Resources<</XObject<</Fm 8 0 R/Im 31 0 R>>>>/Annots[13 0 R]', content: '0 0 1 1 re f' },
        ],
        [
          { number: 5, body: type3('/A 6 0 R') },
          { number: 6, body: streamBody('', '1000 0 d0 /Fm Do') },
          { number: 8, body: streamBody(`${FORM}/Resources<<>>`, RED) },
          { number: 13, body: '<</Type/Annot/Subtype/Square/Rect[0 0 10 10]/AP<</N 14 0 R>>>>' },
          { number: 14, body: streamBody(FORM, '/Fm Do /Im Do') },
          ...[30, 31].map(number => ({ number, body: grayPixel(number) })),
        ],
      ),
  },
  {
    refusal: 'an appearance without Resources whose conversion adds overprint states on pages that name different images',
    expected: SHARED,
    message: SHARED_MESSAGE,
    build: (): LoadedDocument => imageAppearancePdf([30, 31]),
  },
  {
    refusal: 'a glyph that needs overprint states',
    expected: { constructor: ValidationError, reason: 'overprint-mode-change' },
    message: /overprint states/u,
    build: (): LoadedDocument =>
      pdf(
        [{ page: '/Resources<</Font<</F 5 0 R>>>>', content: 'BT /F 12 Tf (A) Tj ET' }],
        [
          { number: 5, body: type3('/A 6 0 R', '/Resources<</ExtGState<</GS1 9 0 R>>>>') },
          { number: 6, body: streamBody('', '1000 0 d0 /GS1 gs 0 0 0 rg 0 0 1 1 re f') },
          { number: 9, body: OVERPRINT },
        ],
      ),
  },
  {
    refusal: 'a glyph that needs an image XObject',
    expected: { constructor: ValidationError, reason: 'color-operator' },
    message: /image XObject/u,
    build: (): LoadedDocument =>
      pdf(
        [{ page: '/Resources<</Font<</F 5 0 R>>>>', content: 'BT /F 12 Tf (A) Tj ET' }],
        [
          { number: 5, body: type3('/A 6 0 R', '/Resources<<>>') },
          { number: 6, body: streamBody('', `1000 0 d0 BI /W 40 /H 40 /BPC 8 /CS /RGB ID ${'A'.repeat(4800)} EI`) },
        ],
      ),
  },
  {
    refusal: 'unreadable content of a painted form',
    expected: { constructor: ValidationError, reason: 'color-operator' },
    message: /cannot be (?:read|converted)/u,
    build: (): LoadedDocument =>
      pdf(
        [{ page: '/Resources<</XObject<</Fm 8 0 R>>>>', content: '/Fm Do' }],
        [{ number: 8, body: streamBody(`${FORM}/Resources<<>>/Filter/FlateDecode`, 'not deflate data') }],
      ),
  },
  {
    refusal: 'a form that paints itself',
    expected: { constructor: ResourceLimitError, reason: 'recursive-form' },
    build: (): LoadedDocument =>
      pdf(
        [{ page: '/Resources<</XObject<</Fm 8 0 R>>>>', content: '/Fm Do' }],
        [{ number: 8, body: streamBody(`${FORM}/Resources<</XObject<</Fm 8 0 R>>>>`, '/Fm Do') }],
      ),
  },
  {
    // Form 8 paints form 9, which paints with pattern 11, which paints form 10, which paints form 8 again; form 8 then paints form 10 directly, so 8 and 10 paint each other through Do operators alone.
    refusal: 'a form that paints itself through a form that a pattern reached first',
    expected: { constructor: ResourceLimitError, reason: 'recursive-form' },
    build: (): LoadedDocument =>
      pdf(
        [{ page: '/Resources<</XObject<</A 8 0 R>>>>', content: '/A Do' }],
        [
          { number: 8, body: streamBody(`${FORM}/Resources<</XObject<</Y 9 0 R/B 10 0 R>>>>`, '/Y Do /B Do') },
          { number: 9, body: streamBody(`${FORM}/Resources<</Pattern<</P 11 0 R>>>>`, '/Pattern cs /P scn 0 0 1 1 re f') },
          { number: 10, body: streamBody(`${FORM}/Resources<</XObject<</A 8 0 R>>>>`, '/A Do') },
          { number: 11, body: streamBody(`${PATTERN}/Resources<</XObject<</B 10 0 R>>>>`, '/B Do') },
        ],
      ),
  },
  {
    refusal: 'forms nested deeper than maxNesting',
    expected: { constructor: ResourceLimitError, reason: 'max-nesting' },
    build: (): LoadedDocument =>
      pdf(
        [{ page: '/Resources<</XObject<</N 200 0 R>>>>', content: '/N Do' }],
        Array.from({ length: 6 }, (_, index) => ({
          number: 200 + index,
          body: streamBody(`${FORM}/Resources<</XObject<</N ${String(201 + index)} 0 R>>>>`, index === 5 ? '' : '/N Do'),
        })),
        { maxNesting: 4 },
      ),
  },
];

/** A page that paints a chain of `count` forms, each with Resources of its own that name the next, either from the outermost form or from each form in turn from the innermost outwards, with `maxNesting` 4. */
const nestingOrderPdf = (count: number, order: 'outermost first' | 'innermost first'): LoadedDocument => {
  const names = Array.from({ length: count }, (_, index) => `/F${String(index)} ${String(200 + index)} 0 R`).join('');
  const paints = Array.from({ length: count }, (_, index) => `/F${String(index)} Do`);
  return pdf(
    [{ page: `/Resources<</XObject<<${names}>>>>`, content: order === 'outermost first' ? '/F0 Do' : paints.toReversed().join(' ') }],
    Array.from({ length: count }, (_, index) => ({
      number: 200 + index,
      body: streamBody(`${FORM}/Resources<</XObject<</N ${String(201 + index)} 0 R>>>>`, index === count - 1 ? RED : '/N Do'),
    })),
    { maxNesting: 4 },
  );
};

describe('the nesting limit of the carrier scan', () => {
  it.each(['outermost first', 'innermost first'] as const)('converts forms nested as deep as maxNesting and refuses one more, painted %s', order => {
    expect(() => convertForms(nestingOrderPdf(4, order), PASS)).not.toThrow();
    expect(() => convertForms(nestingOrderPdf(5, order), PASS)).toThrow(ResourceLimitError);
    expect(() => convertForms(nestingOrderPdf(5, order), PASS)).toThrow(expect.objectContaining({ reason: 'max-nesting' }));
  });
});

describe('refusals of the carrier scan', () => {
  it.each(refusals)('refuses $refusal and leaves the document unchanged', ({ build, expected, ...refusal }) => {
    const run = attempt(build);
    expect(run.convert).toThrow(expected.constructor);
    const message: unknown = expect.stringMatching(refusal.message ?? /^/u);
    expect(run.convert).toThrow(expect.objectContaining(refusal.message === undefined ? expected : { ...expected, message }));
    expect(run.unchanged()).toBe(true);
  });

  it.each(refusals)('refuses $refusal before the form pass writes anything', ({ build, expected, ...refusal }) => {
    const document = build();
    const set = vi.spyOn(document, 'set');
    const object = vi.spyOn(document, 'object');
    const convert = (): ReturnType<typeof convertForms> => convertForms(document, PASS);
    expect(convert).toThrow(expected.constructor);
    const message: unknown = expect.stringMatching(refusal.message ?? /^/u);
    expect(convert).toThrow(expect.objectContaining(refusal.message === undefined ? expected : { ...expected, message }));
    expect([set.mock.calls.length, object.mock.calls.length]).toStrictEqual([0, 0]);
  });
});

// Recorded from the conversion before the carrier scan existed, for content that starts in the default graphics state.
const keptPdf = (): LoadedDocument =>
  pdf(
    [
      {
        page: '/Resources<</Font<</F 5 0 R>>/Pattern<</P 9 0 R/Q 10 0 R>>/XObject<</Fm 11 0 R>>>>/Annots[13 0 R]',
        content: 'BT /F 12 Tf (A) Tj ET /Pattern cs /P scn 0 0 5 5 re f /Fm Do /Perceptual ri /Fm Do',
      },
      { page: '/Resources<</XObject<</Fm 11 0 R>>>>', content: '/Fm Do' },
    ],
    [
      { number: 5, body: type3('/A 6 0 R/B 7 0 R', '/Resources<<>>') },
      { number: 6, body: streamBody('', `1000 0 d0 ${RED}`) },
      { number: 7, body: streamBody('', '1000 0 d0 0 1 0 rg 0 0 1 1 re f') },
      { number: 9, body: streamBody(`${PATTERN}/Resources<<>>`, '0 0 1 rg 0 0 1 1 re f') },
      { number: 10, body: streamBody(`${PATTERN}/Resources<<>>`, '1 1 0 rg 0 0 1 1 re f') },
      { number: 11, body: streamBody(`${FORM}/Resources<<>>`, '0.5 0.25 0 rg 0 0 1 1 re f') },
      { number: 13, body: '<</Type/Annot/Subtype/Square/Rect[0 0 10 10]/C[1 0 0]/IC[0 1 0]/AP<</N 14 0 R>>>>' },
      { number: 14, body: streamBody(`${FORM}/Resources<<>>`, '0 1 1 rg 0 0 1 1 re f') },
    ],
  );

const UNSHOWN_NEEDS = [
  { needs: 'overprint states', resources: '/ExtGState<</GS1 9 0 R>>', paint: `/GS1 gs ${RED}` },
  { needs: 'an image XObject', resources: '', paint: `BI /W 40 /H 40 /BPC 8 /CS /RGB ID ${'A'.repeat(4800)} EI` },
];

/** A page that shows glyph B of font 5 while glyph A, whose content is `paint`, is never shown. */
const unshownNeedsPdf = (resources: string, paint: string) => (): LoadedDocument =>
  pdf(
    [{ page: '/Resources<</Font<</F 5 0 R>>>>', content: 'BT /F 12 Tf (B) Tj ET' }],
    [
      { number: 5, body: type3('/A 6 0 R/B 7 0 R', `/Resources<<${resources}>>`) },
      glyph(6, paint),
      glyph(7, '0 0 1 rg 0 0 1 1 re f'),
      { number: 9, body: OVERPRINT },
    ],
  );

const INDEXED_SPOT_FONT = type3(
  '/A 6 0 R',
  '/Resources<</ColorSpace<</CS1[/Indexed/DeviceRGB 3 <ff0000 00ff00 0000ff ffffff>]/CS2[/Separation/Spot/DeviceRGB<</FunctionType 2/Domain[0 1]/C0[1 1 1]/C1[1 0 0]/N 1>>]>>>>',
);

describe('conversions the carrier scan keeps', () => {
  it('converts shown and unshown glyphs, painted and unpainted patterns, forms and appearances as before', () => {
    const document = keptPdf();
    const report = convertToCmyk(document, FULL);
    expect({
      glyphs: [glyph6(document), objectText(document, 7)],
      patterns: [objectText(document, 9), objectText(document, 10)],
      forms: [
        objectText(document, 11),
        streamText(document, at(document, 20, ['Resources', 'XObject', 'PWFORM0'])),
        streamText(document, at(document, 22, ['Resources', 'XObject', 'Fm'])),
      ],
      appearance: objectText(document, 14),
      page: pageText(document, 0),
      clones: report.forms.clones,
    }).toStrictEqual({
      glyphs: ['1000 0 d0 0 0.9477 0.96311 0.00032 k 0 0 1 1 re f', '1000 0 d0 0.58079 0 0.81619 0 k 0 0 1 1 re f'],
      patterns: ['0.98006 0.75029 0 0 k 0 0 1 1 re f', '0.03884 0.00025 0.91771 0 k 0 0 1 1 re f'],
      forms: ['0 0.60609 0.99529 0.54418 k 0 0 1 1 re f', '0 0.56299 0.96874 0.56254 k 0 0 1 1 re f', '0 0.60609 0.99529 0.54418 k 0 0 1 1 re f'],
      appearance: '0.37927 0 0.14149 0 k 0 0 1 1 re f',
      page: 'BT /F 12 Tf (A) Tj ET /Pattern cs /P scn 0 0 5 5 re f /Fm Do /Perceptual ri /PWFORM0 Do',
      clones: 1,
    });
  });

  it.each(UNSHOWN_NEEDS)(
    'leaves a glyph that nothing shows as it is when converting it would need $needs, and converts the glyph the page shows',
    ({ resources, paint }) => {
      const build = unshownNeedsPdf(resources, paint);
      const document = build();
      convertToCmyk(document, FULL);
      expect([glyph6(document), afterMark(objectText(document, 7))]).toStrictEqual([glyph6(build()), onPage('', '', '0 0 1 rg 0 0 1 1 re f')]);
    },
  );

  it('converts the patterns and glyphs that nothing paints in the resources of a soft-mask group and of an appearance stream in the default state', () => {
    const document = pdf(
      [{ page: '/Resources<</ExtGState<</GS1<</SMask<</S/Luminosity/G 30 0 R>>>>>>>>/Annots[13 0 R]', content: '0 0 1 1 re f' }],
      [
        { number: 5, body: type3('/A 6 0 R', '/Resources<<>>') },
        glyph(6, RED),
        { number: 9, body: streamBody(`${PATTERN}/Resources<<>>`, `%mark\n${RED}`) },
        { number: 10, body: streamBody(`${PATTERN}/Resources<<>>`, '%mark\n0 0 1 rg 0 0 1 1 re f') },
        { number: 13, body: '<</Type/Annot/Subtype/Square/Rect[0 0 10 10]/AP<</N 14 0 R>>>>' },
        { number: 14, body: streamBody(`${FORM}/Resources<</Pattern<</Q 10 0 R>>/Font<</F 5 0 R>>>>`, '0 0 1 1 re f') },
        { number: 30, body: streamBody(`${FORM}/Group<</S/Transparency/CS/DeviceGray>>/Resources<</Pattern<</P 9 0 R>>>>`, '0 0 1 1 re f') },
      ],
    );
    convertOtherCarriers(document, PASS);
    expect([afterMark(objectText(document, 9)), afterMark(objectText(document, 10)), afterMark(glyph6(document))]).toStrictEqual([
      onPage('', '', RED),
      onPage('', '', '0 0 1 rg 0 0 1 1 re f'),
      onPage('', '', RED),
    ]);
  });

  it('converts the colour arrays of an annotation as before', () => {
    const document = keptPdf();
    convertToCmyk(document, FULL);
    const entries = entriesOf(document.get(pdfReference(13, 0)));
    expect([entries?.get(pdfName('C').bytes), entries?.get(pdfName('IC').bytes)]).toStrictEqual([
      { kind: 'array', items: [0, 0.9476984346143653, 0.9631118007678336, 0.00031513380487255065].map(value => ({ kind: 'real', value })) },
      { kind: 'array', items: [0.5807938092647638, 0, 0.8161854107757001, 0].map(value => ({ kind: 'real', value })) },
    ]);
  });

  it('converts the RGB colours of a shown glyph and leaves its Indexed and Separation operands to the spaces converted in its font Resources', () => {
    const document = pdf(
      [{ page: '/Resources<</Font<</F 5 0 R>>>>', content: 'BT /F 12 Tf (A) Tj ET' }],
      [{ number: 5, body: INDEXED_SPOT_FONT }, glyph(6, `/CS1 cs 3 sc 0 0 1 1 re f /CS2 cs 0.5 sc 0 0 1 1 re f ${RED}`)],
    );
    convertToCmyk(document, FULL);
    const spaces = ['Resources', 'ColorSpace'];
    const indexed = at(document, 5, [...spaces, 'CS1']);
    const separation = at(document, 5, [...spaces, 'CS2']);
    expect([
      afterMark(glyph6(document)),
      indexed?.kind === 'array' ? indexed.items[1] : undefined,
      separation?.kind === 'array' ? separation.items[2] : undefined,
    ]).toStrictEqual([`/CS1 cs 3 sc 0 0 1 1 re f /CS2 cs 0.5 sc 0 0 1 1 re f ${onPage('', '', RED)}`, pdfName('DeviceCMYK'), pdfName('DeviceCMYK')]);
  });
});

it.each([8, 257])('uses the document nesting limit of %i when discovering inline images on a page', maxNesting => {
  const scan = (depth: number) =>
    scanPaint(pdf([{ content: `q BI /W 1 /H 1 /BPC 8 /CS /G /Private ${'['.repeat(depth)}0${']'.repeat(depth)} ID x EI Q` }], [], { maxNesting }), PASS);
  const { pages, forms, carriers } = scan(maxNesting);
  expect({ pages: pages.map(page => ({ index: page.index, dos: page.dos })), forms: [...forms], carriers }).toStrictEqual({
    pages: [{ index: 0, dos: [] }],
    forms: [],
    carriers: [],
  });
  const read = () => scan(maxNesting + 1);
  expect(read).toThrow(ResourceLimitError);
  expect(read).toThrow(expect.objectContaining({ reason: 'max-nesting' }));
});
