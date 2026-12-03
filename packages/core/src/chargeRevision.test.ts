import type { LoadedDocument } from '@pdfwright/core';
import type { TestObject } from '@pdfwright/core/testing';

import {
  CHARGE_REVISION,
  ResourceLimitError,
  convertToCmyk,
  createBudget,
  createDocument,
  deflateZlib,
  extractText,
  listColorants,
  listFonts,
  loadDocument,
  pdfReference,
  placePage,
  pt,
  rect,
  srgbProfileBytes,
  walkPaints,
} from '@pdfwright/core';
import { buildPdf, latin1Bytes, latin1Text, streamBody } from '@pdfwright/core/testing';
import { assert, expect, it } from 'vitest';

import outputProfileBytes from '../../../tests/fixtures/icc/synthetic-cmyk.icc?icc-bytes';

import expected from './chargeRevisionCharges.json';

const revisionMessage = 'Raise CHARGE_REVISION and record the new charges when a change to charges is intended.';
const expectedInputs = {
  paintsSource: '6c91e1623913408840822babfb384a5b84937a29a0af1006d5a7d68ddc37d8bd',
  textSource: 'e0f14616bf13cc67a923ada6e8193d79341b6af53f21c40b12d179583e70eeea',
  objectsSource: 'e05826ff53b352e2d6e708927aecb951407f58419712a409532ab4c8bfe511bc',
  filtersSource: 'f66274a1ecdf1f63c3e1b85cedf5522c113578d135cad859b07e75baac37375f',
  wrongLengthSource: '2df71fd1dfbecc6319bc429506ac5a81cbb527b44730b6b4c121326635dd00b3',
  sourceRgbProfile: '384b832de3412066743b52a75ee906b6fb9fb8d9e09e936fc2c43223815c6e0a',
  outputProfile: 'a54aeafff02b2673fecc2aa1d17e17f7dcd91fadf94b5be966a7b116da318f4d',
};

// A one-page PDF: catalog 1, page tree 2, page 3 with content stream 4, then `objects`.
const onePage = (
  resources: string,
  content: string,
  objects: ReadonlyArray<TestObject>,
  xref: 'classic' | 'stream' = 'classic',
  members: ReadonlyArray<TestObject> = [],
) =>
  buildPdf([
    {
      xref,
      trailer: '/Root 1 0 R',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
        { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
        { number: 3, body: `<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]/Resources<<${resources}>>/Contents 4 0 R>>` },
        { number: 4, body: streamBody('', content) },
        ...objects,
      ],
      objectStreams: members.length === 0 ? [] : [{ number: 90, members }],
    },
  ]).bytes;

const flate = (dictionary: string, data: Uint8Array): string => streamBody(`${dictionary}/Filter/FlateDecode`, latin1Text(deflateZlib(data)));

// A clip of four Bézier curves around the middle of the page, which flattening turns into more than 16 edges.
const CURVE_CLIP = '100 20 m 144 20 180 56 180 100 c 180 144 144 180 100 180 c 56 180 20 144 20 100 c 20 56 56 20 100 20 c h W n';
const FILL = '0 0 10 10 re f';

const paintsSource = (): Uint8Array<ArrayBuffer> => {
  const resources = [
    '/ColorSpace<</IX[/Indexed/DeviceRGB 2 10 0 R]/IC[/ICCBased 11 0 R]/S0[/Separation/Sampled/DeviceCMYK 12 0 R]',
    '/S2[/Separation/Exponential/DeviceCMYK<</FunctionType 2/Domain[0 1]/C0[0 0 0 0]/C1[0.2 0.9 0.1 0]/N 1>>]',
    '/S3[/Separation/Stitched/DeviceCMYK<</FunctionType 3/Domain[0 1]/Functions[<</FunctionType 2/Domain[0 1]/C0[0 0 0 0]/C1[1 0 0 0]/N 1>><</FunctionType 2/Domain[0 1]/C0[1 0 0 0]/C1[1 1 0 0]/N 2>>]/Bounds[0.4]/Encode[0 1 0 1]>>]',
    '/S4[/DeviceN[/Cyan/Varnish]/DeviceCMYK 13 0 R]>>',
    '/Shading<</Sh<</ShadingType 2/ColorSpace/DeviceRGB/Coords[0 0 50 30]/Function<</FunctionType 2/Domain[0 1]/C0[0.1 0.8 0.3]/C1[0.9 0.4 0.2]/N 1>>>>>>',
    '/XObject<</Fm 14 0 R/Im 15 0 R>>/Font<</T3 16 0 R>>',
  ].join('');
  const content = [
    `q 10 10 m 190 10 l 190 190 l 10 190 l h W n /IX cs 1 sc ${FILL} 2 sc ${FILL} 1 sc ${FILL} /IC cs 0.2 0.4 0.6 sc ${FILL}`,
    `/S0 cs 0.25 scn ${FILL} 0.75 scn ${FILL} 0.25 scn ${FILL} /S2 cs 0.3 scn ${FILL} 0.6 scn ${FILL}`,
    `/S3 cs 0.2 scn ${FILL} 0.7 scn ${FILL} /S4 cs 0.3 0.6 scn ${FILL} 0.9 0.1 scn ${FILL} /Sh sh Q`,
    `q ${CURVE_CLIP} /Fm Do /Fm Do 1 0 0 rg /Fm Do /Fm Do q 20 0 0 10 40 40 cm /Im Do Q`,
    'q 8 0 0 4 60 60 cm BI /W 2 /H 1 /CS /G /BPC 8 ID \u0010ð EI Q 0 0 1 rg BT /T3 12 Tf 30 120 Td (abba) Tj ET Q',
  ].join(' ');
  const glyphA = '1000 0 d0 0.2 0.5 0.1 rg 0 0 600 700 re f';
  const glyphB = '1000 0 0 0 800 700 d1 0 0 800 700 re f';
  return onePage(resources, content, [
    { number: 10, body: flate('', Uint8Array.of(255, 0, 0, 0, 128, 255, 20, 40, 60)) },
    { number: 11, body: flate('/N 3', srgbProfileBytes()) },
    {
      number: 12,
      body: streamBody(
        '/FunctionType 0/Domain[0 1]/Range[0 1 0 1 0 1 0 1]/Size[3]/BitsPerSample 8',
        latin1Text(Uint8Array.of(0, 0, 0, 0, 200, 40, 10, 0, 255, 120, 0, 30)),
      ),
    },
    { number: 13, body: streamBody('/FunctionType 4/Domain[0 1 0 1]/Range[0 1 0 1 0 1 0 1]', '{ 2 copy add 2 div exch 0.5 mul }') },
    {
      number: 14,
      body: flate('/Type/XObject/Subtype/Form/BBox[0 0 100 100]/Resources<<>>', latin1Bytes('0 0 30 30 re f 0.4 g 5 5 20 20 re f 2 w 10 10 m 40 40 l S')),
    },
    {
      number: 15,
      body: flate('/Type/XObject/Subtype/Image/Width 2/Height 1/ColorSpace/DeviceRGB/BitsPerComponent 8', Uint8Array.of(12, 83, 200, 90, 153, 66)),
    },
    {
      number: 16,
      body: '<</Type/Font/Subtype/Type3/FontBBox[0 0 1000 1000]/FontMatrix[0.001 0 0 0.001 0 0]/CharProcs<</a 17 0 R/b 18 0 R>>/Encoding<</Differences[97/a/b]>>/FirstChar 97/LastChar 98/Widths[1000 1000]/Resources<<>>>>',
    },
    { number: 17, body: streamBody('', glyphA) },
    { number: 18, body: streamBody('', glyphB) },
  ]);
};

const textSource = (): Uint8Array<ArrayBuffer> => {
  const resources =
    '/Font<</F1<</Type/Font/Subtype/Type1/BaseFont/Helvetica/Encoding<</BaseEncoding/WinAnsiEncoding/Differences[65/A/B/C 97/a/b]>>>>/T3 10 0 R>>';
  const content = [
    'q 30 30 140 140 re W n BT /F1 10 Tf 40 150 Td (ABC inside) Tj 0 -110 Td (and the corner) Tj ET Q',
    `q ${CURVE_CLIP} BT /F1 9 Tf 25 100 Td (left edge text) Tj 60 0 Td (middle) Tj 0 70 Td (top right corner) Tj ET`,
    '0.8 g 90 95 40 15 re f BT /T3 14 Tf 60 60 Td (ab) Tj ET Q',
  ].join(' ');
  return onePage(resources, content, [
    {
      number: 10,
      body: '<</Type/Font/Subtype/Type3/FontBBox[0 0 1000 1000]/FontMatrix[0.001 0 0 0.001 0 0]/CharProcs<</a 11 0 R/b 12 0 R>>/Encoding<</Differences[97/a/b]>>/FirstChar 97/LastChar 98/Widths[1000 1000]/Resources<<>>/ToUnicode 13 0 R>>',
    },
    { number: 11, body: streamBody('', '1000 0 0 0 800 700 d1 0 0 800 700 re f') },
    { number: 12, body: streamBody('', '1000 0 0 0 600 700 d1 0 0 m 600 0 l 300 700 l f') },
    {
      number: 13,
      body: streamBody(
        '',
        '/CIDInit /ProcSet findresource begin 12 dict begin begincmap /CMapName /T3 def 1 begincodespacerange <00> <FF> endcodespacerange 2 beginbfchar <61> <0078> <62> <0079> endbfchar endcmap CMapName currentdict /CMap defineresource pop end end',
      ),
    },
  ]);
};

// A file with a cross-reference stream whose object stream 90 holds objects 20 and 21, beside a stream object 22.
const objectsSource = (): Uint8Array<ArrayBuffer> =>
  onePage('', FILL, [{ number: 22, body: flate('/Kind/Data', latin1Bytes('stream data '.repeat(40))) }], 'stream', [
    { number: 20, body: `<</Kind/Member/Values[${Array.from({ length: 40 }, (_, index) => String(index * 3)).join(' ')}]/Name(member twenty)>>` },
    { number: 21, body: '<</Kind/Other/Next 20 0 R>>' },
  ]);

// ISO 32000-1:2008, 7.4.4: LZW codes of 9 bits, one literal per byte after a clear code, ended by EOD.
const lzwLiterals = (bytes: Uint8Array): Uint8Array => {
  const codes = [256, ...bytes, 257];
  const bits = codes.map(code => code.toString(2).padStart(9, '0')).join('');
  return Uint8Array.from({ length: Math.ceil(bits.length / 8) }, (_, index) => Number.parseInt(bits.slice(index * 8, index * 8 + 8).padEnd(8, '0'), 2));
};

// ISO 32000-1:2008, 7.4.3: each group of four bytes as five base-85 digits, `z` for four zeros, a partial last group, and the end marker.
const ascii85 = (bytes: Uint8Array): string => {
  let text = '';
  for (let offset = 0; offset < bytes.length; offset += 4) {
    const group = bytes.subarray(offset, offset + 4);
    const padded = [...group, 0, 0, 0].slice(0, 4);
    let value = padded.reduce((sum, byte) => sum * 256 + byte, 0);
    if (group.length === 4 && value === 0) {
      text += 'z';
      continue;
    }
    const digits = Array.from({ length: 5 }, () => {
      const digit = value % 85;
      value = Math.floor(value / 85);
      return String.fromCodePoint(digit + 33);
    }).toReversed();
    text += digits.slice(0, group.length + 1).join('');
  }
  return `${text}~>`;
};

// ISO 32000-1:2008, 7.4.5: a literal run of the first bytes, a repeat run, and EOD.
const runLength = (literal: Uint8Array, repeated: number, count: number): Uint8Array =>
  Uint8Array.of(literal.length - 1, ...literal, 257 - count, repeated, 128);

const PAYLOAD = latin1Bytes(Array.from({ length: 60 }, (_, index) => `line ${String(index)} of the payload; `).join(''));

// Rows of four bytes, each led by PNG filter type 2, Up (ISO 32000-1:2008, 7.4.4.4).
const upRows = Uint8Array.from({ length: 40 }, (_, index) => (index % 5 === 0 ? 2 : index % 7));

const FILTERS = {
  none: 10,
  flate: 11,
  flatePng: 12,
  lzw: 13,
  lzwTiff: 14,
  asciiHex: 15,
  ascii85: 16,
  runLength: 17,
  chain: 18,
  crypt: 19,
} as const satisfies Record<string, number>;

const filtersSource = (): Uint8Array<ArrayBuffer> =>
  onePage('', FILL, [
    { number: FILTERS.none, body: streamBody('', latin1Text(PAYLOAD)) },
    { number: FILTERS.flate, body: flate('', PAYLOAD) },
    { number: FILTERS.flatePng, body: flate('/DecodeParms<</Predictor 12/Columns 4>>', upRows) },
    { number: FILTERS.lzw, body: streamBody('/Filter/LZWDecode', latin1Text(lzwLiterals(PAYLOAD.subarray(0, 200)))) },
    { number: FILTERS.lzwTiff, body: streamBody('/Filter/LZWDecode/DecodeParms<</Predictor 2/Columns 4>>', latin1Text(lzwLiterals(PAYLOAD.subarray(0, 64)))) },
    { number: FILTERS.asciiHex, body: streamBody('/Filter/ASCIIHexDecode', `${PAYLOAD.toHex()}>`) },
    { number: FILTERS.ascii85, body: streamBody('/Filter/ASCII85Decode', ascii85(PAYLOAD)) },
    { number: FILTERS.runLength, body: streamBody('/Filter/RunLengthDecode', latin1Text(runLength(PAYLOAD.subarray(0, 100), 0x2a, 120))) },
    { number: FILTERS.chain, body: streamBody('/Filter[/ASCIIHexDecode/FlateDecode]', `${deflateZlib(PAYLOAD).toHex()}>`) },
    // ISO 32000-1:2008, 7.4.10: the Identity crypt filter passes the data through unchanged.
    { number: FILTERS.crypt, body: streamBody('/Filter[/Crypt/FlateDecode]/DecodeParms[<</Name/Identity>>null]', latin1Text(deflateZlib(PAYLOAD))) },
  ]);

// A page whose content stream says it is 5 bytes long, where its data runs past several blocks of 1,024 bytes to its endstream.
const wrongLengthSource = (): Uint8Array<ArrayBuffer> => {
  const content = `0 0 1 rg ${'0 0 1 1 re f\n'.repeat(300)}`;
  return onePage('', '', [{ number: 4, body: `<</Length 5>>\nstream\n${content}\nendstream` }]);
};

const sha256 = async (bytes: Uint8Array<ArrayBuffer>): Promise<string> => new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)).toHex();
const hashBytes = async (entries: Readonly<Record<string, Uint8Array<ArrayBuffer>>>) =>
  Object.fromEntries(await Promise.all(Object.entries(entries).map(async ([name, bytes]) => [name, await sha256(bytes)] as const)));

const refusedForBytes = (run: () => void): boolean => {
  try {
    run();
    return false;
  } catch (error: unknown) {
    if (error instanceof ResourceLimitError && error.reason === 'max-processed-bytes') {
      return true;
    }
    throw error;
  }
};

// The smallest maxProcessedBytes `bytes` loads under, by bisection; loading charges no budget.
const loadCharge = (bytes: Uint8Array): number => {
  let low = 0;
  let high = 1 << 24;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (refusedForBytes(() => loadDocument(bytes, { maxProcessedBytes: middle }))) {
      low = middle + 1;
    } else {
      high = middle;
    }
  }
  return low;
};

// The processed bytes `call` charges a budget on a freshly loaded document, after checking that a budget of exactly that many bytes lets it run and one byte fewer refuses it.
const charged = (bytes: Uint8Array, call: (document: LoadedDocument) => void): number => {
  const run = (maxProcessedBytes?: number) => {
    const document = loadDocument(bytes);
    const budget = createBudget([document], maxProcessedBytes === undefined ? {} : { maxProcessedBytes });
    budget.run(() => {
      call(document);
      return undefined;
    });
    return budget.processedBytes.spent;
  };
  const spent = run();
  expect(
    [refusedForBytes(() => run(spent)), refusedForBytes(() => run(spent - 1))],
    'A budget of the charge must run the call and one byte fewer refuse it.',
  ).toStrictEqual([false, true]);
  return spent;
};

// The document with its content stream replaced and its page given another MediaBox.
const edited = (document: LoadedDocument): LoadedDocument => {
  document.replaceStreamData(pdfReference(4, 0), latin1Bytes('0.5 g 0 0 20 20 re f'), { filter: 'FlateDecode' });
  document.page(0).setBox('MediaBox', rect(pt(0), pt(0), pt(210), pt(210)));
  return document;
};

const conversionOptions = {
  sourceRgbProfile: srgbProfileBytes(),
  outputProfile: outputProfileBytes,
  outputIntent: { outputConditionIdentifier: 'Proof press', info: 'Synthetic CMYK' },
};

it('pins the charge revision and the processed bytes of fixed inspections', async () => {
  expect(CHARGE_REVISION, 'Set expected.revision to CHARGE_REVISION and record the charges for it.').toBe(expected.revision);
  const inputs = {
    paintsSource: paintsSource(),
    textSource: textSource(),
    objectsSource: objectsSource(),
    filtersSource: filtersSource(),
    wrongLengthSource: wrongLengthSource(),
    sourceRgbProfile: Uint8Array.from(conversionOptions.sourceRgbProfile),
    outputProfile: Uint8Array.from(conversionOptions.outputProfile),
  };
  assert.deepEqual(
    await hashBytes(inputs),
    expectedInputs,
    'An input fixture changed. Record its new hash and any resulting charges at the same CHARGE_REVISION.',
  );
  const paints = inputs.paintsSource;
  const text = inputs.textSource;
  const placed = { structureBytes: 0 };
  const twoEntries = (() => {
    const document = loadDocument(paints);
    const budget = createBudget([document]);
    budget.run(() => walkPaints(document, 0, () => undefined));
    const first = budget.processedBytes.spent;
    budget.run(() => extractText(document, 0));
    return [first, budget.processedBytes.spent];
  })();
  const charges = {
    'loadDocument.paints': loadCharge(paints),
    'loadDocument.objectStreams': loadCharge(inputs.objectsSource),
    'loadDocument.wrongLength': loadCharge(inputs.wrongLengthSource),
    'get.stream': charged(inputs.objectsSource, document => document.get(pdfReference(22, 0))),
    'get.compressed': charged(inputs.objectsSource, document => document.get(pdfReference(20, 0))),
    'read.stream': charged(inputs.objectsSource, document => document.read(pdfReference(22, 0))),
    ...Object.fromEntries(
      Object.entries(FILTERS).map(([name, number]) => [
        `decodeStream.${name}`,
        charged(inputs.filtersSource, document => document.decodeStream(pdfReference(number, 0))),
      ]),
    ),
    'decodeStream.wrongLength': charged(inputs.wrongLengthSource, document => document.decodeStream(pdfReference(4, 0))),
    'walkPaints.everyDraw': charged(paints, document => walkPaints(document, 0, () => undefined)),
    'walkPaints.oncePerState': charged(paints, document => walkPaints(document, 0, () => undefined, { forms: 'once-per-state' })),
    'walkPaints.wrongLength': charged(inputs.wrongLengthSource, document => walkPaints(document, 0, () => undefined)),
    'extractText.clips': charged(text, document => extractText(document, 0)),
    'listColorants.paints': charged(paints, document => listColorants(document)),
    'listFonts.text': charged(text, document => listFonts(document)),
    'placePage.paints': charged(paints, document => {
      placed.structureBytes = placePage(createDocument(), document, 0).placement.structureBytes;
    }),
    'placePage.structureBytes': 0,
    'convertToCmyk.paints': charged(paints, document => convertToCmyk(document, conversionOptions)),
    'convertToCmyk.imageBytes': (() => {
      const document = loadDocument(paints);
      const budget = createBudget([document]);
      budget.run(() => convertToCmyk(document, conversionOptions));
      return budget.imageBytes.spent;
    })(),
    'save.full': charged(paints, document => edited(document).save({ mode: 'full' }).toBytes()),
    'save.fullPacked': charged(paints, document => edited(document).save({ mode: 'full', objectStreams: 'generate' }).toBytes()),
    'save.incremental': charged(paints, document => edited(document).save({ mode: 'incremental' }).toBytes()),
    'budget.firstEntry': twoEntries[0],
    'budget.bothEntries': twoEntries[1],
  };
  charges['placePage.structureBytes'] = placed.structureBytes;
  assert.deepStrictEqual(charges, expected.charges, revisionMessage);
});
