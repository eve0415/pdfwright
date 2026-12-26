import type { ClipGroup, PathGeometry } from '../model/illustratorDocument.ts';
import type { PageItems, PagePlacement } from './convertPageToItems.ts';
import type { LoadedDocument } from '@pdfwright/core';
import type { ConvertToCmykOptions } from '@pdfwright/core/print';
import type { TestObject } from '@pdfwright/core/testing';

import { ValidationError, loadDocument, parseIccProfile, pdfDate, pdfName, srgbProfileBytes } from '@pdfwright/core';
import { deflateZlib } from '@pdfwright/core/codec';
import { convertToCmyk } from '@pdfwright/core/print';
import { buildPdf, latin1Text, streamBody } from '@pdfwright/core/testing';
import { describe, expect, it } from 'vitest';

import fograBytes from '../../../../tests/fixtures/icc/fogra28l.icc?icc-bytes';
import srgbBytes from '../../../../tests/fixtures/icc/sRGB2014.icc?icc-bytes';
import syntheticCmykBytes from '../../../../tests/fixtures/icc/synthetic-cmyk.icc?icc-bytes';
import { dcJpeg } from '../../../core/src/testing/jpegFixture.ts';
import { writeIllustratorPdf } from '../writeIllustratorPdf.ts';

import { convertPageToItems } from './convertPageToItems.ts';

// The three helpers below are the package README's example of the RGB route, line for line.

const sameBytes = (a: Uint8Array, b: Uint8Array): boolean => a.length === b.length && a.every((byte, index) => byte === b[index]);

// The CMYK output profile every output intent of the source embeds, with the same bytes, or undefined (ISO 32000-1:2008, 14.11.5).
const sourceCmykProfile = (document: LoadedDocument): Uint8Array | undefined => {
  const listed = document.catalog().get(pdfName('OutputIntents').bytes);
  const intents = listed?.kind === 'reference' ? document.read(listed) : listed;
  if (intents?.kind !== 'array' || intents.items.length === 0) {
    return undefined;
  }
  let profile: Uint8Array | undefined;
  // Each profile is decoded once, however many intents repeat its reference.
  const checked = new Set<number>();
  for (const item of intents.items) {
    const intent = item.kind === 'reference' ? document.read(item) : item;
    const embedded = intent.kind === 'dictionary' ? intent.entries.get(pdfName('DestOutputProfile').bytes) : undefined;
    if (embedded?.kind !== 'reference') {
      return undefined;
    }
    if (checked.has(embedded.objectNumber)) {
      continue;
    }
    checked.add(embedded.objectNumber);
    const { data } = document.decodeStream(embedded);
    const { header } = parseIccProfile(data);
    if (header.profileClass !== 'output' || header.colorSpace !== 'CMYK' || (profile !== undefined && !sameBytes(profile, data))) {
      return undefined;
    }
    profile = data;
  }
  return profile;
};

// The source's own CMYK profile where every output intent embeds it, so that converted RGB agrees with the CMYK beside it; otherwise the press profile, replacing the source's intents.
const cmykRoute = (document: LoadedDocument, pressProfile: Uint8Array): ConvertToCmykOptions => {
  const own = sourceCmykProfile(document);
  const common = { sourceRgbProfile: srgbProfileBytes(), compressedRgbImages: 'transcode' } as const;
  return own === undefined
    ? { ...common, outputProfile: pressProfile, outputIntent: { outputConditionIdentifier: 'Press', info: 'Coated sheet press', existing: 'replace' } }
    : { ...common, outputProfile: own, outputIntent: { outputConditionIdentifier: 'Source', info: 'Printing condition of the source' } };
};

// The page's items, converted again after convertToCmyk only when some placement refuses a colour space, so that a source whose placements refuse none skips the pass, which refuses PieceInfo.
const convertPage = (document: LoadedDocument, page: number, placements: ReadonlyArray<PagePlacement>, pressProfile: Uint8Array): PageItems => {
  const direct = convertPageToItems(document, page, { placements });
  if (!direct.placements.some(({ refused }) => refused.some(({ construct }) => construct === 'colour-space'))) {
    return direct;
  }
  convertToCmyk(document, cmykRoute(document, pressProfile));
  return convertPageToItems(document, page, { placements });
};

// The press condition without the policy for existing intents.
const PRESS_CONDITION = { outputConditionIdentifier: 'Press', info: 'Coated sheet press' };

const rectangle = (left: number, bottom: number, right: number, top: number): PathGeometry => ({
  subpaths: [
    {
      start: [left, bottom],
      segments: [
        { kind: 'line', to: [right, bottom] },
        { kind: 'line', to: [right, top] },
        { kind: 'line', to: [left, top] },
      ],
    },
  ],
});

const AT_ORIGIN: PagePlacement = { matrix: [1, 0, 0, 1, 0, 0], clip: rectangle(0, 0, 200, 100) };

// Two pixels of DeviceRGB samples that differ in every component.
const FLATE_SAMPLES = Uint8Array.of(255, 0, 0, 0, 128, 255);
// An 8 by 8 baseline JPEG of three components, each a uniform value of its own, which the reader takes as YCbCr.
const JPEG = dcJpeg({ width: 8, height: 8, sampling: [0x11, 0x11, 0x11], differences: [4, -3, 2] });
const CMYK_FILL = [0.1, 0.2, 0.3, 0.4] as const;

// A 200 by 100 page that fills a square in DeviceRGB and one in DeviceCMYK and draws a Flate RGB image and a DCT RGB image, with the catalog entries and objects of its output intents, numbered from 7.
const rgbPage = (intents: string, objects: ReadonlyArray<TestObject>): Uint8Array =>
  buildPdf([
    {
      xref: 'classic',
      trailer: '/Root 1 0 R',
      objects: [
        { number: 1, body: `<</Type/Catalog/Pages 2 0 R${intents}>>` },
        { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
        { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 100]/Contents 4 0 R/Resources<</XObject<</F 5 0 R/J 6 0 R>>>>>>' },
        {
          number: 4,
          body: streamBody(
            '',
            `0.2 0.4 0.6 rg 0 0 10 10 re f ${CMYK_FILL.join(' ')} k 150 0 10 10 re f q 20 0 0 10 20 0 cm /F Do Q q 20 0 0 20 50 0 cm /J Do Q`,
          ),
        },
        {
          number: 5,
          body: streamBody(
            '/Type/XObject/Subtype/Image/Width 2/Height 1/ColorSpace/DeviceRGB/BitsPerComponent 8/Filter/FlateDecode',
            latin1Text(deflateZlib(FLATE_SAMPLES)),
          ),
        },
        {
          number: 6,
          body: streamBody('/Type/XObject/Subtype/Image/Width 8/Height 8/ColorSpace/DeviceRGB/BitsPerComponent 8/Filter/DCTDecode', latin1Text(JPEG)),
        },
        ...objects,
      ],
    },
  ]).bytes;

// A 200 by 100 page of the content and resources given, with the page entries given, and further objects numbered from 5.
const page = (content: string, resources: string, entries: string, objects: ReadonlyArray<TestObject>): Uint8Array =>
  buildPdf([
    {
      xref: 'classic',
      trailer: '/Root 1 0 R',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
        { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
        { number: 3, body: `<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 100]/Contents 4 0 R/Resources<<${resources}>>${entries}>>` },
        { number: 4, body: streamBody('', content) },
        ...objects,
      ],
    },
  ]).bytes;

// Private application data on the page, as Illustrator and writeIllustratorPdf save it (ISO 32000-1:2008, 14.5).
const PIECE_INFO = '/PieceInfo<</Illustrator<</LastModified(D:20261220120000Z)/Private<</AIMetaData 5 0 R>>>>>>';
const PRIVATE_DATA: TestObject = { number: 5, body: streamBody('', '%!PS-Adobe-3.0') };

const intent = (number: number, subtype: string, profile: number | undefined): TestObject => ({
  number,
  body: `<</Type/OutputIntent/S/${subtype}/OutputConditionIdentifier(Custom)/Info(Custom)${profile === undefined ? '' : `/DestOutputProfile ${String(profile)} 0 R`}>>`,
});
const profileStream = (number: number, bytes: Uint8Array, components: number): TestObject => ({
  number,
  body: streamBody(`/N ${String(components)}`, latin1Text(bytes)),
});

const date = pdfDate({ year: 2026, month: 12, day: 20, hour: 12, minute: 0, second: 0, offset: 'Z' });

// Converts the page at the origin and writes the placement through the public writer, so that the test fails where the write throws.
const converted = (document: LoadedDocument): PageItems => {
  const result = convertPageToItems(document, 0, { placements: [AT_ORIGIN] });
  for (const { item } of result.placements) {
    writeIllustratorPdf({ artboards: [{ width: 600, height: 800 }], layers: [{ name: 'Art', items: item === undefined ? [] : [item] }], lastModified: date });
  }
  return result;
};

interface Converted {
  /** The CMYK of the DeviceRGB fill. */
  readonly fill: readonly [number, number, number, number];
  /** The CMYK samples of the Flate image's two pixels. */
  readonly flate: ReadonlyArray<number>;
  /** The CMYK of each pixel of the DCT image. */
  readonly jpeg: ReadonlyArray<number>;
}

// The placement of the page once its RGB is converted: the fills and the two images as rasters, the DeviceCMYK fill as it was.
const placed = ({ fill, flate, jpeg }: Converted): ClipGroup => ({
  kind: 'clipGroup',
  clip: AT_ORIGIN.clip,
  items: [
    { kind: 'path', geometry: rectangle(0, 0, 10, 10), fill: { paint: { kind: 'process', cmyk: fill } } },
    { kind: 'path', geometry: rectangle(150, 0, 160, 10), fill: { paint: { kind: 'process', cmyk: CMYK_FILL } } },
    {
      kind: 'raster',
      width: 2,
      height: 1,
      bounds: { x: 20, y: 0, width: 20, height: 10 },
      color: { space: 'cmyk', samples: Uint8Array.from(flate) },
      alpha: Uint8Array.of(255, 255),
    },
    {
      kind: 'raster',
      width: 8,
      height: 8,
      bounds: { x: 50, y: 0, width: 20, height: 20 },
      color: { space: 'cmyk', samples: Uint8Array.from(Array.from({ length: 64 }, () => jpeg).flat()) },
      alpha: new Uint8Array(64).fill(255),
    },
  ],
});

// The RGB converted into the press profile, and into the source's own.
const INTO_PRESS: Converted = { fill: [0.76374, 0.40916, 0.00062, 0.26349], flate: [0, 242, 246, 0, 200, 109, 0, 0], jpeg: [30, 31, 47, 128] };
const INTO_SOURCE: Converted = { fill: [0.84697, 0.41496, 0, 0.07889], flate: [0, 247, 250, 0, 193, 81, 0, 0], jpeg: [4, 5, 10, 120] };

describe('the RGB route of convertPageToItems', () => {
  it('refuses a DeviceRGB fill, a Flate RGB image and a DCT RGB image, and converts all three after convertToCmyk into the press profile', () => {
    const document = loadDocument(rgbPage('', []));
    expect(converted(document).placements).toStrictEqual([
      {
        item: { kind: 'clipGroup', clip: AT_ORIGIN.clip, items: [placed(INTO_PRESS).items[1]] },
        refused: [{ construct: 'colour-space', count: 3 }],
        approximated: [],
      },
    ]);
    expect(convertToCmyk(document, cmykRoute(document, fograBytes)).outputIntent.action).toBe('added');
    expect(converted(document).placements).toStrictEqual([{ item: placed(INTO_PRESS), refused: [], approximated: [] }]);
  });

  it.each([
    ['one output intent that embeds', '/OutputIntents[7 0 R]', [intent(7, 'GTS_PDFX', 8), profileStream(8, syntheticCmykBytes, 4)]],
    [
      'two output intents that embed',
      '/OutputIntents[7 0 R 9 0 R]',
      [intent(7, 'GTS_PDFX', 8), profileStream(8, syntheticCmykBytes, 4), intent(9, 'GTS_PDFA1', 8)],
    ],
  ] as const)('converts into the profile of a source with %s one CMYK profile, which another profile conflicts with', (_, intents, objects) => {
    const source = rgbPage(intents, objects);
    const document = loadDocument(source);
    const options = cmykRoute(document, fograBytes);
    expect(() => convertToCmyk(loadDocument(source), { ...options, outputProfile: fograBytes })).toThrow(ValidationError);
    expect(() => convertToCmyk(loadDocument(source), { ...options, outputProfile: fograBytes })).toThrow(
      expect.objectContaining({ reason: 'output-intent-conflict' }),
    );
    expect(convertToCmyk(document, options).outputIntent.action).toBe('updated');
    expect(converted(document).placements).toStrictEqual([{ item: placed(INTO_SOURCE), refused: [], approximated: [] }]);
  });

  it.each([
    [
      'two output intents of different profiles',
      '/OutputIntents[7 0 R 9 0 R]',
      [intent(7, 'GTS_PDFX', 8), profileStream(8, syntheticCmykBytes, 4), intent(9, 'GTS_PDFA1', 10), profileStream(10, fograBytes, 4)],
    ],
    [
      'the same two in the other order',
      '/OutputIntents[9 0 R 7 0 R]',
      [intent(7, 'GTS_PDFX', 8), profileStream(8, syntheticCmykBytes, 4), intent(9, 'GTS_PDFA1', 10), profileStream(10, fograBytes, 4)],
    ],
    ['an output intent that embeds no profile', '/OutputIntents[7 0 R]', [intent(7, 'GTS_PDFX', undefined)]],
    ['an output intent that embeds an RGB profile only', '/OutputIntents[7 0 R]', [intent(7, 'GTS_PDFA1', 8), profileStream(8, srgbBytes, 3)]],
  ] as const)('converts a source with %s into the press profile, replacing its intents, which conflict without it', (_, intents, objects) => {
    const source = rgbPage(intents, objects);
    const document = loadDocument(source);
    const options = cmykRoute(document, fograBytes);
    expect(() => convertToCmyk(loadDocument(source), { ...options, outputIntent: PRESS_CONDITION })).toThrow(ValidationError);
    expect(() => convertToCmyk(loadDocument(source), { ...options, outputIntent: PRESS_CONDITION })).toThrow(
      expect.objectContaining({ reason: 'output-intent-conflict' }),
    );
    expect(convertToCmyk(document, options).outputIntent.action).toBe('replaced');
    expect(converted(document).placements).toStrictEqual([{ item: placed(INTO_PRESS), refused: [], approximated: [] }]);
  });

  it('converts a source whose placements refuse no colour space without the pass, which refuses its PieceInfo', () => {
    const source = page(`${CMYK_FILL.join(' ')} k 150 0 10 10 re f`, '', PIECE_INFO, [PRIVATE_DATA]);
    expect(() => convertToCmyk(loadDocument(source), cmykRoute(loadDocument(source), fograBytes))).toThrow(ValidationError);
    expect(() => convertToCmyk(loadDocument(source), cmykRoute(loadDocument(source), fograBytes))).toThrow(
      expect.objectContaining({ reason: 'application-data' }),
    );
    expect(convertPage(loadDocument(source), 0, [AT_ORIGIN], fograBytes).placements).toStrictEqual([
      { item: { kind: 'clipGroup', clip: AT_ORIGIN.clip, items: [placed(INTO_PRESS).items[1]] }, refused: [], approximated: [] },
    ]);
  });

  it('refuses the pass for a source with RGB and PieceInfo', () => {
    const source = page('0.2 0.4 0.6 rg 0 0 10 10 re f', '', PIECE_INFO, [PRIVATE_DATA]);
    expect(() => convertPage(loadDocument(source), 0, [AT_ORIGIN], fograBytes)).toThrow(ValidationError);
    expect(() => convertPage(loadDocument(source), 0, [AT_ORIGIN], fograBytes)).toThrow(expect.objectContaining({ reason: 'application-data' }));
  });

  it('refuses the pass that a Lab colour starts on a source with PieceInfo and no RGB', () => {
    const source = page(
      `${CMYK_FILL.join(' ')} k 150 0 10 10 re f /L cs 50 20 -10 sc 40 0 10 10 re f`,
      '/ColorSpace<</L[/Lab<</WhitePoint[0.9505 1 1.089]/Range[-100 100 -100 100]>>]>>',
      PIECE_INFO,
      [PRIVATE_DATA],
    );
    expect(convertPageToItems(loadDocument(source), 0, { placements: [AT_ORIGIN] }).placements).toStrictEqual([
      {
        item: { kind: 'clipGroup', clip: AT_ORIGIN.clip, items: [placed(INTO_PRESS).items[1]] },
        refused: [{ construct: 'colour-space', count: 1 }],
        approximated: [],
      },
    ]);
    expect(() => convertPage(loadDocument(source), 0, [AT_ORIGIN], fograBytes)).toThrow(ValidationError);
    expect(() => convertPage(loadDocument(source), 0, [AT_ORIGIN], fograBytes)).toThrow(expect.objectContaining({ reason: 'application-data' }));
  });

  it('converts a Separation of an RGB alternate at full tint only, and keeps Lab and 16-bit RGB images refused, after the pass', () => {
    const source = page(
      '/S cs 1 sc 0 0 10 10 re f 0.5 sc 20 0 10 10 re f /L cs 50 20 -10 sc 40 0 10 10 re f q 20 0 0 10 60 0 cm /I Do Q',
      '/ColorSpace<</S[/Separation/Spot/DeviceRGB<</FunctionType 2/Domain[0 1]/C0[1 1 1]/C1[1 0 0.3]/N 1>>]/L[/Lab<</WhitePoint[0.9505 1 1.089]/Range[-100 100 -100 100]>>]>>/XObject<</I 5 0 R>>',
      '',
      [
        {
          number: 5,
          body: streamBody(
            '/Type/XObject/Subtype/Image/Width 2/Height 1/ColorSpace/DeviceRGB/BitsPerComponent 16/Filter/FlateDecode',
            latin1Text(deflateZlib(Uint8Array.of(255, 255, 0, 0, 0, 0, 0, 0, 128, 0, 255, 255))),
          ),
        },
      ],
    );
    const document = loadDocument(source);
    expect(converted(document).placements).toStrictEqual([{ item: undefined, refused: [{ construct: 'colour-space', count: 4 }], approximated: [] }]);
    expect(convertPage(document, 0, [AT_ORIGIN], fograBytes).placements).toStrictEqual([
      {
        item: {
          kind: 'clipGroup',
          clip: AT_ORIGIN.clip,
          items: [
            {
              kind: 'path',
              geometry: rectangle(0, 0, 10, 10),
              fill: {
                paint: {
                  kind: 'spot',
                  spot: { name: 'Spot', alternate: { space: 'cmyk', components: [0, 0.9888609140154117, 0.6053101396200503, 0.0001373311970702678] } },
                  tint: 1,
                },
              },
            },
          ],
        },
        refused: [
          { construct: 'colour-unresolved', count: 1 },
          { construct: 'colour-space', count: 1 },
          { construct: 'image-samples', count: 1 },
        ],
        approximated: [],
      },
    ]);
  });
});
