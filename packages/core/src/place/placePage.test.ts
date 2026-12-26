import type { LoadedDocument } from '../document/loadDocument.ts';
import type { BoxName } from '../document/loadedPage.ts';
import type { Length, LoadOptions, ObjectStreamMode, PdfForm, PlacePageOptions, SaveOptions } from '../index.ts';
import type { PdfDirectObject } from '../object/pdfObject.ts';
import type { PdfObject } from '../object/publicObject.ts';
import type { TestObject } from '../testing/pdfBuilder.ts';

import { describe, expect, it } from 'vitest';

import { inflateZlib } from '../codec.ts';
import { internalsOf, withDocumentOperation } from '../document/documentInternals.ts';
import {
  InvalidArgumentError,
  ParseError,
  PdfDictionaryEntries,
  ResourceLimitError,
  UnsupportedFeatureError,
  ValidationError,
  createDocument,
  loadDocument,
  pdfArray,
  pdfDictionary,
  pdfInteger,
  pdfName,
  pdfReference,
  placePage,
  pt,
  rect,
  rgb,
} from '../index.ts';
import { listFonts, walkPaints } from '../inspect.ts';
import { extractText } from '../inspect/text/extractText.ts';
import { dictionaryOf, nameOf } from '../object/objectValues.ts';
import { contiguousStreamBytes } from '../object/streamBytes.ts';
import { currentMeter, operationBudgets, withOperation, withScope } from '../operation/operation.ts';
import { renderPage } from '../render/renderPage.ts';
import { serializeObject } from '../serialize/serializeObject.ts';
import { buildPdf, latin1Bytes, latin1Text, streamBody } from '../testing/pdfBuilder.ts';

import { placementHostOf } from './placementHost.ts';

const makePdf = (page = '', objects: ReadonlyArray<TestObject> = [], catalog = '', tree = ''): Uint8Array =>
  buildPdf([
    {
      xref: 'classic',
      objects: [
        { number: 1, body: `<</Type/Catalog/Pages 2 0 R${catalog}>>` },
        { number: 2, body: `<</Type/Pages/Kids[3 0 R]/Count 1/MediaBox[0 0 140 100]${tree}>>` },
        { number: 3, body: `<</Type/Page/Parent 2 0 R${page}>>` },
        ...objects,
      ],
      trailer: '/Root 1 0 R',
    },
  ]).bytes;

const pageBox = rect(pt(0), pt(0), pt(140), pt(100));
const identity = [1, 0, 0, 1, 0, 0] as const;
const contents = '12 17 21 8 re f';
const source = (): LoadedDocument => loadDocument(makePdf('/Contents 4 0 R', [{ number: 4, body: streamBody('', contents) }]));
const sourceWithGraphicsState = (): LoadedDocument =>
  loadDocument(
    makePdf('/Contents 4 0 R/Resources<</ExtGState<</GS 5 0 R>>>>', [
      { number: 4, body: streamBody('', `/GS gs ${contents}`) },
      { number: 5, body: '<</Type/ExtGState>>' },
    ]),
  );
const key = (name: string): Uint8Array => pdfName(name).bytes;
const get = (document: LoadedDocument, object: PdfDirectObject | undefined): PdfObject | undefined =>
  object?.kind === 'reference' ? document.get(object) : object;

// A page whose resources hold names a caller cannot give: a resource name of 128 bytes, one with a null byte, and a colorant name of 140 bytes.
const LONG_KEY = 'K'.repeat(128);
const LONG_COLORANT = 'S'.repeat(140);
const sourceWithLongNames = (): LoadedDocument =>
  loadDocument(
    makePdf(`/Contents 4 0 R/Resources<</ExtGState<</${LONG_KEY} 5 0 R/a#00b 5 0 R>>/ColorSpace<</CS[/Separation/${LONG_COLORANT}/DeviceGray 6 0 R]>>>>`, [
      { number: 4, body: streamBody('', `/${LONG_KEY} gs /a#00b gs /CS cs 1 scn ${contents}`) },
      { number: 5, body: '<</Type/ExtGState>>' },
      { number: 6, body: '<</FunctionType 2/Domain[0 1]/C0[1]/C1[0]/N 1>>' },
    ]),
  );

const savedCreated = (objectStreams: ObjectStreamMode): Uint8Array => {
  const target = createDocument();
  const form = placePage(target, sourceWithLongNames(), 0);
  target.addPage({ mediaBox: pageBox }).draw(content => {
    content.form(form, [...identity]);
  });
  return target.save({ objectStreams }).toBytes();
};
const savedLoaded = (options: SaveOptions): Uint8Array => {
  const target = source();
  const form = placePage(target, sourceWithLongNames(), 0);
  target.page(0).appendContent(content => {
    content.form(form, [...identity]);
  });
  return target.save(options).toBytes();
};

const forms = (document: LoadedDocument): Array<PdfObject | undefined> =>
  [...(dictionaryOf(get(document, document.page(0).resources().get(key('XObject'))))?.entries() ?? [])].map(([, value]) => get(document, value));

const formEntry = (document: LoadedDocument, name: string): PdfDirectObject | undefined => dictionaryOf(forms(document)[0])?.get(key(name));
const drawn = (input: LoadedDocument, options?: PlacePageOptions): LoadedDocument => {
  const target = createDocument();
  const form = placePage(target, input, 0, options);
  target.addPage({ mediaBox: pageBox }).draw(content => {
    content.form(form, [...identity]);
  });
  return loadDocument(target.save().chunks);
};

const placeWith = (page: string, box: BoxName): PdfForm => placePage(createDocument(), loadDocument(makePdf(page)), 0, { box });

const nestedArray = (depth: number, leaf: number): PdfDirectObject => {
  let value: PdfDirectObject = pdfInteger(leaf);
  for (let level = 0; level < depth; level++) {
    value = pdfArray([value]);
  }
  return value;
};

const saveNestedResources = (depth: number, objectStreams: ObjectStreamMode) => {
  const propertyValue = nestedArray(depth, 7);
  const stateValue = nestedArray(depth, 9);
  const input = sourceWithGraphicsState();
  const property = input.page(0).addResource('Properties', pdfDictionary(new PdfDictionaryEntries([[key('DeepProperty'), propertyValue]])));
  input.set(
    pdfReference(5, 0),
    pdfDictionary(
      new PdfDictionaryEntries([
        [key('Type'), pdfName('ExtGState')],
        [key('DeepState'), stateValue],
      ]),
    ),
  );
  const target = createDocument();
  const form = placePage(target, input, 0);
  target.addPage({ mediaBox: pageBox }).draw(content => {
    content.form(form, [...identity]);
  });
  return { saved: target.save({ objectStreams }), property, propertyValue, stateValue };
};

const writtenArray = (file: string, name: string) => {
  const entry = `/${name}`;
  const start = file.indexOf(entry);
  if (start === -1) {
    throw new Error(`missing resource entry ${entry}`);
  }
  let cursor = start + entry.length;
  const arrayStart = cursor;
  while (file[cursor] === '[') {
    cursor++;
  }
  const opened = cursor - arrayStart;
  const leaf = file[cursor++];
  const endOfLeaf = cursor;
  while (file[cursor] === ']') {
    cursor++;
  }
  return [opened, leaf, cursor - endOfLeaf, file[cursor]];
};

const numbers = (value: PdfDirectObject | undefined): Array<number | Length | undefined> | undefined =>
  value?.kind === 'array' ? value.items.map(item => (item.kind === 'real' || item.kind === 'integer' ? item.value : undefined)) : undefined;
const formBody = (document: LoadedDocument): string | undefined => {
  const form = forms(document)[0];
  if (form?.kind !== 'stream') {
    return undefined;
  }
  return latin1Text(
    nameOf(form.dictionary.get(key('Filter'))) === 'FlateDecode' ? inflateZlib(contiguousStreamBytes(form.data)).data : contiguousStreamBytes(form.data),
  );
};

const meteredPlacement = (document: LoadedDocument): { body: string | undefined; charge: number } =>
  withDocumentOperation(document, () => ({ body: formBody(drawn(document)), charge: currentMeter().used }));

const chargeForPlacingPages = (count: number): number => {
  const kids = Array.from({ length: count }, (_, index) => pdfReference(100 + index, 0));
  const input = loadDocument(
    buildPdf([
      {
        xref: 'classic',
        objects: [
          { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
          {
            number: 2,
            body: `<</Type/Pages/Kids[${kids.map(kid => `${String(kid.objectNumber)} 0 R`).join(' ')}]/Count ${String(count)}/MediaBox[0 0 140 100]>>`,
          },
          ...kids.flatMap(({ objectNumber }, index) => [
            { number: objectNumber, body: `<</Type/Page/Parent 2 0 R/Resources ${String(300 + index)} 0 R>>` },
            { number: 300 + index, body: '<<>>' },
          ]),
        ],
        trailer: '/Root 1 0 R',
      },
    ]).bytes,
  );
  const target = createDocument();
  const charge = withDocumentOperation(input, () => {
    const reports = kids.map((_, index) => placePage(target, input, index).placement.resources);
    expect(reports).toStrictEqual(kids.map(() => 'own'));
    return currentMeter().used;
  });
  const second = input.page(1).reference;
  const entries = dictionaryOf(input.get(second));
  if (entries === undefined) {
    throw new Error('expected a page dictionary');
  }
  entries.set(key('Resources'), pdfReference(300, 0));
  input.set(second, pdfDictionary(entries));
  expect([placePage(target, input, 0).placement.resources, placePage(target, input, 1).placement.resources]).toStrictEqual(['shared', 'shared']);
  return charge;
};

describe('placePage', () => {
  // ISO 32000-2:2020, Annex C, Table C.1 calls the 127 bytes of ISO 32000-1:2008 a recommendation of previous versions.
  it.each([
    ['a created document', () => savedCreated('preserve')],
    ['a created document with object streams', () => savedCreated('generate')],
    ['a loaded document saved incrementally', () => savedLoaded({ mode: 'incremental' })],
    ['a loaded document saved in full', () => savedLoaded({ mode: 'full', objectStreams: 'generate' })],
  ] as const)('writes names longer than 127 bytes and with a null byte as read into %s', (_, save) => {
    const saved = loadDocument(save());
    const resources = dictionaryOf(formEntry(saved, 'Resources'));
    const space = dictionaryOf(resources?.get(key('ColorSpace')))?.get(key('CS'));
    expect([
      [...(dictionaryOf(resources?.get(key('ExtGState')))?.entries() ?? [])].map(([name]) => latin1Text(name)),
      space?.kind === 'array' ? nameOf(space.items[1]) : undefined,
    ]).toStrictEqual([[LONG_KEY, 'a\u0000b'], LONG_COLORANT]);
  });

  it.each([
    [0, 0, [2.5, 0, 0, 2.5, -25, -42.5], [200, 105]],
    [90, 90, [0, -2.5, 2.5, 0, -42.5, 225], [105, 200]],
    [180, 180, [-2.5, 0, 0, -2.5, 225, 147.5], [200, 105]],
    [270, 270, [0, 2.5, -2.5, 0, 147.5, -25], [105, 200]],
    [-90, 270, [0, 2.5, -2.5, 0, 147.5, -25], [105, 200]],
    [450, 90, [0, -2.5, 2.5, 0, -42.5, 225], [105, 200]],
  ] as const)(
    'maps an offset crop box, unit and rotation %s into the form under the matrix LoadedPage.geometry returns',
    (rotate, normalized, matrix, size) => {
      const input = loadDocument(makePdf('/UserUnit 2.5', [], '', `/CropBox[10 17 90 59]/Rotate ${String(rotate)}`));
      const form = placePage(createDocument(), input, 0);
      const saved = drawn(input);
      expect([form.width, form.height, form.placement.rotate, form.placement.userUnit]).toStrictEqual([...size, normalized, 2.5]);
      expect([numbers(formEntry(saved, 'Matrix')), numbers(formEntry(saved, 'BBox')), input.page(0).geometry().matrix]).toStrictEqual([
        matrix,
        [10, 17, 90, 59],
        matrix,
      ]);
    },
  );

  it.each([
    ['MediaBox', [0, 0, 140, 100]],
    ['CropBox', [0, 9, 100, 88]],
    ['BleedBox', [3, 7, 109, 90]],
    ['TrimBox', [10, 15, 91, 76]],
    ['ArtBox', [11, 19, 81, 69]],
  ] as const)('uses the effective %s clipped to the media box', (box, bbox) => {
    const input = loadDocument(makePdf('/CropBox[-5 9 100 88]/BleedBox[3 7 109 90]/TrimBox[10 15 91 76]/ArtBox[11 19 81 69]'));
    const form = placePage(createDocument(), input, 0, { box });
    expect([form.placement.box, form.placement.bbox, numbers(formEntry(drawn(input, { box }), 'BBox'))]).toStrictEqual([box, bbox, bbox]);
  });

  it('moves a tag one of many fonts of a loaded target holds, under a document cap on held bytes that listing those fonts would pass', () => {
    const fonts = Array.from({ length: 400 }, (_, at) => 10 + at);
    const target = loadDocument(
      makePdf(
        `/Resources<</Font<<${fonts.map(number => `/T${String(number)} ${String(number)} 0 R`).join('')}>>>>`,
        fonts.map((number, at) => ({ number, body: `<</Type/Font/Subtype/Type1/BaseFont/${at === 399 ? 'ABCDEF' : 'OTHERS'}+Held>>` })),
      ),
      { maxHeldBytes: 200_000, maxLoadHeldBytes: Number.POSITIVE_INFINITY },
    );
    expect(() => listFonts(target, { shownOn: false })).toThrow(expect.objectContaining({ reason: 'max-held-bytes' }));
    const placed = loadDocument(makePdf('/Resources<</Font<</F 5 0 R>>>>', [{ number: 5, body: '<</Type/Font/Subtype/Type1/BaseFont/ABCDEF+Placed>>' }]));
    const form = placePage(target, placed, 0);
    target.page(0).appendContent(content => {
      content.form(form, [...identity]);
    });
    const names = listFonts(loadDocument(target.save().toBytes())).fonts.map(({ name }) => latin1Text(name ?? new Uint8Array()));
    expect(names.filter(name => !name.endsWith('+Held'))).toStrictEqual(['ABCDEG+Placed']);
  });

  describe('page boxes that are not read', () => {
    const boxes = '/CropBox[-5 9 100 88]/ArtBox[11 19 81 69]';
    const malformations = ['[0 0 /x 10]', '[0 0 10]', '[0 0 10 10 10]', '(text)', '<</X 1>>'];
    const placed = (box: BoxName): PdfForm['placement'] => placeWith(boxes, box).placement;

    it.each(malformations)('places by every box that does not need a malformed TrimBox %s', malformed => {
      for (const box of ['MediaBox', 'CropBox', 'ArtBox'] as const) {
        expect(placeWith(`${boxes}/TrimBox${malformed}`, box).placement).toStrictEqual(placed(box));
      }
    });

    it.each(malformations)('places by every box that does not need a malformed BleedBox %s', malformed => {
      for (const box of ['MediaBox', 'CropBox', 'TrimBox', 'ArtBox'] as const) {
        expect(placeWith(`${boxes}/TrimBox[10 15 91 76]/BleedBox${malformed}`, box).placement).toStrictEqual(
          placeWith(`${boxes}/TrimBox[10 15 91 76]`, box).placement,
        );
      }
    });

    it.each(malformations)('refuses a malformed %s in the box the placement is by', malformed => {
      for (const box of ['BleedBox', 'TrimBox', 'ArtBox'] as const) {
        const call = () => placeWith(`/${box}${malformed}`, box);
        expect(call).toThrow(ParseError);
        expect(call).toThrow(new RegExp(box));
      }
    });

    it.each(['TrimBox', 'ArtBox'] as const)('refuses a %s placement whose CropBox default is malformed', box => {
      const call = () => placeWith('/CropBox[0 0 10]', box);
      expect(call).toThrow(ParseError);
      expect(call).toThrow(new RegExp('CropBox'));
    });

    it('does not read a malformed CropBox for a box the page sets or for the MediaBox', () => {
      expect(placeWith('/CropBox[0 0 10]/ArtBox[11 19 81 69]', 'ArtBox').placement).toStrictEqual(placed('ArtBox'));
      expect(placeWith('/CropBox[0 0 10]', 'MediaBox').placement.bbox).toStrictEqual([0, 0, 140, 100]);
    });

    it.each(['CropBox', 'ArtBox'] as const)('refuses a malformed MediaBox when placing by %s', box => {
      const call = () => placeWith('/MediaBox[0 0 10]', box);
      expect(call).toThrow(ParseError);
      expect(call).toThrow(new RegExp('MediaBox'));
    });

    it.each([
      ['Rotate', '/Rotate(x)'],
      ['UserUnit', '/UserUnit(x)'],
    ])('refuses a malformed %s whatever the box', (name, page) => {
      const call = () => placeWith(`${boxes}${page}`, 'ArtBox');
      expect(call).toThrow(ParseError);
      expect(call).toThrow(new RegExp(name));
    });
  });

  it.each(['preserve', 'generate'] as const)('saves resource values nested 100,000 levels deep with object streams set to %s', objectStreams => {
    const depth = 100_000;
    const { saved } = saveNestedResources(depth, objectStreams);
    const file = latin1Text(saved.toBytes());
    expect(file.includes('/Type/ObjStm')).toBe(objectStreams === 'generate');
    expect([writtenArray(file, 'DeepProperty'), writtenArray(file, 'DeepState')]).toStrictEqual([
      [depth, '7', depth, '>'],
      [depth, '9', depth, '>'],
    ]);
  });

  it.each(['preserve', 'generate'] as const)('round-trips resource values within the default nesting limit with object streams set to %s', objectStreams => {
    // The inline property sits inside the form, Resources, Properties and property dictionaries.
    const { saved, property, propertyValue, stateValue } = saveNestedResources(252, objectStreams);
    const document = loadDocument(saved.chunks);
    const resources = dictionaryOf(get(document, formEntry(document, 'Resources')));
    const properties = dictionaryOf(get(document, resources?.get(key('Properties'))));
    const states = dictionaryOf(get(document, resources?.get(key('ExtGState'))));
    expect([
      dictionaryOf(get(document, properties?.get(property)))?.get(key('DeepProperty')),
      dictionaryOf(get(document, states?.get(key('GS'))))?.get(key('DeepState')),
    ]).toStrictEqual([propertyValue, stateValue]);
  });

  it('remaps and saves resource references on both sides of the copy recursion depth', () => {
    const original = pdfReference(97, 0);
    for (const depth of [256, 257]) {
      // The graphics state dictionary is the first container in the copy.
      const arrays = depth - 1;
      const input = loadDocument(
        makePdf('/Resources<</ExtGState<</GS 5 0 R>>>>', [
          { number: 5, body: `<</Type/ExtGState/DeepState${'['.repeat(arrays)}97 0 R${']'.repeat(arrays)}>>` },
          { number: original.objectNumber, body: '37' },
        ]),
        { maxNesting: depth },
      );
      const target = createDocument();
      const form = placePage(target, input, 0);
      target.addPage({ mediaBox: pageBox }).draw(content => {
        content.form(form, [...identity]);
      });
      const saved = loadDocument(target.save().chunks, { maxNesting: depth });
      const resources = dictionaryOf(get(saved, formEntry(saved, 'Resources')));
      const states = dictionaryOf(get(saved, resources?.get(key('ExtGState'))));
      let leaf = dictionaryOf(get(saved, states?.get(key('GS'))))?.get(key('DeepState'));
      let levels = 0;
      while (leaf?.kind === 'array' && leaf.items.length === 1) {
        [leaf] = leaf.items;
        levels++;
      }
      expect(leaf).not.toStrictEqual(original);
      expect([levels, leaf?.kind, get(saved, leaf)], `resource depth ${String(depth)}`).toStrictEqual([arrays, 'reference', pdfInteger(37)]);
    }
  });

  it.each(['cyclic-object', 'sparse-array'] as const)('refuses %s when drawing a placed form', reason => {
    const target = loadDocument(makePdf());
    const form = placePage(target, sourceWithGraphicsState(), 0);
    const state = placementHostOf(target)?.copies.find(copy => copy.kind === 'value' && nameOf(dictionaryOf(copy.value)?.get(key('Type'))) === 'ExtGState');
    const entries = state?.kind === 'value' ? dictionaryOf(state.value) : undefined;
    if (entries === undefined) {
      throw new Error('expected a copied graphics state');
    }
    // Document edits already validate caller values, so put the malformed array in the copy that the form rewrites on draw.
    const malformed = pdfArray([pdfInteger(7)]);
    if (reason === 'cyclic-object') {
      malformed.items.push(malformed);
    } else {
      malformed.items[2] = pdfInteger(9);
    }
    entries.set(key('Deep'), malformed);
    const draw = () => {
      target.page(0).appendContent(content => {
        content.form(form, [...identity]);
      });
    };
    expect(draw).toThrow(InvalidArgumentError);
    expect(draw).toThrow(expect.objectContaining({ reason }));
  });

  it('refuses a disjoint box and a non-quarter-turn rotation', () => {
    const target = createDocument();
    const disjoint = (): PdfForm => placePage(target, loadDocument(makePdf('/CropBox[150 1 200 90]')), 0);
    const rotated = (): PdfForm => placePage(target, loadDocument(makePdf('/Rotate 46')), 0);
    expect(disjoint).toThrow(ValidationError);
    expect(disjoint).toThrow(expect.objectContaining({ reason: 'page-box-empty' }));
    expect(rotated).toThrow(ParseError);
    expect(rotated).toThrow(expect.objectContaining({ offset: 0 }));
  });

  it.each(['4 0 R', '[null 4 0 R]'])('retains the filter, its parameters and the encoded bytes of Contents %s', contentsEntry => {
    const data = '61'.repeat(18_000) + '>';
    const input = makePdf(`/Contents ${contentsEntry}`, [{ number: 4, body: streamBody('/Filter/ASCIIHexDecode/DecodeParms<<>>', data) }]);
    const start = latin1Text(input.subarray(0, 1024)).indexOf('stream\n') + 'stream\n'.length;
    const split = start + 18_000;
    const target = createDocument();
    const form = placePage(target, loadDocument([input.subarray(0, split), input.subarray(split)]), 0);
    target.addPage({ mediaBox: pageBox }).draw(content => {
      content.form(form, [...identity]);
    });
    const saved = target.save();
    const parsed = loadDocument(saved.chunks);
    const stream = forms(parsed)[0];
    expect(saved.chunks.filter(chunk => chunk.buffer === input.buffer).map(chunk => [chunk.byteOffset - input.byteOffset, chunk.length])).toStrictEqual([
      [start, split - start],
      [split, data.length - (split - start)],
    ]);
    expect([
      nameOf(formEntry(parsed, 'Filter')),
      formEntry(parsed, 'DecodeParms'),
      stream?.kind === 'stream' && latin1Text(contiguousStreamBytes(stream.data)),
    ]).toStrictEqual(['ASCIIHexDecode', pdfDictionary(), data]);
  });

  it('reads the same content spans when Contents names the stream repeatedly', () => {
    const data = `${contents}\n`.repeat(64);
    const input = makePdf('/Contents[4 0 R 4 0 R 4 0 R]', [{ number: 4, body: streamBody('', data) }]);
    const start = latin1Text(input).indexOf('stream\n') + 'stream\n'.length;
    const split = [input.subarray(0, start + 2), input.subarray(start + 2, start + 17), input.subarray(start + 17)];
    const contiguous = meteredPlacement(loadDocument(input));
    const body = [data, data, data].join('\n');
    expect(contiguous.body).toBe(body);
    expect(meteredPlacement(loadDocument(split))).toStrictEqual({ body, charge: contiguous.charge + 128 + 256 * 3 });
  });

  it('saves a placed form with generated object streams without joining its stream views', () => {
    const data = '0 0 1 rg 12 17 21 8 re f\n'.repeat(1600);
    const input = makePdf('/Contents 4 0 R', [{ number: 4, body: streamBody('', data) }]);
    const start = latin1Text(input.subarray(0, 1024)).indexOf('stream\n') + 'stream\n'.length;
    const split = start + 18_000;
    const target = createDocument();
    const form = placePage(target, loadDocument([input.subarray(0, split), input.subarray(split)]), 0);
    target.addPage({ mediaBox: pageBox }).draw(content => {
      content.form(form, [...identity]);
    });
    const saved = target.save({ objectStreams: 'generate' });
    const parsed = loadDocument(saved.chunks);
    expect(latin1Text(saved.toBytes())).toContain('/Type/ObjStm');
    expect(formBody(parsed)).toBe(data);
    expect(saved.chunks.filter(chunk => chunk.buffer === input.buffer).map(chunk => [chunk.byteOffset - input.byteOffset, chunk.length])).toStrictEqual([
      [start, split - start],
      [split, data.length - (split - start)],
    ]);
  });

  it('charges the descriptor when a placed form is materialized', () => {
    const data = `${contents}\n`.repeat(64);
    const input = makePdf('/Contents 4 0 R', [{ number: 4, body: streamBody('', data) }]);
    const start = latin1Text(input).indexOf('stream\n') + 'stream\n'.length;
    const split = [input.subarray(0, start + 2), input.subarray(start + 2, start + 7), input.subarray(start + 7)];
    const save = (maxProcessedBytes: number) => {
      const target = createDocument();
      const form = placePage(target, loadDocument(split), 0);
      target.addPage({ mediaBox: pageBox }).draw(content => {
        content.form(form, [...identity]);
      });
      return withOperation([target], { maxProcessedBytes, maxImageBytes: 0 }, () => ({
        pdf: target.save(),
        charge: currentMeter().used,
      }));
    };
    const cost = 128 + 256 * 3;
    const { pdf, charge } = save(cost);
    expect(formBody(loadDocument(pdf.chunks))).toBe(data);
    expect(charge).toBe(cost);
    const over = () => save(cost - 1);
    expect(over).toThrow(ResourceLimitError);
    expect(over).toThrow(expect.objectContaining({ reason: 'max-processed-bytes' }));
  });

  it('charges linear work for indirect resources and refreshes sharing after page edits', () => {
    const forty = chargeForPlacingPages(40);
    const eighty = chargeForPlacingPages(80);
    expect(eighty).toBeLessThanOrEqual(2 * forty);
  });

  it('reports copied colorant name bytes and the source document structure tree', () => {
    const input = loadDocument(
      makePdf(
        '/Resources<</ColorSpace<</A[/Separation /#c3#a9 /DeviceGray null]/B[/DeviceN [/Z /#80 /#c3#a9] /DeviceGray null]>>>>',
        [{ number: 4, body: '<</Type/StructTreeRoot/K[]>>' }],
        '/StructTreeRoot 4 0 R',
      ),
    );
    const report = placePage(createDocument(), input, 0).placement;
    expect(report.colorants).toStrictEqual([Uint8Array.of(0x5a), Uint8Array.of(0x80), Uint8Array.of(0xc3, 0xa9)]);
    expect(report.leftBehind).toStrictEqual({
      printableAnnotations: 0,
      sourceHasStructureTree: true,
      severedReferences: 0,
      droppedEntries: 0,
      resourceless: 0,
    });
    expect(report.optionalContent).toStrictEqual({ groups: [], hidden: 0, kept: [], alternateConfigurations: 0 });
  });

  it('joins an array with whitespace so graphics state and operands cross stream boundaries', () => {
    const input = loadDocument(
      makePdf('/Contents[4 0 R null 4 1 R 5 0 R]', [
        { number: 4, body: streamBody('', 'q 1 0 0 rg 12 17') },
        { number: 5, body: streamBody('/Filter/ASCIIHexDecode', '3231203820726520662051>') },
      ]),
    );
    const result = drawn(input);
    expect([nameOf(formEntry(result, 'Filter')), formBody(result)]).toStrictEqual(['FlateDecode', 'q 1 0 0 rg 12 17\n21 8 re f Q']);
  });

  it('refuses an undecodable array member and bounds total decoded bytes', () => {
    const target = createDocument();
    const page = '/Contents[4 0 R 5 0 R]';
    const members = [
      { number: 4, body: streamBody('', '1 0 0 rg') },
      { number: 5, body: streamBody('', contents) },
    ];
    const data = makePdf(page, members);
    const size = '1 0 0 rg'.length + contents.length;
    expect(formBody(drawn(loadDocument(data, { maxDecodedBytes: size })))).toBe(`1 0 0 rg\n${contents}`);
    const short = (): PdfForm => placePage(target, loadDocument(data, { maxDecodedBytes: size - 1 }), 0);
    expect(short).toThrow(ResourceLimitError);
    expect(short).toThrow(expect.objectContaining({ reason: 'max-decoded-bytes' }));
    const broken = (): PdfForm =>
      placePage(target, loadDocument(makePdf(page, [...members.slice(0, 1), { number: 5, body: streamBody('/Filter/Unknown', contents) }])), 0);
    expect(broken).toThrow(ParseError);
    expect(broken).toThrow(expect.objectContaining({ offset: 0 }));
  });

  it.each([
    ['/OC 8 0 R', '<</Type/OCG/Name(Layer)>>', '/OCProperties<</OCGs[8 0 R]/D<</OFF[8 0 R]>>>>'],
    ['/Resources<</Properties<</Layer 8 0 R>>>>', '<</Type/OCMD/OCGs[9 0 R]/P/AllOff>>', ''],
    ['', 'null', '/OCProperties/Unreadable'],
  ])('refuses optional content in %s or its configuration', (page, properties, catalog) => {
    const input = loadDocument(makePdf(page, [{ number: 8, body: properties }], catalog));
    const place = (): PdfForm => placePage(createDocument(), input, 0, { optionalContent: 'refuse' });
    expect(place).toThrow(UnsupportedFeatureError);
    expect(place).toThrow(expect.objectContaining({ reason: 'optional-content' }));
  });

  it('refuses a stream backed by an external file', () => {
    const input = loadDocument(makePdf('/Contents 4 0 R', [{ number: 4, body: streamBody('/F(other.pdf)', '') }]));
    const place = (): PdfForm => placePage(createDocument(), input, 0);
    expect(place).toThrow(UnsupportedFeatureError);
    expect(place).toThrow(expect.objectContaining({ reason: 'external-stream' }));
  });

  it('refuses a stream whose data is generated on save', () => {
    const input = source();
    withDocumentOperation(input, () =>
      internalsOf(input)?.objects.setProduced(pdfReference(4, 0), new PdfDictionaryEntries(), function* () {
        yield new TextEncoder().encode(contents);
      }),
    );
    const place = (): PdfForm => placePage(createDocument(), input, 0);
    expect(place).toThrow(UnsupportedFeatureError);
    expect(place).toThrow(expect.objectContaining({ reason: 'produced-stream' }));
  });

  it.each([
    ['', '', 'isolated', undefined],
    ['/Group<</S/Transparency/I false/K true/CS/DeviceRGB>>', '', 'isolated', { isolated: true, knockout: true, colorSpace: 'DeviceRGB', added: false }],
    ['/Group 5 0 R', '', 'as-page', { isolated: false, knockout: true, colorSpace: 'DeviceGray', added: false }],
    ['', '/BM/Difference', 'isolated', { isolated: true, knockout: false, colorSpace: undefined, added: true }],
    ['', '/ca .3', 'isolated', { isolated: true, knockout: false, colorSpace: undefined, added: true }],
    ['', '/CA .6', 'isolated', { isolated: true, knockout: false, colorSpace: undefined, added: true }],
    ['', '/SMask<</S/Alpha>>', 'isolated', { isolated: true, knockout: false, colorSpace: undefined, added: true }],
    ['', '/BM/Difference', 'as-page', undefined],
    ['/Group<</S/Transparency/I false/K true/CS/DeviceRGB>>', '', 'none', undefined],
    ['/Group 5 0 R', '/BM/Difference', 'none', undefined],
    ['', '/BM/Difference', 'none', undefined],
  ] as const)('writes the page group %s with graphics state %s and policy %s', (group, state, policy, expected) => {
    const input = loadDocument(
      makePdf(`${group}/Resources<</ExtGState<</GS<</Type/ExtGState${state}>>>>>>`, [{ number: 5, body: '<</S/Transparency/I false/K true/CS/DeviceGray>>' }]),
    );
    const form = placePage(createDocument(), input, 0, { group: policy });
    const result = drawn(input, { group: policy });
    const dictionary = dictionaryOf(get(result, formEntry(result, 'Group')));
    expect(form.placement.group).toStrictEqual(expected);
    expect(
      dictionary === undefined
        ? undefined
        : [nameOf(dictionary.get(key('S'))), dictionary.get(key('I')), dictionary.get(key('K')), nameOf(dictionary.get(key('CS')))],
    ).toStrictEqual(
      expected === undefined
        ? undefined
        : [
            'Transparency',
            { kind: 'boolean', value: expected.isolated },
            expected.knockout ? { kind: 'boolean', value: true } : undefined,
            expected.colorSpace,
          ],
    );
  });

  it('copies no page group under group none', () => {
    const input = loadDocument(
      makePdf('/Contents 4 0 R/Group 5 0 R', [
        { number: 4, body: streamBody('', contents) },
        { number: 5, body: '<</S/Transparency/CS[/ICCBased 6 0 R]>>' },
        { number: 6, body: streamBody('/N 3', 'profile') },
      ]),
    );
    expect(placePage(createDocument(), input, 0, { group: 'as-page' }).placement.copied.objects).toBe(3);
    expect(placePage(createDocument(), input, 0, { group: 'none' }).placement.copied.objects).toBe(1);
  });

  it('ignores a malformed page group under group none', () => {
    const input = loadDocument(makePdf('/Contents 4 0 R/Group 7', [{ number: 4, body: streamBody('', contents) }]));
    const isolated = (): PdfForm => placePage(createDocument(), input, 0);
    expect(isolated).toThrow(ParseError);
    expect(isolated).toThrow(expect.objectContaining({ offset: 0 }));
    expect(placePage(createDocument(), input, 0, { group: 'none' }).placement.group).toBeUndefined();
  });

  it('enforces both copy caps at the limit and one past it', () => {
    const input = loadDocument(
      makePdf('/Contents 4 0 R/Resources 5 0 R', [
        { number: 4, body: streamBody('', contents) },
        { number: 5, body: '<<>>' },
      ]),
    );
    const { copied } = placePage(createDocument(), input, 0).placement;
    expect(copied.objects).toBe(2);
    expect(placePage(createDocument(), input, 0, { maxCopiedObjects: 2, maxCopiedBytes: copied.bytes }).placement.copied).toStrictEqual(copied);
    for (const [options, reason] of [
      [{ maxCopiedObjects: 1 }, 'max-copied-objects'],
      [{ maxCopiedBytes: copied.bytes - 1 }, 'max-copied-bytes'],
    ] as const) {
      const place = (): PdfForm => placePage(createDocument(), input, 0, options);
      expect(place).toThrow(ResourceLimitError);
      expect(place).toThrow(expect.objectContaining({ reason }));
    }
  });

  it('reuses indirect resources and reports inherited resources and dropped image entries', () => {
    const input = loadDocument(
      makePdf(
        '/Contents 4 0 R',
        [
          { number: 4, body: streamBody('', '/Im Do') },
          { number: 5, body: '<</XObject<</Im 6 0 R>>>>' },
          {
            number: 6,
            body: streamBody('/Type/XObject/Subtype/Image/Width 1/Height 1/ColorSpace/DeviceGray/BitsPerComponent 8/Metadata 7 0 R/PieceInfo<<>>', 'A'),
          },
          { number: 7, body: streamBody('', 'xmp') },
        ],
        '',
        '/Resources 5 0 R',
      ),
    );
    const target = createDocument();
    const first = placePage(target, input, 0);
    const second = placePage(target, input, 0);
    target.addPage({ mediaBox: pageBox }).draw(content => {
      content.form(first, [...identity]);
      content.form(second, [1, 0, 0, 1, 23, 37]);
    });
    const saved = loadDocument(target.save().chunks);
    expect([first.placement.resources, first.placement.leftBehind.droppedEntries, first.placement.copied.objects, second.placement.copied]).toStrictEqual([
      'inherited',
      2,
      3,
      { objects: 0, bytes: 0, reused: 3 },
    ]);
    const [a, b] = forms(saved);
    const resource = dictionaryOf(a)?.get(key('Resources'));
    expect([forms(saved).length, resource?.kind, dictionaryOf(b)?.get(key('Resources'))]).toStrictEqual([2, 'reference', resource]);
    const image = get(saved, dictionaryOf(get(saved, dictionaryOf(get(saved, resource))?.get(key('XObject'))))?.get(key('Im')));
    expect([
      image?.kind === 'stream' && latin1Text(contiguousStreamBytes(image.data)),
      dictionaryOf(image)?.has(key('Metadata')),
      dictionaryOf(image)?.has(key('PieceInfo')),
    ]).toStrictEqual(['A', false, false]);
  });

  it.each(['auto', 'full', 'incremental', 'streamed'] as const)('places a page into itself and reloads a %s save', async mode => {
    const document = source();
    const form = placePage(document, document, 0);
    document.page(0).appendContent(content => {
      content.form(form, [...identity]);
    });
    const data =
      mode === 'streamed' ? new Uint8Array(await new Response(document.save({ mode: 'full' }).toStream()).arrayBuffer()) : document.save({ mode }).chunks;
    const saved = loadDocument(data);
    expect([formBody(saved), forms(saved).length]).toStrictEqual([contents, 1]);
  });

  it.each(['50 10 20 20 re', '0 0 5 5 re W'])('ends a pending %s inside the placement graphics state', pending => {
    const input = loadDocument(makePdf('/Contents 4 0 R', [{ number: 4, body: streamBody('', `${contents} ${pending}`) }]));
    const target = createDocument();
    const form = placePage(target, input, 0);
    target.addPage({ mediaBox: pageBox }).draw(content => {
      content.form(form, [...identity]);
      content.path(p => p.rect(80, 40, 30, 30));
      content.fill('nonzero');
    });
    const document = loadDocument(target.save().chunks);
    const stream = get(document, dictionaryOf(document.get(document.page(0).reference))?.get(key('Contents')));
    expect(formBody(document)).toBe(`${contents} ${pending}`);
    expect(stream?.kind === 'stream' && latin1Text(inflateZlib(contiguousStreamBytes(stream.data)).data)).toBe(
      'q\nq\n1 0 0 1 0 0 cm\n/GS1 gs\n0 g\n0 G\n0 Tc\n0 Tw\n100 Tz\n0 TL\n0 Ts\n0 Tr\n/Fm1 Do\nn\nQ\n80 40 30 30 re\nf\nQ\n',
    );
  });

  it.each(['form', 'image', 'group'] as const)('refuses to draw an XObject of kind %s inside an open path', kind => {
    const target = createDocument();
    const form = placePage(target, source(), 0);
    const image = target.image({ width: 1, height: 1, colorSpace: 'DeviceGray', bitsPerComponent: 8, samples: Uint8Array.of(189) });
    const group = target.group({ bbox: pageBox }, content => {
      content.path(p => p.rect(8, 9, 11, 13));
      content.fill('nonzero');
    });
    const page = target.addPage({ mediaBox: pageBox });
    const before = target.save().toBytes();
    const draw = (): void => {
      page.draw(content => {
        content.path(p => p.rect(10, 11, 20, 30));
        if (kind === 'form') {
          content.form(form, [...identity]);
        } else if (kind === 'image') {
          content.image(image, [...identity]);
        } else {
          content.group(group, [...identity]);
        }
        content.fill('nonzero');
      });
    };
    expect(draw).toThrow(ValidationError);
    expect(draw).toThrow(expect.objectContaining({ reason: 'text-object' }));
    expect(target.save().toBytes()).toStrictEqual(before);
  });

  it.each([
    [0, 0, 0, 0, 0, 0],
    [1, 2, 2, 4, 0, 0],
    [0.1, 0.3, 0.3, 0.9, 0, 0],
    [0.123456, 0.246912, 0.246912, 0.493824, 0, 0],
    [pt(0.000004), 0, 0, 1, 0, 0],
    [1, 0, 0, 1, 0, Infinity],
    [Number.NaN, 0, 0, 1, 0, 0],
  ] as const)('refuses an invalid form matrix [%s, %s, %s, %s, %s, %s]', (...matrix) => {
    const target = createDocument();
    const form = placePage(target, source(), 0);
    const page = target.addPage({ mediaBox: pageBox });
    const draw = (): void => {
      page.draw(content => {
        content.form(form, matrix);
      });
    };
    expect(draw).toThrow(InvalidArgumentError);
    expect(draw).toThrow(expect.objectContaining({ reason: 'invalid-form-matrix' }));
  });

  it('scopes the page-initial graphics state to the form invocation', () => {
    const target = createDocument();
    const form = placePage(target, source(), 0);
    target.addPage({ mediaBox: pageBox }).draw(content => {
      content.path(p => p.rect(3, 6, 130, 82));
      content.clip('nonzero');
      content.transform(1, 0, 0, 1, 12, 7);
      content.lineWidth(9);
      content.fillColor(rgb(0, 1, 0));
      content.text(text => {
        text.characterSpacing(4);
      });
      content.form(form, [2, 0, 0, 0.5, 17, 21]);
      content.form(form, [...identity]);
      content.path(p => p.moveTo(2, 4).lineTo(7, 11));
      content.stroke();
    });
    const document = loadDocument(target.save().chunks);
    const page = dictionaryOf(document.get(document.page(0).reference));
    const stream = get(document, page?.get(key('Contents')));
    const state = dictionaryOf(get(document, document.page(0).resources().get(key('ExtGState'))));
    expect(stream?.kind === 'stream' && latin1Text(inflateZlib(contiguousStreamBytes(stream.data)).data)).toBe(
      'q\n3 6 130 82 re\nW\nn\n1 0 0 1 12 7 cm\n9 w\n0 1 0 rg\nBT\n4 Tc\nET\nq\n2 0 0 0.5 17 21 cm\n/GS1 gs\n0 g\n0 G\n0 Tc\n0 Tw\n100 Tz\n0 TL\n0 Ts\n0 Tr\n/Fm1 Do\nn\nQ\nq\n1 0 0 1 0 0 cm\n/GS1 gs\n0 g\n0 G\n0 Tc\n0 Tw\n100 Tz\n0 TL\n0 Ts\n0 Tr\n/Fm1 Do\nn\nQ\n2 4 m\n7 11 l\nS\nQ\n',
    );
    const reset = state?.get(key('GS1'));
    expect(reset === undefined ? undefined : latin1Text(serializeObject(reset, { fractionDigits: 5 }))).toBe(
      '<</LW 1/LC 0/LJ 0/ML 10/D[[] 0]/RI/RelativeColorimetric/OP false/op false/OPM 0/BM/Normal/SMask/None/CA 1/ca 1/AIS false/TK true>>',
    );
  });

  it('refuses a handle in a different target and saves no objects for an unused handle', () => {
    const target = createDocument();
    const saved = target.save().toBytes();
    const form = placePage(target, source(), 0);
    expect(target.save().toBytes()).toStrictEqual(saved);
    const targetPage = target.addPage({ mediaBox: pageBox });
    const withoutDraw = target.save().toBytes();
    const rejected = new ValidationError('abort drawing', 'text-object');
    const abort = (): void => {
      targetPage.draw(content => {
        content.form(form, [...identity]);
        throw rejected;
      });
    };
    expect(abort).toThrow(ValidationError);
    expect(abort).toThrow(expect.objectContaining({ reason: 'text-object' }));
    expect(target.save().toBytes()).toStrictEqual(withoutDraw);
    const page = createDocument().addPage({ mediaBox: pageBox });
    const draw = (): void => {
      page.draw(content => {
        content.form(form, [...identity]);
      });
    };
    expect(draw).toThrow(ValidationError);
    expect(draw).toThrow(expect.objectContaining({ reason: 'foreign-form' }));
  });

  it('draws the XObject named FT and leaves the widget appearance behind', () => {
    const input = loadDocument(
      makePdf(
        '/Contents 4 0 R/Resources<</XObject<</FT 5 0 R>>>>/Annots[6 0 R]',
        [
          { number: 4, body: streamBody('', '/FT Do') },
          { number: 5, body: streamBody('/Subtype/Form/BBox[0 0 50 50]/Resources<<>>', `0.25 g ${contents}`) },
          { number: 6, body: '<</Subtype/Widget/Rect[50 50 60 60]/FT/Btn/T(button)/F 4/AP<</N 7 0 R>>>>' },
          { number: 7, body: streamBody('/Subtype/Form/BBox[0 0 10 10]/Resources<<>>', '0.75 g 0 0 10 10 re f') },
        ],
        '/AcroForm<</Fields[6 0 R]>>',
      ),
    );
    const paints = [input, drawn(input)].map(document => {
      const result: Array<readonly [string, ReadonlyArray<number> | undefined]> = [];
      walkPaints(
        document,
        0,
        paint => {
          result.push([paint.operation, paint.mark === 'colour' ? paint.colour.components : undefined]);
          return undefined;
        },
        { annotations: 'all' },
      );
      return result;
    });
    expect(paints).toStrictEqual([
      [
        ['fill', [0.25]],
        ['fill', [0.75]],
      ],
      [['fill', [0.25]]],
    ]);
  });
});

const structurePage = '/Contents 4 0 R/Resources 5 0 R';
const structurePageObjects: ReadonlyArray<TestObject> = [
  { number: 4, body: streamBody('', contents) },
  { number: 5, body: '<<>>' },
];
const outputIntent = (number: number, name: string): TestObject => ({
  number,
  body: `<</Type/OutputIntent/S/GTS_PDFX/OutputConditionIdentifier(${name})>>`,
});
const squareAnnotation = (number: number, flags: number): TestObject => ({ number, body: `<</Type/Annot/Subtype/Square/Rect[0 0 9 9]/F ${String(flags)}>>` });
// Every report field that reads the source outside the copy has something to read: a printable and a hidden annotation, an output intent, a structure tree, and Resources a second page shares.
const ordinarySource = buildPdf([
  {
    xref: 'classic',
    objects: [
      { number: 1, body: '<</Type/Catalog/Pages 2 0 R/OutputIntents 8 0 R/StructTreeRoot 10 0 R>>' },
      { number: 2, body: '<</Type/Pages/Kids[3 0 R 11 0 R]/Count 2/MediaBox[0 0 140 100]>>' },
      { number: 3, body: `<</Type/Page/Parent 2 0 R${structurePage}/Annots[6 0 R 7 0 R]>>` },
      ...structurePageObjects,
      squareAnnotation(6, 4),
      squareAnnotation(7, 6),
      { number: 8, body: '[9 0 R]' },
      outputIntent(9, 'FOGRA39'),
      { number: 10, body: '<</Type/StructTreeRoot/K[]>>' },
      { number: 11, body: '<</Type/Page/Parent 2 0 R/Resources 5 0 R>>' },
    ],
    trailer: '/Root 1 0 R',
  },
]).bytes;
// Each probe loads its source afresh, since a source keeps what one placement read for the next.
const placeFresh = (bytes: Uint8Array, options?: PlacePageOptions): PdfForm => placePage(createDocument(), loadDocument(bytes), 0, options);
const refusal = (call: () => PdfForm): string => {
  try {
    call();
    return 'placed';
  } catch (error: unknown) {
    return error instanceof ResourceLimitError ? `${error.name} ${error.reason}` : String(error);
  }
};
const reportReads = (report: PdfForm['placement']) => ({
  resources: report.resources,
  outputIntents: report.outputIntents,
  printableAnnotations: report.leftBehind.printableAnnotations,
});
const intentList = (count: number): string => `[${Array.from({ length: count }, (_, index) => `${String(100 + index)} 0 R`).join(' ')}]`;
const sourceWithIntents = (count: number, catalogValue: string): Uint8Array =>
  makePdf(
    structurePage,
    [
      ...structurePageObjects,
      { number: 20, body: intentList(count) },
      ...Array.from({ length: count }, (_, index) => outputIntent(100 + index, `C${String(index)}`)),
    ],
    `/OutputIntents ${catalogValue}`,
  );
// An annotation dictionary reached from the resources is document structure: the copy reads it and copies a null instead.
const severedSource = (values: number): Uint8Array =>
  makePdf('/Contents 4 0 R/Resources<</Properties<</P 6 0 R>>>>', [
    { number: 4, body: streamBody('', contents) },
    { number: 6, body: `<</Type/Annot/Subtype/Text/Rect[0 0 1 1]/Values[${'7 '.repeat(values)}]>>` },
  ]);
// A graphics state whose Type is read through a reference to an object the catalog lists, which is document structure and is never copied.
const lookThroughSource = (values: number): Uint8Array =>
  makePdf(
    '/Contents 4 0 R/Resources<</ExtGState<</G 5 0 R>>>>',
    [
      { number: 4, body: streamBody('', contents) },
      { number: 5, body: '<</Type 9 0 R/CA 0.5>>' },
      { number: 9, body: `[${'7 '.repeat(values)}]` },
    ],
    '/Extra 9 0 R',
  );
const placeWithNumericResources = (): PdfForm =>
  placeFresh(makePdf('/Contents 4 0 R/Resources 5/Annots[6 0 R]', [...structurePageObjects.slice(0, 1), { number: 6, body: '<</F 4' }]));
const readCost = (bytes: Uint8Array, number: number): number => {
  const document = loadDocument(bytes);
  return withDocumentOperation(document, () => {
    const before = currentMeter().used;
    document.get(pdfReference(number, 0));
    return currentMeter().used - before;
  });
};

describe('placePage reads outside the copy', () => {
  it.each([
    ['4', 1],
    ['-1', 0],
    ['-3', 1],
    ['6', 0],
    ['4.0', 0],
    ['4.5', 0],
  ])('counts an annotation whose F is %s as printable %i times, as the flags of an annotation are read everywhere', (flags, count) => {
    const { leftBehind } = placeFresh(makePdf('/Annots[6 0 R]', [{ number: 6, body: `<</Type/Annot/Subtype/Square/Rect[0 0 9 9]/F ${flags}>>` }])).placement;
    expect(leftBehind.printableAnnotations).toBe(count);
  });

  it('places with maxStructureBytes at the bytes it reports and refuses one byte less', () => {
    const { placement } = placeFresh(ordinarySource);
    expect([
      placement.resources,
      placement.outputIntents,
      placement.leftBehind.printableAnnotations,
      placement.leftBehind.sourceHasStructureTree,
    ]).toStrictEqual(['shared', [{ subtype: 'GTS_PDFX', outputConditionIdentifier: 'FOGRA39' }], 1, true]);
    expect(placeFresh(ordinarySource, { maxStructureBytes: placement.structureBytes }).placement).toStrictEqual(placement);
    const short = (): PdfForm => placeFresh(ordinarySource, { maxStructureBytes: placement.structureBytes - 1 });
    expect(short).toThrow(ResourceLimitError);
    expect(short).toThrow(expect.objectContaining({ reason: 'max-structure-bytes' }));
  });

  it.each([
    ['outputIntents', 'resources'],
    ['printableAnnotations', 'outputIntents'],
    ['resources', 'printableAnnotations'],
  ] as const)('leaves %s out of the report and skips its reads', (field, kept) => {
    const full = placeFresh(ordinarySource).placement;
    const skipped = placeFresh(ordinarySource, { report: { [field]: false } }).placement;
    expect([field in skipped || field in skipped.leftBehind, reportReads(skipped)[kept]]).toStrictEqual([false, reportReads(full)[kept]]);
    // The skipped reads are what the full report needs beyond the bytes the opted-out placement counts.
    expect(refusal(() => placeFresh(ordinarySource, { maxStructureBytes: skipped.structureBytes }))).toBe('ResourceLimitError max-structure-bytes');
    expect(refusal(() => placeFresh(ordinarySource, { report: { [field]: false }, maxStructureBytes: skipped.structureBytes }))).toBe('placed');
  });

  it.each([
    ['outputIntents', '', '/OutputIntents[6 0 R]'],
    ['printableAnnotations', '/Annots[6 0 R]', ''],
  ] as const)('reads no unreadable %s member when the report leaves it out', (field, pageEntry, catalogEntry) => {
    const bytes = makePdf(
      `${structurePage}${pageEntry}`,
      [...structurePageObjects, { number: 6, body: '<</S/GTS_PDFX/F 4/OutputConditionIdentifier(x' }],
      catalogEntry,
    );
    expect(() => placeFresh(bytes)).toThrow(ParseError);
    expect(placeFresh(bytes, { report: { [field]: false } }).placement.copied.objects).toBe(2);
  });

  // ISO 32000-2:2020, 7.9.2.2: a text string marked as UTF-8 is UTF-8 only from PDF 2.0, which the catalog Version can declare, and a Version that cannot be read leaves the 1.7 of the header.
  it.each([
    ['a Version of 2.0', '/2.0', 'A'],
    ['a Version of 1.7', '/1.7', '\u00EF\u00BB\u00BFA'],
    ['a Version that does not parse', '[0 ) 5', '\u00EF\u00BB\u00BFA'],
  ])('reads an output condition identifier marked as UTF-8 under %s given by reference', (_, version, outputConditionIdentifier) => {
    const bytes = makePdf(
      structurePage,
      [...structurePageObjects, { number: 8, body: '<</S/GTS_PDFX/OutputConditionIdentifier<EFBBBF41>>>' }, { number: 9, body: version }],
      '/Version 9 0 R/OutputIntents[8 0 R]',
    );
    expect(placeFresh(bytes).placement.outputIntents).toStrictEqual([{ subtype: 'GTS_PDFX', outputConditionIdentifier }]);
  });

  it('refuses an OutputIntents array far past the caps unless the report leaves it out', () => {
    const { copied } = placeFresh(sourceWithIntents(1, '20 0 R')).placement;
    const caps = { maxCopiedObjects: copied.objects, maxCopiedBytes: copied.bytes, maxStructureBytes: 64 * 1024 };
    expect(placeFresh(sourceWithIntents(1, '20 0 R'), caps).placement.outputIntents).toStrictEqual([{ subtype: 'GTS_PDFX', outputConditionIdentifier: 'C0' }]);
    expect(refusal(() => placeFresh(sourceWithIntents(10_000, '20 0 R'), caps))).toBe('ResourceLimitError max-structure-bytes');
    const skipped = { ...caps, report: { outputIntents: false } };
    expect(placeFresh(sourceWithIntents(10_000, '20 0 R'), skipped).placement).toStrictEqual(placeFresh(sourceWithIntents(1, '20 0 R'), skipped).placement);
  });

  it('counts the catalog entries the copy reads to tell document structure, whatever the report leaves out', () => {
    // A direct array in the catalog is read with the catalog, which the copy reads to find the objects it must not copy.
    const options = { maxStructureBytes: 64 * 1024, report: { outputIntents: false } };
    expect([
      refusal(() => placeFresh(sourceWithIntents(10_000, '20 0 R'), options)),
      refusal(() => placeFresh(sourceWithIntents(10_000, intentList(10_000)), options)),
    ]).toStrictEqual(['placed', 'ResourceLimitError max-structure-bytes']);
  });

  it('counts what reading the document structure it leaves behind cost', () => {
    const [small, large] = [severedSource(10), severedSource(1010)];
    const placed = [placeFresh(small).placement, placeFresh(large).placement];
    expect(placed.map(({ copied, leftBehind }) => [copied.objects, leftBehind.severedReferences])).toStrictEqual([
      [1, 1],
      [1, 1],
    ]);
    const [before, after] = placed;
    expect((after?.structureBytes ?? 0) - (before?.structureBytes ?? 0)).toBe(readCost(large, 6) - readCost(small, 6));
  });

  it('counts what reading through a reference to document structure cost, for a dictionary it copies', () => {
    const [small, large] = [lookThroughSource(10), lookThroughSource(10_010)];
    const placed = [placeFresh(small).placement, placeFresh(large).placement];
    expect(placed.map(({ copied, leftBehind }) => [copied.objects, leftBehind.severedReferences])).toStrictEqual([
      [2, 1],
      [2, 1],
    ]);
    const [before, after] = placed;
    expect((after?.structureBytes ?? 0) - (before?.structureBytes ?? 0)).toBe(readCost(large, 9) - readCost(small, 9));
  });

  it('reads the report fields after refusing Resources that are not a dictionary', () => {
    expect(placeWithNumericResources).toThrow(ParseError);
    expect(placeWithNumericResources).toThrow(/Resources/);
  });

  // ISO 32000-1:2008, Table 30: Contents is a stream or an array of streams, so a member that is neither a stream nor null is not left out of the form.
  it.each([
    ['without a selection', {}],
    ['under a selection', { optionalContent: { on: [] } }],
  ] as const)('refuses a member of the page Contents that is not a stream %s', (_, options) => {
    const bytes = makePdf('/Contents[4 0 R 5 0 R]', [
      { number: 4, body: streamBody('', contents) },
      { number: 5, body: '<<>>' },
    ]);
    expect(() => placeFresh(bytes, options)).toThrow(ParseError);
  });

  it('refuses a maxStructureBytes that is not a positive safe integer and a report that is not an object of booleans', () => {
    const bytes = makePdf(structurePage, structurePageObjects);
    const calls = [
      () => placeFresh(bytes, { maxStructureBytes: 0 }),
      () => placeFresh(bytes, { maxStructureBytes: -1 }),
      () => placeFresh(bytes, { maxStructureBytes: 1.5 }),
      () => placeFresh(bytes, { maxStructureBytes: Number.POSITIVE_INFINITY }),
      () => placeFresh(bytes, { maxStructureBytes: Number.NaN }),
      // @ts-expect-error -- a caller without type checking can pass an object with no prototype, which String cannot convert.
      () => placeFresh(bytes, { maxStructureBytes: { __proto__: null } }),
      // @ts-expect-error -- a caller without type checking can pass any value
      () => placeFresh(bytes, { report: 'none' }),
      // @ts-expect-error -- a caller without type checking can pass any value
      () => placeFresh(bytes, { report: false }),
      // @ts-expect-error -- a caller without type checking can pass any value
      () => placeFresh(bytes, { report: null }),
      // @ts-expect-error -- a caller without type checking can pass any value
      () => placeFresh(bytes, { report: [] }),
      // @ts-expect-error -- a caller without type checking can pass any value
      () => placeFresh(bytes, { report: { outputIntents: 0 } }),
      // A misspelt field would otherwise leave the field it meant on.
      // @ts-expect-error -- a caller without type checking can pass any value
      () => placeFresh(bytes, { report: { outputIntent: false } }),
      // Only an ordinary object selects fields, whatever a Map or a class instance holds.
      // @ts-expect-error -- a caller without type checking can pass any value
      () => placeFresh(bytes, { report: new Map([['outputIntents', false]]) }),
      () =>
        placeFresh(bytes, {
          report: new (class {
            readonly outputIntents = false;
          })(),
        }),
    ];
    for (const call of calls) {
      expect(call).toThrow(InvalidArgumentError);
    }
    expect(placeFresh(bytes, { maxStructureBytes: 1 << 30, report: {} }).placement.resources).toBe('own');
    const bare = { __proto__: null, resources: false };
    expect('resources' in placeFresh(bytes, { report: bare }).placement).toBe(false);
  });
});

const unlimited = { maxProcessedBytes: Number.MAX_SAFE_INTEGER, maxImageBytes: Number.MAX_SAFE_INTEGER };
interface Probe {
  readonly outcome: string;
  readonly structureBytes: number;
  readonly charge: number;
}
// A placement from a freshly loaded source inside a budget scope: whether it placed, what it counted against maxStructureBytes, and what it charged the scope, placed or refused.
const probe = (bytes: Uint8Array, options: PlacePageOptions = {}, load: LoadOptions = {}, sameDocument = false): Probe => {
  const document = loadDocument(bytes, load);
  return withScope([document], operationBudgets(unlimited), () => {
    const meter = currentMeter();
    let structureBytes = -1;
    const outcome = refusal(() => {
      const form = placePage(sameDocument ? document : createDocument(), document, 0, options);
      ({ structureBytes } = form.placement);
      return form;
    });
    return { outcome, structureBytes, charge: meter.used };
  });
};
// What a source costs the scope beyond its twin with less data in objects the copy does not copy, and how much of that the call counted.
const growth = (small: Uint8Array, large: Uint8Array, load: LoadOptions = {}, sameDocument = false) => {
  const [before, after] = [probe(small, {}, load, sameDocument), probe(large, {}, load, sameDocument)];
  return { outcomes: [before.outcome, after.outcome], charged: after.charge - before.charge, counted: after.structureBytes - before.structureBytes };
};
// Caps that admit the small twin's copy and its structure reads with `slack` bytes to spare.
const capsOf = (bytes: Uint8Array, slack: number, load: LoadOptions = {}): PlacePageOptions => {
  const { copied, structureBytes } = placePage(createDocument(), loadDocument(bytes, load), 0).placement;
  return { maxCopiedObjects: copied.objects, maxCopiedBytes: copied.bytes, maxStructureBytes: structureBytes + slack };
};
const pad = (values: number): string => `[${'7 '.repeat(values)}]`;
const twoPageSource = (pageResources: string, objects: ReadonlyArray<TestObject>, catalog = ''): Uint8Array =>
  buildPdf([
    {
      xref: 'classic',
      objects: [
        { number: 1, body: `<</Type/Catalog/Pages 2 0 R${catalog}>>` },
        { number: 2, body: '<</Type/Pages/Kids[3 0 R 11 0 R]/Count 2/MediaBox[0 0 140 100]>>' },
        { number: 3, body: `<</Type/Page/Parent 2 0 R/Contents 4 0 R/Resources${pageResources}>>` },
        { number: 4, body: streamBody('', contents) },
        ...objects,
      ],
      trailer: '/Root 1 0 R',
    },
  ]).bytes;
// Three copied dictionaries whose Type names an annotation the copy leaves behind; each annotation holds `values` integers.
const typedByAnnotations = (values: number): Uint8Array =>
  makePdf('/Contents 4 0 R/Resources<</Properties<</P 5 0 R>>>>', [
    { number: 4, body: streamBody('', contents) },
    { number: 5, body: '[<</Type 10 0 R>><</Type 11 0 R>><</Type 12 0 R>>]' },
    ...[10, 11, 12].map(number => ({ number, body: `<</Type/Annot/Subtype/Text/Rect[0 0 1 1]/Pad${pad(values)}>>` })),
  ]);
// An image whose Length is held in an object of its own, written after `values` spaces, which the copy reads and copies nothing of.
const indirectLength = (values: number): Uint8Array =>
  makePdf('/Contents 4 0 R/Resources<</XObject<</I 5 0 R>>>>', [
    { number: 4, body: streamBody('', contents) },
    { number: 5, body: '<</Type/XObject/Subtype/Image/Width 1/Height 1/ColorSpace/DeviceGray/BitsPerComponent 8/Length 6 0 R>>\nstream\nx\nendstream' },
    { number: 6, body: `${' '.repeat(values)}1` },
  ]);
// A graphics state packed in an object stream beside `members` objects the page never reaches.
const packedGraphicsState = (members: number): Uint8Array =>
  buildPdf([
    {
      xref: 'stream',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
        { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1/MediaBox[0 0 140 100]>>' },
        { number: 3, body: '<</Type/Page/Parent 2 0 R/Contents 4 0 R/Resources<</ExtGState<</G 5 0 R>>>>>>' },
        { number: 4, body: streamBody('', contents) },
      ],
      objectStreams: [
        {
          number: 6,
          encoding: 'flate',
          members: [{ number: 5, body: '<</CA 0.5>>' }, ...Array.from({ length: members }, (_, index) => ({ number: 100 + index, body: '[1 2 3]' }))],
        },
      ],
      trailer: '/Root 1 0 R',
    },
  ]).bytes;
// A dictionary the walk leaves behind as an annotation, whose Type it reads through a reference to an object of `values` integers first.
const severedAfterLookThrough = (values: number): Uint8Array =>
  makePdf('/Contents 4 0 R/Resources<</Properties<</P 5 0 R>>>>', [
    { number: 4, body: streamBody('', contents) },
    { number: 5, body: '<</Type 9 0 R/Rect[0 0 1 1]/Subtype/Text>>' },
    { number: 9, body: pad(values) },
  ]);
// A form XObject whose Subtype is a reference to an object the catalog lists, which the copy reads to tell the stream's kind and never copies; the Matrix the walk copies after that read takes the place of the object in a cache that keeps one.
const subtypeThroughStructure = (values: number): Uint8Array =>
  makePdf(
    '/Contents 4 0 R/Resources<</XObject<</X 5 0 R>>>>',
    [
      { number: 4, body: streamBody('', contents) },
      { number: 5, body: streamBody('/Type/XObject/Subtype 9 0 R/BBox[0 0 1 1]/Matrix 8 0 R', '') },
      { number: 8, body: '[1 0 0 1 0 0]' },
      { number: 9, body: pad(values) },
    ],
    '/Extra 9 0 R',
  );
// A form XObject and a graphics state written with `spaces` spaces around their values, which the file holds and the copies do not.
const paddedObjects = (spaces: number): Uint8Array => {
  const gap = ' '.repeat(spaces);
  return makePdf('/Contents 4 0 R/Resources<</XObject<</X 5 0 R>>/ExtGState<</G 6 0 R>>>>', [
    { number: 4, body: streamBody('', contents) },
    { number: 5, body: `<</Type/XObject/Subtype/Form/BBox[0 0 1 1]/Length 0>>${gap}\nstream\n\nendstream${gap}` },
    { number: 6, body: `${gap}<</CA 0.5>>${gap}` },
  ]);
};
// A page with a subset font, whose tag a placement into the same document checks against every font of the document, and a second page whose font holds `values` integers.
const fontListingSource = (values: number): Uint8Array =>
  twoPageSource('<</Font<</F 7 0 R>>>>', [
    { number: 7, body: '<</Type/Font/Subtype/Type1/BaseFont/ABCDEF+Body>>' },
    { number: 11, body: '<</Type/Page/Parent 2 0 R/Resources<</Font<</F 20 0 R>>>>>>' },
    { number: 20, body: `<</Type/Font/Subtype/Type1/BaseFont/Other/Pad${pad(values)}>>` },
  ]);
// A page of the named Properties whose catalog holds a Version, one optional content group, the output intents `intents` and `values` padding values.
const versionedSource = (properties: string, intents: string, values: number): Uint8Array =>
  makePdf(
    `/Resources<</Properties<<${properties}>>>>`,
    [{ number: 5, body: '<</Type/OCG/Name(L)>>' }, outputIntent(6, 'C')],
    `/Version/1.7/OCProperties<</OCGs[5 0 R]/D<<>>>>/OutputIntents[${intents}]/Padding${pad(values)}`,
  );
// What 1,000 padding values more in the catalog cost: with no parsed object kept, each read of the catalog counts them.
const versionedGrowth = (properties: string, intents: string): ReturnType<typeof growth> =>
  growth(versionedSource(properties, intents, 10), versionedSource(properties, intents, 1010), { parsedObjectCacheBytes: 0 });
// A classic file of the page and `objects` with `filler` written between the cross-reference offset of each object `padded` names and its header, the offset naming the filler's first byte.
const fillerBeforeHeaders = (page: string, objects: ReadonlyArray<TestObject>, padded: ReadonlyArray<number>, filler: string): Uint8Array => {
  const pdf = buildPdf([
    {
      xref: 'classic',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
        { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1/MediaBox[0 0 140 100]>>' },
        { number: 3, body: `<</Type/Page/Parent 2 0 R${page}>>` },
        ...objects,
      ],
      trailer: '/Root 1 0 R',
    },
  ]);
  const starts = padded.map(number => pdf.offsets.get(number) ?? 0).toSorted((left, right) => left - right);
  const moved = (offset: number): number => offset + filler.length * starts.filter(start => start < offset).length;
  const table = pdf.sections[0] ?? 0;
  let text = '';
  let from = 0;
  for (const start of starts) {
    text += pdf.text.slice(from, start) + filler;
    from = start;
  }
  text += pdf.text.slice(from, table);
  text += pdf.text
    .slice(table)
    .replaceAll(/^(\d{10}) (\d{5}) n/gmu, (_, offset: string, generation: string) => `${String(moved(Number(offset))).padStart(10, '0')} ${generation} n`)
    .replace(/startxref\n\d+/u, `startxref\n${String(moved(table))}`);
  return latin1Bytes(text);
};
// Three graphics states the copy copies, each written after `filler`.
const fillerBeforeStates = (filler: string): Uint8Array =>
  fillerBeforeHeaders(
    '/Contents 4 0 R/Resources<</ExtGState<</G0 5 0 R/G1 6 0 R/G2 7 0 R>>>>',
    [{ number: 4, body: streamBody('', contents) }, ...[5, 6, 7].map(number => ({ number, body: '<</CA 0.5>>' }))],
    [5, 6, 7],
    filler,
  );
// A form XObject the copy copies, written after `filler`.
const fillerBeforeForm = (filler: string): Uint8Array =>
  fillerBeforeHeaders(
    '/Contents 4 0 R/Resources<</XObject<</X 5 0 R>>>>',
    [
      { number: 4, body: streamBody('', contents) },
      { number: 5, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 1 1]', '0 0 1 1 re f') },
    ],
    [5],
    filler,
  );
// An object written after `filler` that the copy reaches as a resource category map and as a property list, with a font reached between the two, whose parse takes its place in a cache that keeps one object.
const fillerBeforeTwoRoles = (filler: string): Uint8Array =>
  fillerBeforeHeaders(
    '/Contents 4 0 R/Resources<</ExtGState 7 0 R/Font<</F 8 0 R>>/Properties<</P 7 0 R>>>>',
    [
      { number: 4, body: streamBody('', contents) },
      { number: 7, body: '<</G<</CA 0.5>>>>' },
      { number: 8, body: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>' },
    ],
    [7],
    filler,
  );
const spaceFiller = ' '.repeat(10_000);
const commentFiller = `%${'c'.repeat(9998)}\n`;
// A page whose content stream's Length is held in an object of its own, with its Contents written by `page`.
const indirectLengthContents = (page: string): Uint8Array =>
  makePdf(page, [
    { number: 4, body: `<</Length 6 0 R>>\nstream\n${contents}\nendstream` },
    { number: 6, body: String(contents.length) },
  ]);
// A page whose Contents is an array of one reference held in an object stream beside `members` objects the page never reaches.
const packedContents = (members: number): Uint8Array =>
  buildPdf([
    {
      xref: 'stream',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
        { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1/MediaBox[0 0 140 100]>>' },
        { number: 3, body: '<</Type/Page/Parent 2 0 R/Contents 9 0 R>>' },
        { number: 4, body: streamBody('', contents) },
      ],
      objectStreams: [
        {
          number: 8,
          encoding: 'flate',
          members: [{ number: 9, body: '[4 0 R]' }, ...Array.from({ length: members }, (_, index) => ({ number: 100 + index, body: '[1 2 3]' }))],
        },
      ],
      trailer: '/Root 1 0 R',
    },
  ]).bytes;
// A page whose Contents is an array of one reference held in an object of its own, written with `spaces` spaces inside it.
const indirectContents = (spaces: number): Uint8Array =>
  makePdf('/Contents 9 0 R', [
    { number: 4, body: streamBody('', contents) },
    { number: 9, body: `[4 0 R${' '.repeat(spaces)}]` },
  ]);
// A page whose content stream says it is 1 byte long and holds `lines` lines of 13 bytes before its endstream, with its Contents written by `page`.
const wrongLengthContents = (page: string, lines: number): Uint8Array =>
  makePdf(page, [{ number: 4, body: `<</Length 1>>\nstream\n${'0 0 1 1 re f\n'.repeat(lines)}endstream` }]);
// A form XObject holding `data`, which the copy keeps as a view and never parses.
const formWithData = (data: string): Uint8Array =>
  makePdf('/Contents 4 0 R/Resources<</XObject<</X 5 0 R>>>>', [
    { number: 4, body: streamBody('', contents) },
    { number: 5, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 1 1]', data) },
  ]);
// A direct dictionary whose Type is `type`, which the copy leaves behind when the type is document structure.
const directProperty = (type: string): Uint8Array =>
  makePdf(`/Contents 4 0 R/Resources<</Properties<</P<</Type/${type}>>>>>>`, [{ number: 4, body: streamBody('', contents) }]);
// A form XObject whose Subtype and PatternType are references to objects the catalog lists; reading the PatternType between two reads of the Subtype takes its place in a cache that keeps one object.
const subtypeAndPatternType = (values: number): Uint8Array =>
  makePdf(
    '/Contents 4 0 R/Resources<</XObject<</X 5 0 R>>>>',
    [
      { number: 4, body: streamBody('', contents) },
      { number: 5, body: streamBody('/Type/XObject/Subtype 9 0 R/PatternType 10 0 R/BBox[0 0 1 1]', '') },
      { number: 9, body: pad(values) },
      { number: 10, body: '[2]' },
    ],
    '/Extra 9 0 R/Extra2 10 0 R',
  );
// A direct font dictionary whose Subtype is a reference to an object of `values` integers that the catalog lists, which the copy reads to find the font's name entry and never copies.
const directFontSubtype = (values: number): Uint8Array =>
  makePdf(
    '/Contents 4 0 R/Resources<</Font<</F<</Subtype 9 0 R/BaseFont/ABCDEF+Body>>>>>>',
    [
      { number: 4, body: streamBody('', contents) },
      { number: 9, body: pad(values) },
    ],
    '/Extra 9 0 R',
  );

describe('placePage counts every read of an object it does not copy', () => {
  it('counts each read through a reference whose object the copy leaves behind, and refuses within the first past the cap', () => {
    const [small, large] = [typedByAnnotations(1), typedByAnnotations(5000)];
    const { outcomes, charged, counted } = growth(small, large);
    expect([outcomes, counted, charged > 3 * 5000]).toStrictEqual([['placed', 'placed'], charged, true]);
    const caps = capsOf(small, 4096);
    const [fits, refused] = [probe(small, caps), probe(large, caps)];
    expect([fits.outcome, refused.outcome]).toStrictEqual(['placed', 'ResourceLimitError max-structure-bytes']);
    // One annotation costs a third of the growth; the call stops before it has read the first in full.
    expect(refused.charge - fits.charge).toBeLessThan(charged / 3);
  });

  it('counts an indirect Length of a copied stream', () => {
    const [small, large] = [indirectLength(1), indirectLength(20_000)];
    const { outcomes, charged, counted } = growth(small, large);
    expect([outcomes, counted, charged >= 19_999]).toStrictEqual([['placed', 'placed'], charged, true]);
    const caps = capsOf(small, 4096);
    expect([probe(small, caps).outcome, probe(large, caps).outcome]).toStrictEqual(['placed', 'ResourceLimitError max-structure-bytes']);
  });

  it('counts decoding the object stream that holds a copied object', () => {
    const [small, large] = [packedGraphicsState(1), packedGraphicsState(5000)];
    const { outcomes, charged, counted } = growth(small, large);
    expect([outcomes, counted, charged > 5000 * 7]).toStrictEqual([['placed', 'placed'], charged, true]);
    const caps = capsOf(small, 4096);
    expect([probe(small, caps).outcome, probe(large, caps).outcome]).toStrictEqual(['placed', 'ResourceLimitError max-structure-bytes']);
  });

  it('counts a read through a reference once when the walk then leaves the dictionary behind', () => {
    const { outcomes, charged, counted } = growth(severedAfterLookThrough(1), severedAfterLookThrough(20_000));
    expect([outcomes, counted, charged > 20_000]).toStrictEqual([['placed', 'placed'], charged, true]);
  });

  it.each([
    ['the default cache', {}],
    ['no cache', { parsedObjectCacheBytes: 0 }],
  ])('counts every read of a Subtype held in document structure with %s', (_, load: LoadOptions) => {
    const { outcomes, charged, counted } = growth(subtypeThroughStructure(1), subtypeThroughStructure(20_000), load);
    expect([outcomes, counted, charged > 20_000]).toStrictEqual([['placed', 'placed'], charged, true]);
  });

  it('counts the bytes around the value of each object it copies', () => {
    const [small, large] = [paddedObjects(1), paddedObjects(20_000)];
    const { outcomes, charged, counted } = growth(small, large);
    expect([outcomes, counted, charged > 3 * 20_000]).toStrictEqual([['placed', 'placed'], charged, true]);
    const caps = capsOf(small, 4096);
    expect([probe(small, caps).outcome, probe(large, caps).outcome]).toStrictEqual(['placed', 'ResourceLimitError max-structure-bytes']);
  });

  it.each([
    ['three copied dictionaries', fillerBeforeStates, 3],
    ['a copied stream', fillerBeforeForm, 1],
  ] as const)('counts white space and comments between the cross-reference offset and the header of %s', (_, make, objects) => {
    const bare = make('');
    const filler = objects * 10_000;
    for (const padded of [make(spaceFiller), make(commentFiller)]) {
      const { outcomes, charged, counted } = growth(bare, padded);
      expect([outcomes, charged, counted]).toStrictEqual([['placed', 'placed'], filler, filler]);
    }
    expect([probe(make(spaceFiller), capsOf(bare, filler)).outcome, probe(make(spaceFiller), capsOf(bare, filler - 1)).outcome]).toStrictEqual([
      'placed',
      'ResourceLimitError max-structure-bytes',
    ]);
  });

  it.each([
    ['the default cache', {}, 1],
    ['no cache', { parsedObjectCacheBytes: 0 }, 2],
  ] as const)('counts the filler before an object reached under two roles once for each parse, with %s', (_, load, parses) => {
    const [bare, padded] = [fillerBeforeTwoRoles(''), fillerBeforeTwoRoles(spaceFiller)];
    const filler = parses * 10_000;
    const { outcomes, charged, counted } = growth(bare, padded, load);
    expect([outcomes, charged, counted]).toStrictEqual([['placed', 'placed'], filler, filler]);
    expect([probe(padded, capsOf(bare, filler, load), load).outcome, probe(padded, capsOf(bare, filler - 1, load), load).outcome]).toStrictEqual([
      'placed',
      'ResourceLimitError max-structure-bytes',
    ]);
  });

  it('counts the read of an indirect Contents array, which the copy does not copy, and refuses one byte past it', () => {
    const [small, large] = [indirectContents(1), indirectContents(10_000)];
    expect(growth(small, large)).toStrictEqual({ outcomes: ['placed', 'placed'], charged: 9999, counted: 9999 });
    expect([probe(large, capsOf(small, 9999)).outcome, probe(large, capsOf(small, 9998)).outcome]).toStrictEqual([
      'placed',
      'ResourceLimitError max-structure-bytes',
    ]);
  });

  it('counts the indirect Length of a content stream the same whether Contents is a reference or an array of one', () => {
    // The reference is padded to the length of the array, so that both pages cost the same to parse.
    const [direct, array] = ['/Contents 4 0 R ', '/Contents[4 0 R]'].map(page => probe(indirectLengthContents(page)));
    expect([direct?.outcome, direct?.structureBytes]).toStrictEqual([array?.outcome, array?.structureBytes]);
  });

  it('counts the object stream that holds an indirect Contents array once', () => {
    const { outcomes, charged, counted } = growth(packedContents(1), packedContents(2000));
    expect([outcomes, counted, charged > 2000 * 7]).toStrictEqual([['placed', 'placed'], charged, true]);
  });

  it('counts the search for the end of a content stream whose Length is wrong only against maxProcessedBytes, whether Contents is a reference or an array of one', () => {
    // The reference is padded to the length of the array, so that both pages cost the same to parse.
    const forms = ['/Contents 4 0 R ', '/Contents[4 0 R]'];
    const [near, far] = [100, 2000].map(lines => forms.map(page => probe(wrongLengthContents(page, lines))));
    const counted = near?.[1]?.structureBytes ?? 0;
    expect([...(near ?? []), ...(far ?? [])].map(({ outcome, structureBytes }) => [outcome, structureBytes])).toStrictEqual(
      Array.from({ length: 4 }, () => ['placed', counted]),
    );
    // The keyword is in the last block of each file, so the search for it reads to the end of the file, and its charge grows by what the file grows, for either form.
    const grown = forms.map((_, form) => (far?.[form]?.charge ?? 0) - (near?.[form]?.charge ?? 0));
    const fileGrown = wrongLengthContents(forms[1] ?? '', 2000).length - wrongLengthContents(forms[1] ?? '', 100).length;
    expect(grown).toStrictEqual([fileGrown, fileGrown]);
    expect(
      forms.map(page => [counted, counted - 1].map(maxStructureBytes => probe(wrongLengthContents(page, 2000), { maxStructureBytes }).outcome)),
    ).toStrictEqual(forms.map(() => ['placed', 'ResourceLimitError max-structure-bytes']));
  });

  it('counts none of the data of a copied stream, which the copy does not parse', () => {
    const [short, long] = [probe(formWithData('0 0 1 1 re f')), probe(formWithData('0 0 1 1 re f\n'.repeat(1000)))];
    expect([short.outcome, long.outcome, long.structureBytes - short.structureBytes]).toStrictEqual(['placed', 'placed', 0]);
  });

  it('counts the visit of a direct dictionary it leaves behind as document structure', () => {
    // The two names have the same length, so the files cost the same to parse; only the visit of the dictionary left behind counts.
    const [left, copied] = [probe(directProperty('Annot')), probe(directProperty('Xnnot'))];
    expect([left.outcome, copied.outcome, left.structureBytes - copied.structureBytes]).toStrictEqual(['placed', 'placed', 128]);
  });

  it("counts each read of a stream's Subtype through a reference with no cache", () => {
    const { outcomes, charged, counted } = growth(subtypeAndPatternType(1), subtypeAndPatternType(20_000), { parsedObjectCacheBytes: 0 });
    // Two parses of the 20,000 integers, each charged at least 128 bytes per value.
    expect([outcomes, counted, charged > 2 * 128 * 20_000]).toStrictEqual([['placed', 'placed'], charged, true]);
  });

  it('counts reading the Subtype of a direct font dictionary through a reference', () => {
    const { outcomes, charged, counted } = growth(directFontSubtype(1), directFontSubtype(20_000));
    expect([outcomes, counted, charged > 128 * 20_000]).toStrictEqual([['placed', 'placed'], charged, true]);
  });

  it("counts listing the document's fonts when the target is the source", () => {
    const { outcomes, charged, counted } = growth(fontListingSource(1), fontListingSource(20_000), {}, true);
    expect([outcomes, counted, charged > 20_000]).toStrictEqual([['placed', 'placed'], charged, true]);
  });

  it('reads the catalog no more often for a layer name and an output intent, whose text the catalog Version decodes', () => {
    const neither = versionedGrowth('', '');
    expect(neither.outcomes).toStrictEqual(['placed', 'placed']);
    expect([versionedGrowth('/L 5 0 R', ''), versionedGrowth('', '6 0 R')]).toStrictEqual([neither, neither]);
  });

  it('counts a placement inside a capped walkPaints callback once against that cap', () => {
    const bytes = makePdf('/Contents 4 0 R/Resources<</ExtGState<</G 5 0 R>>>>', [
      { number: 4, body: streamBody('', contents) },
      { number: 5, body: '<</CA 0.5>>' },
    ]);
    // The source places a page from the walk's first paint, and the walk stops there.
    const walkAndPlace = (cap?: number, options: PlacePageOptions = {}): Probe => {
      const document = loadDocument(bytes);
      return withScope([document], operationBudgets(unlimited), () => {
        const meter = currentMeter();
        let structureBytes = -1;
        const outcome = refusal(() => {
          let form: PdfForm | undefined;
          walkPaints(
            document,
            0,
            () => {
              form = placePage(createDocument(), document, 0, options);
              return 'stop';
            },
            cap === undefined ? {} : { maxProcessedBytes: cap },
          );
          if (form === undefined) {
            throw new Error('the walk found no paint');
          }
          ({ structureBytes } = form.placement);
          return form;
        });
        return { outcome, structureBytes, charge: meter.used };
      });
    };
    const { charge, structureBytes } = walkAndPlace();
    expect([
      walkAndPlace(charge),
      walkAndPlace(charge - 1).outcome,
      walkAndPlace(charge, { maxStructureBytes: structureBytes }).outcome,
      walkAndPlace(charge, { maxStructureBytes: structureBytes - 1 }).outcome,
    ]).toStrictEqual([
      { outcome: 'placed', structureBytes, charge },
      'ResourceLimitError max-processed-bytes',
      'placed',
      'ResourceLimitError max-structure-bytes',
    ]);
  });

  it("defaults maxStructureBytes to the source's maxProcessedBytes", () => {
    const bytes = sourceWithIntents(500, '20 0 R');
    const { structureBytes } = probe(bytes);
    // The scope lends the call more than the source's own limit, so only maxStructureBytes can refuse.
    expect([
      probe(bytes, {}, { maxProcessedBytes: structureBytes }).outcome,
      probe(bytes, {}, { maxProcessedBytes: structureBytes - 1 }).outcome,
    ]).toStrictEqual(['placed', 'ResourceLimitError max-structure-bytes']);
  });
});

// `holders` entries of a resource category, each naming the array of `members` through object 7. Every spelling a placement reads has a twin of the same length that it does not.
const sharing = (category: string, entry: string, member: string, holders: number, members: number): Uint8Array =>
  makePdf(`/Resources<</${category}<<${Array.from({ length: holders }, (_, index) => `/R${String(index)} ${entry}`).join('')}>>>>`, [
    { number: 7, body: `[${`${member} `.repeat(members)}]` },
    { number: 8, body: '<</Type/Font/Subtype/CIDFontType0/BaseFont/AAAAAA+F>>' },
  ]);

// `count` objects from 100 on, the category dictionary that names them /F100 on, and a content stream that gives each of those names to an operator.
const numbered = (count: number, body: string): ReadonlyArray<TestObject> => Array.from({ length: count }, (_, index) => ({ number: 100 + index, body }));
const listing = (count: number): string => `<<${Array.from({ length: count }, (_, index) => `/F${String(100 + index)} ${String(100 + index)} 0 R`).join('')}>>`;
const using = (count: number, operator: string): string =>
  streamBody('', Array.from({ length: count }, (_, index) => `/F${String(100 + index)} ${operator}`).join(' '));
// Sources whose text a placement reports: the identifier of one output intent `count` times over, of `count` intents that share one object, the subtype they share, the name `count` groups share and the intent name they share.
const sharedGroups = (count: number, body: string, shared: string): Uint8Array =>
  makePdf(
    `/Resources<</Properties${listing(count)}>>`,
    [{ number: 7, body: shared }, ...numbered(count, body)],
    `/OCProperties<</OCGs${intentList(count)}/D<<>>>>`,
  );
const sharedTexts: ReadonlyArray<readonly [string, number, (count: number, text: string) => Uint8Array]> = [
  ['an output intent', 2, (count, text) => makePdf('', [outputIntent(7, text)], `/OutputIntents[${'7 0 R '.repeat(count)}]`)],
  [
    'an output condition identifier',
    2,
    (count, text) =>
      makePdf(
        '',
        [{ number: 7, body: `(${text})` }, ...numbered(count, '<</S/GTS_PDFX/OutputConditionIdentifier 7 0 R>>')],
        `/OutputIntents${intentList(count)}`,
      ),
  ],
  [
    'an output intent subtype',
    2,
    (count, text) =>
      makePdf('', [{ number: 7, body: `/${text}` }, ...numbered(count, '<</S 7 0 R/OutputConditionIdentifier(C)>>')], `/OutputIntents${intentList(count)}`),
  ],
  ['a group name', 1, (count, text) => sharedGroups(count, '<</Type/OCG/Name 7 0 R>>', `(${text})`)],
  ['a group intent', 1, (count, text) => sharedGroups(count, '<</Type/OCG/Name(A)/Intent[/View 7 0 R]>>', `/${text}`)],
];

describe('placePage reports text many objects share', () => {
  // Parsing charges each byte of an object the copy leaves out, and decoding charges each byte of a string or name once more.
  it.each(sharedTexts)('charges the bytes of %s once however often it is named', (_, charges, source) => {
    const counted = (count: number): number => probe(source(count, 'x'.repeat(1100))).structureBytes - probe(source(count, 'x'.repeat(100))).structureBytes;
    expect([counted(1), counted(9)]).toStrictEqual([1000 * charges, 1000 * charges]);
  });

  it('reports each output intent an array lists again with its text', () => {
    const source = makePdf(
      '',
      [outputIntent(7, 'FOGRA39'), outputIntent(8, 'FOGRA51'), { number: 9, body: '<</S/GTS_PDFX>>' }],
      '/OutputIntents[7 0 R 8 0 R 9 0 R 7 0 R]',
    );
    expect(placeFresh(source).placement.outputIntents).toStrictEqual(
      ['FOGRA39', 'FOGRA51', 'FOGRA39'].map(outputConditionIdentifier => ({ subtype: 'GTS_PDFX', outputConditionIdentifier })),
    );
  });

  // ISO 32000-1:2008, Table 28: the catalog Version holds only when it is later than the header's, so one that cannot be read leaves the header's, here the 2.0 that reads UTF-8 text strings.
  it('decodes a layer name and an output condition identifier by the header version when the catalog Version cannot be read', () => {
    const bytes = makePdf(
      '/Resources<</Properties<</L 5 0 R>>>>/Contents 4 0 R',
      [
        { number: 4, body: streamBody('', `/OC /L BDC ${contents} EMC`) },
        { number: 5, body: '<</Type/OCG/Name<EFBBBFC3A9>>>' },
        { number: 6, body: '<</S/GTS_PDFX/OutputConditionIdentifier<EFBBBFC3A9>>>' },
        { number: 7, body: '<</Type' },
      ],
      '/Version 7 0 R/OCProperties<</OCGs[5 0 R]/D<<>>>>/OutputIntents[6 0 R]',
    );
    bytes.set(latin1Bytes('%PDF-2.0'));
    const { optionalContent, outputIntents } = placeFresh(bytes).placement;
    expect([optionalContent.groups.map(group => group.name), outputIntents]).toStrictEqual([['é'], [{ subtype: 'GTS_PDFX', outputConditionIdentifier: 'é' }]]);
  });
});

describe('placePage reads an array many resources share', () => {
  it.each([
    ['BM', 'ExtGState', '<</BM 7 0 R>>', '<</XM 7 0 R>>', '/Normal'],
    ['a DeviceN names array', 'ColorSpace', '[/DeviceN 7 0 R/DeviceCMYK null]', '[/DeviceX 7 0 R/DeviceCMYK null]', '/Gold'],
    [
      'DescendantFonts',
      'Font',
      '<</Type/Font/Subtype/Type0/BaseFont/F/DescendantFonts 7 0 R>>',
      '<</Type/Font/Subtype/Type0/BaseFont/F/DescendantFontX 7 0 R>>',
      '8 0 R',
    ],
  ])('charges each item of %s once however many entries name the array', (_, category, entry, twin, member) => {
    const charged = (holders: number, members: number): number =>
      probe(sharing(category, entry, member, holders, members)).charge - probe(sharing(category, twin, member, holders, members)).charge;
    expect([charged(1, 40), charged(9, 40), charged(9, 100)]).toStrictEqual([128 * 40, 128 * 40, 128 * 100]);
  });

  it('gives the fonts that share an array of descendant fonts one subset tag', () => {
    const source = loadDocument(
      makePdf('/Resources<</Font<</A 5 0 R/B 6 0 R>>>>', [
        { number: 5, body: '<</Type/Font/Subtype/Type0/BaseFont/AAAAAA+F/DescendantFonts 7 0 R>>' },
        { number: 6, body: '<</Type/Font/Subtype/Type0/BaseFont/BBBBBB+F/DescendantFonts 7 0 R>>' },
        { number: 7, body: '[8 0 R 9 0 R]' },
        { number: 8, body: '<</Type/Font/Subtype/CIDFontType0/BaseFont/CCCCCC+F>>' },
        { number: 9, body: '<</Type/Font/Subtype/CIDFontType0/BaseFont/DDDDDD+F>>' },
      ]),
    );
    const saved = drawn(source)
      .save()
      .chunks.map(chunk => latin1Text(chunk))
      .join('');
    const names = Array.from(saved.matchAll(/\/BaseFont\/(\w+\+F)/gu), ([, name]) => name);
    expect([names.length, new Set(names).size]).toStrictEqual([4, 1]);
  });
});

// The number of channels two renderings of one size differ in.
const differing = (left: Uint8ClampedArray, right: Uint8ClampedArray): number =>
  left.reduce((count, value, index) => count + (value === right[index] ? 0 : 1), 0);
const glyphs = (document: LoadedDocument, options: Parameters<typeof extractText>[2] = {}) =>
  extractText(document, 0, options).glyphs.map(glyph => [glyph.text, ...glyph.origin, glyph.visible]);

// A page whose `content` can select a White separation, in groups A and B, for a placement that selects B.
const spotSource = (content: string): LoadedDocument =>
  loadDocument(
    makePdf(
      '/Contents 4 0 R/Resources<</Properties<</A 20 0 R/B 21 0 R>>/ColorSpace<</SW 30 0 R>>>>',
      [
        { number: 4, body: streamBody('', content) },
        { number: 20, body: '<</Type/OCG/Name(A)>>' },
        { number: 21, body: '<</Type/OCG/Name(B)>>' },
        { number: 30, body: '[/Separation/White/DeviceCMYK<</FunctionType 2/Domain[0 1]/C0[0 0 0 0]/C1[0 0 0 0.1]/N 1>>]' },
      ],
      '/OCProperties<</OCGs[20 0 R 21 0 R]>>',
    ),
  );
const colorants = (content: string): Array<string> =>
  placePage(createDocument(), spotSource(content), 0, { optionalContent: { on: [pdfReference(21, 0)] } }).placement.colorants.map(name => latin1Text(name));

// The groups a placement that selects group 20 reports it keeps.
const keptOfA = (document: LoadedDocument) =>
  placePage(createDocument(), document, 0, { optionalContent: { on: [pdfReference(20, 0)] } }).placement.optionalContent.kept;

// The value `path` leads to from the Resources of the form that places a page, references read through but for the last, and the keys of the dictionary there.
const at = (placed: LoadedDocument, path: ReadonlyArray<string>): PdfDirectObject | undefined =>
  path.reduce<PdfDirectObject | undefined>((holder, name) => dictionaryOf(get(placed, holder))?.get(key(name)), formEntry(placed, 'Resources'));
const keysAt = (placed: LoadedDocument, path: ReadonlyArray<string>): Array<string> =>
  Array.from(dictionaryOf(get(placed, at(placed, path)))?.entries() ?? [], ([name]) => latin1Text(name));

const formBox = '/Type/XObject/Subtype/Form/BBox[0 0 9 9]';
const names = (count: number, name: (index: number) => string): string => Array.from({ length: count }, (_, index) => `/${name(index)} 8 0 R `).join('');
// A page drawing `forms` forms whose Resources name one Font dictionary of `entries` entries, /K100 on; each form selects /K130 and then /K110, or /K111 for the second form and so on.
const sharedFonts = (forms: number, entries: number): Uint8Array =>
  makePdf(`/Contents 4 0 R/Resources<</XObject${listing(forms)}>>`, [
    { number: 4, body: using(forms, 'Do') },
    { number: 7, body: `<<${names(entries, index => `K${String(100 + index)}`)}>>` },
    { number: 8, body: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>' },
    ...Array.from({ length: forms }, (_, index) => ({
      number: 100 + index,
      body: streamBody(`${formBox}/Resources<</Font 7 0 R>>`, `/K130 1 Tf /K${String(110 + index)} 1 Tf 0 0 9 9 re f`),
    })),
  ]);
// A page drawing `forms` forms that each draw a form through one XObject dictionary, in which `taken` names a placement would give a form it filters are taken.
const sharedXObjects = (forms: number, taken: number): Uint8Array =>
  makePdf(`/Contents 4 0 R/Resources<</XObject${listing(forms)}>>`, [
    { number: 4, body: using(forms, 'Do') },
    { number: 7, body: `<</Fm 8 0 R ${names(taken, index => `PWLAYER${String(index)}`)}>>` },
    { number: 8, body: streamBody(`${formBox}/Resources<<>>`, '0 0 9 9 re f') },
    ...numbered(forms, streamBody(`${formBox}/Resources<</XObject 7 0 R>>`, '/Fm Do')),
  ]);
// A page selecting `fonts` Type 3 fonts that name one CharProcs dictionary of `procedures` procedures.
const sharedProcedures = (fonts: number, procedures: number): Uint8Array =>
  makePdf(`/Contents 4 0 R/Resources<</Font${listing(fonts)}>>`, [
    { number: 4, body: using(fonts, '1 Tf') },
    { number: 7, body: `<<${names(procedures, index => `P${String(index)}`)}>>` },
    { number: 8, body: streamBody('', '0 0 d0') },
    ...numbered(
      fonts,
      '<</Type/Font/Subtype/Type3/FontBBox[0 0 1 1]/FontMatrix[1 0 0 1 0 0]/Encoding<<>>/FirstChar 0/LastChar 0/Widths[0]/Resources<<>>/CharProcs 7 0 R>>',
    ),
  ]);

// A page drawing `count` forms that read its resources, having no Resources of their own or naming the page's.
const formsOnPageResources = (count: number, own: string): Uint8Array =>
  makePdf('/Contents 4 0 R/Resources 7 0 R', [
    { number: 4, body: using(count, 'Do') },
    { number: 7, body: `<</XObject${listing(count)}>>` },
    ...numbered(count, streamBody(`${formBox}${own}`, '0 0 9 9 re f')),
  ]);
// A page painting `count` tiling patterns, which are copied unfiltered, that name one resource dictionary holding a property list they do not use.
const patternsOnOneDictionary = (count: number): Uint8Array =>
  makePdf(`/Contents 4 0 R/Resources<</Pattern${listing(count)}>>`, [
    { number: 4, body: using(count, 'scn') },
    { number: 7, body: '<</Font<</Kept 8 0 R>>/Properties<</Dropped<</MCID 0>>>>>>' },
    { number: 8, body: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>' },
    ...numbered(count, streamBody('/PatternType 1/PaintType 1/TilingType 1/BBox[0 0 9 9]/XStep 9/YStep 9/Resources 7 0 R', '0 0 5 5 re f')),
  ]);

// A Type 3 font written directly, whose Resources, given or holding a property list its procedure does not use, change as they are pruned.
const directFont = (resources = '<</Properties<</Dropped<</MCID 0>>>>>>', glyph = 9): string =>
  `<</Type/Font/Subtype/Type3/FontBBox[0 0 1 1]/FontMatrix[1 0 0 1 0 0]/Encoding<<>>/FirstChar 0/LastChar 0/Widths[0]/CharProcs<</P ${String(glyph)} 0 R>>/Resources ${resources}>>`;
const procedure: TestObject = { number: 9, body: streamBody('', '0 0 d0') };
// A page selecting `count` names of one graphics state of `entries` other entries that holds such a font.
const namesOfOneState = (count: number, entries: number): Uint8Array =>
  makePdf(`/Contents 4 0 R/Resources<</ExtGState<<${Array.from({ length: count }, (_, index) => `/F${String(100 + index)} 7 0 R`).join('')}>>>>`, [
    { number: 4, body: using(count, 'gs') },
    { number: 7, body: `<</Font[${directFont()} 1]${names(entries, index => `E${String(100 + index)}`)}>>` },
    { number: 8, body: 'null' },
    procedure,
  ]);
// A tiling pattern, which is copied unfiltered.
const tiling = (resources: string, content: string): string =>
  streamBody(`/PatternType 1/PaintType 1/TilingType 1/BBox[0 0 9 9]/XStep 9/YStep 9/Resources<<${resources}>>`, content);
// A page painting `patterns` tiling patterns whose Resources name one Font dictionary of `entries` entries besides nine such fonts, /T100 on, each pattern selecting one of its own.
const patternsOnOneFontDictionary = (patterns: number, entries: number): Uint8Array =>
  makePdf(`/Contents 4 0 R/Resources<</Pattern${listing(patterns)}>>`, [
    { number: 4, body: using(patterns, 'scn') },
    {
      number: 7,
      body: `<<${Array.from({ length: 9 }, (_, index) => `/T${String(100 + index)}${directFont()}`).join('')}${names(entries, index => `K${String(100 + index)}`)}>>`,
    },
    { number: 8, body: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>' },
    procedure,
    ...Array.from({ length: patterns }, (_, index) => ({ number: 100 + index, body: tiling('/Font 7 0 R', `/T${String(100 + index)} 1 Tf`) })),
  ]);
// A page drawing `forms` forms that each draw one of their own through one XObject dictionary of `entries` entries besides those, /D200 on, and name a graphics state they lack, so that their copies keep that dictionary whole.
const formsOnOneXObjectDictionary = (forms: number, entries: number): Uint8Array =>
  makePdf(`/Contents 4 0 R/Resources<</XObject${listing(forms)}>>`, [
    { number: 4, body: using(forms, 'Do') },
    {
      number: 7,
      body: `<<${Array.from({ length: 9 }, (_, index) => `/D${String(200 + index)} ${String(200 + index)} 0 R`).join('')}${names(entries, index => `K${String(100 + index)}`)}>>`,
    },
    { number: 8, body: streamBody(`${formBox}/Resources<<>>`, '0 0 1 1 re f') },
    ...Array.from({ length: forms }, (_, index) => ({
      number: 100 + index,
      body: streamBody(`${formBox}/Resources<</XObject 7 0 R>>`, `/Missing gs /D${String(200 + index)} Do`),
    })),
    ...Array.from({ length: 9 }, (_, index) => ({ number: 200 + index, body: streamBody(`${formBox}/Resources<<>>`, `0 0 9 ${String(1 + index)} re f`) })),
  ]);

describe('placePage with an optional content selection', () => {
  // Groups A, B, C and D, the default configuration turning B off. The page fills red, draws an image in a White separation and shows text in A, fills blue and a Gold separation and draws an image whose own OC entry names B in B, fills green and shows text in C, and fills grey outside any optional content; D is listed in Properties but no content names it.
  const LAYERED = makePdf(
    '/Contents 4 0 R/Resources 5 0 R',
    [
      {
        number: 4,
        body: streamBody(
          '',
          [
            '/OC /A BDC 1 0 0 rg 10 10 30 20 re f q 10 0 0 10 10 40 cm /ImW Do Q BT /F 10 Tf 60 88 Td (Gone) Tj ET EMC',
            '/OC /B BDC 0 0 1 rg 50 10 20 40 re f /SG cs 1 scn 75 60 10 10 re f q 20 0 0 10 100 10 cm /Im Do Q EMC',
            '/OC /C BDC 0 1 0 rg 80 30 20 20 re f BT /F 10 Tf 10 88 Td (Kept) Tj ET EMC',
            '0.5 g 5 70 20 10 re f',
          ].join('\n'),
        ),
      },
      {
        number: 5,
        body: '<</Properties<</A 20 0 R/B 21 0 R/C 22 0 R/D 23 0 R>>/ColorSpace<</SG 31 0 R>>/XObject<</Im 32 0 R/ImW 34 0 R>>/Font<</F 33 0 R>>>>',
      },
      { number: 20, body: '<</Type/OCG/Name(A)>>' },
      { number: 21, body: '<</Type/OCG/Name(B)>>' },
      { number: 22, body: '<</Type/OCG/Name(C)>>' },
      { number: 23, body: '<</Type/OCG/Name(D)>>' },
      { number: 30, body: '[/Separation/White/DeviceCMYK<</FunctionType 2/Domain[0 1]/C0[0 0 0 0]/C1[0 0 0 0.1]/N 1>>]' },
      { number: 31, body: '[/Separation/Gold/DeviceCMYK<</FunctionType 2/Domain[0 1]/C0[0 0 0 0]/C1[0 0.2 0.9 0.1]/N 1>>]' },
      {
        number: 32,
        body: streamBody(
          '/Type/XObject/Subtype/Image/Width 2/Height 1/ColorSpace/DeviceRGB/BitsPerComponent 8/OC 21 0 R/Filter/ASCIIHexDecode',
          'ff00ff00ffff>',
        ),
      },
      { number: 33, body: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>' },
      { number: 34, body: streamBody('/Type/XObject/Subtype/Image/Width 1/Height 1/ColorSpace 30 0 R/BitsPerComponent 8/Filter/ASCIIHexDecode', 'ff>') },
    ],
    '/OCProperties<</OCGs[20 0 R 21 0 R 22 0 R 23 0 R]/D<</OFF[21 0 R]>>>>',
  );
  // Listed in an order other than the catalog's, with D, which no content names.
  const SELECTION = { on: [pdfReference(22, 0), pdfReference(21, 0), pdfReference(23, 0)] };
  const SIZE = { kind: 'fit', width: 140, height: 100 } as const;

  it('draws what the source draws under the selection, as artwork with no optional content', () => {
    const source = loadDocument(LAYERED);
    const target = createDocument();
    const form = placePage(target, source, 0, { optionalContent: SELECTION });
    target.addPage({ mediaBox: pageBox }).draw(content => {
      content.form(form, [...identity]);
    });
    const placed = loadDocument(target.save().chunks);
    const drawnPixels = renderPage(placed, 0, { size: SIZE }).rgba;
    expect([
      differing(drawnPixels, renderPage(source, 0, { size: SIZE, optionalContent: SELECTION }).rgba),
      differing(drawnPixels, renderPage(source, 0, { size: SIZE }).rgba) > 0,
      placed.catalog().has(key('OCProperties')),
      form.placement.optionalContent,
      form.placement.colorants.map(name => latin1Text(name)),
    ]).toStrictEqual([0, true, false, { groups: [], hidden: 0, kept: [pdfReference(21, 0), pdfReference(22, 0)], alternateConfigurations: 0 }, ['Gold']]);
    // Text in a hidden group stays as invisible text, which extraction finds.
    expect(glyphs(placed).map(([text, , , visible]) => [text, visible])).toStrictEqual([
      ...['G', 'o', 'n', 'e'].map(text => [text, false]),
      ...['K', 'e', 'p', 't'].map(text => [text, true]),
    ]);
    expect(glyphs(placed)).toStrictEqual(glyphs(source, { optionalContent: SELECTION }));
  });

  it('reports a spot colour set in hidden content, which still applies to what follows, and leaves out one in a hidden group that keeps nothing', () => {
    expect([
      colorants('/OC /A BDC /SW cs 1 scn 0 0 5 5 re f EMC /OC /B BDC 10 0 5 5 re f EMC'),
      colorants('/OC /A BDC q /SW cs 1 scn 0 0 5 5 re f Q EMC /OC /B BDC 10 0 5 5 re f EMC'),
    ]).toStrictEqual([['White'], []]);
  });

  it('leaves the source unchanged and the copies a later merge placement reuses', () => {
    const source = loadDocument(LAYERED);
    const saved = (): Array<number> => source.save().chunks.flatMap(chunk => [...chunk]);
    const before = saved();
    const target = createDocument();
    const selected = placePage(target, source, 0, { optionalContent: SELECTION });
    const merged = placePage(target, source, 0);
    target.addPage({ mediaBox: pageBox }).draw(content => {
      content.form(selected, [...identity]);
      content.form(merged, [...identity]);
    });
    const placed = loadDocument(target.save().chunks);
    const image = (index: number): PdfDictionaryEntries | undefined => {
      const form = forms(placed)[index];
      const resources = form?.kind === 'stream' ? dictionaryOf(get(placed, form.dictionary.get(key('Resources')))) : undefined;
      const xObjects = dictionaryOf(get(placed, resources?.get(key('XObject'))));
      const drawn = get(placed, xObjects?.get(key('Im')));
      return drawn?.kind === 'stream' ? drawn.dictionary : undefined;
    };
    expect([image(0)?.has(key('OC')), image(1)?.has(key('OC')), merged.placement.optionalContent.kept]).toStrictEqual([false, true, []]);
    expect(saved()).toStrictEqual(before);
  });

  // Two content streams, marked content opened in the first and closed in the second, drawing a form with its own Resources outside any optional content, in C and in A; the form fills in B and outside any optional content, and the page fills outside any too. `wrap` puts each fill outside any optional content under X, which the selection leaves off.
  const twoStreams = (wrap: (content: string) => string = content => content) =>
    makePdf(
      '/Contents[4 0 R 6 0 R]/Resources<</Properties<</A 20 0 R/B 21 0 R/C 22 0 R/X 24 0 R>>/XObject<</Fm 50 0 R>>>>',
      [
        { number: 4, body: streamBody('', `q 1 0 0 1 10 10 cm /Fm Do Q /OC /C BDC q 1 0 0 1 40 40 cm /Fm Do Q`) },
        { number: 6, body: streamBody('', `EMC /OC /A BDC q 1 0 0 1 80 10 cm /Fm Do Q EMC ${wrap('0.5 g 100 60 10 10 re f')}`) },
        { number: 20, body: '<</Type/OCG/Name(A)>>' },
        { number: 21, body: '<</Type/OCG/Name(B)>>' },
        { number: 22, body: '<</Type/OCG/Name(C)>>' },
        { number: 24, body: '<</Type/OCG/Name(X)>>' },
        {
          number: 50,
          body: streamBody(
            '/Type/XObject/Subtype/Form/BBox[0 0 30 30]/Resources<</Properties<</B 21 0 R/X 24 0 R>>>>',
            `/OC /B BDC 0 0 1 rg 0 0 10 10 re f EMC ${wrap('0 g 12 0 10 10 re f')}`,
          ),
        },
      ],
      '/OCProperties<</OCGs[20 0 R 21 0 R 22 0 R 24 0 R]/D<</OFF[21 0 R]>>>>',
    );
  const placedPixels = (source: LoadedDocument, options: PlacePageOptions): Uint8ClampedArray => renderPage(drawn(source, options), 0, { size: SIZE }).rgba;

  it('draws a form and several content streams as the source draws them, and leaves out content outside any optional content under unlayered drop', () => {
    const selection = { on: [pdfReference(21, 0)] };
    const keep = placedPixels(loadDocument(twoStreams()), { optionalContent: selection });
    const drop = placedPixels(loadDocument(twoStreams()), { optionalContent: selection, unlayered: 'drop' });
    expect([
      differing(keep, renderPage(loadDocument(twoStreams()), 0, { size: SIZE, optionalContent: selection }).rgba),
      differing(drop, renderPage(loadDocument(twoStreams(content => `/OC /X BDC ${content} EMC`)), 0, { size: SIZE, optionalContent: selection }).rgba),
      differing(keep, drop) > 0,
    ]).toStrictEqual([0, 0, true]);
  });

  it('selects only its own square of two groups with the same name in different states', () => {
    const source = loadDocument(
      makePdf(
        '/Contents 4 0 R/Resources<</Properties<</S1 40 0 R/S2 41 0 R>>>>',
        [
          { number: 4, body: streamBody('', '/OC /S1 BDC 1 0 0 rg 10 10 20 20 re f EMC /OC /S2 BDC 0 0 1 rg 50 10 20 20 re f EMC') },
          { number: 40, body: '<</Type/OCG/Name(Same)>>' },
          { number: 41, body: '<</Type/OCG/Name(Same)>>' },
        ],
        '/OCProperties<</OCGs[40 0 R 41 0 R]/D<</OFF[41 0 R]>>>>',
      ),
    );
    const first = { on: [pdfReference(40, 0)] };
    const second = { on: [pdfReference(41, 0)] };
    const rendered = (selection: { on: ReadonlyArray<ReturnType<typeof pdfReference>> }) =>
      renderPage(source, 0, { size: SIZE, optionalContent: selection }).rgba;
    const placedFirst = placedPixels(source, { optionalContent: first });
    const placedSecond = placedPixels(source, { optionalContent: second });
    expect([
      differing(placedFirst, rendered(first)),
      differing(placedSecond, rendered(second)),
      differing(placedFirst, placedSecond) > 0,
      placePage(createDocument(), source, 0, { optionalContent: second }).placement.optionalContent.kept,
    ]).toStrictEqual([0, 0, true, [pdfReference(41, 0)]]);
  });

  it('keeps the selected groups named through a membership dictionary or an XObject OC entry, in the order OCGs lists them', () => {
    // Selected groups A, B, C and D, and E, F and G, which the selection leaves off: membership dictionary M1 lists A and E in OCGs, M2 names B and F only in its visibility expression, form Fm has the OC entry C and image Im the OC entry G, and no content names D.
    const source = loadDocument(
      makePdf(
        '/Contents 4 0 R/Resources<</Properties<</M1<</Type/OCMD/OCGs[20 0 R 24 0 R]>>/M2 40 0 R>>/XObject<</Fm 50 0 R/Im 51 0 R>>>>',
        [
          { number: 4, body: streamBody('', '/OC /M1 BDC 0 0 10 10 re f EMC /OC /M2 BDC 20 0 10 10 re f EMC /Fm Do q 10 0 0 10 60 0 cm /Im Do Q') },
          ...['A', 'B', 'C', 'D', 'E', 'F', 'G'].map((name, index) => ({ number: 20 + index, body: `<</Type/OCG/Name(${name})>>` })),
          { number: 40, body: '<</Type/OCMD/VE 41 0 R>>' },
          { number: 41, body: '[/Or 21 0 R [/Not 25 0 R]]' },
          { number: 50, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 140 100]/OC 22 0 R', '40 0 10 10 re f') },
          {
            number: 51,
            body: streamBody('/Type/XObject/Subtype/Image/Width 1/Height 1/ColorSpace/DeviceGray/BitsPerComponent 8/OC 26 0 R/Filter/ASCIIHexDecode', '00>'),
          },
        ],
        '/OCProperties<</OCGs[26 0 R 25 0 R 24 0 R 23 0 R 22 0 R 21 0 R 20 0 R]>>',
      ),
    );
    const selection = { on: [20, 21, 22, 23].map(number => pdfReference(number, 0)) };
    expect(placePage(createDocument(), source, 0, { optionalContent: selection }).placement.optionalContent.kept).toStrictEqual([
      pdfReference(22, 0),
      pdfReference(21, 0),
      pdfReference(20, 0),
    ]);
  });

  // A page that fills in membership dictionary 40, which lists A in OCGs and has the visibility expression 41, which is the first of `expressions`, objects 41 onwards.
  const sharedExpressions = (expressions: ReadonlyArray<string>): LoadedDocument =>
    loadDocument(
      makePdf(
        '/Contents 4 0 R/Resources<</Properties<</M 40 0 R>>>>',
        [
          { number: 4, body: streamBody('', '/OC /M BDC 0 0 10 10 re f EMC') },
          { number: 20, body: '<</Type/OCG/Name(A)>>' },
          { number: 40, body: '<</Type/OCMD/OCGs 20 0 R/VE 41 0 R>>' },
          ...expressions.map((body, index) => ({ number: 41 + index, body })),
        ],
        '/OCProperties<</OCGs[20 0 R]>>',
      ),
    );

  it('reads a visibility expression whose arrays share their parts or lead back to themselves once for each object', () => {
    // Expressions 41 to 64 each name the next twice and 65 names A, which 2^24 walks of every path would take; expression 41 of the second page names A and itself.
    const chain = [...Array.from({ length: 24 }, (_, index) => `[/Or ${String(42 + index)} 0 R ${String(42 + index)} 0 R]`), '[/Or 20 0 R]'];
    expect([keptOfA(sharedExpressions(chain)), keptOfA(sharedExpressions(['[/Or 20 0 R 41 0 R 41 0 R]']))]).toStrictEqual([
      [pdfReference(20, 0)],
      [pdfReference(20, 0)],
    ]);
  });

  const refused = (options: unknown): string => {
    try {
      // @ts-expect-error -- a caller without type checking can pass any value.
      placePage(createDocument(), loadDocument(LAYERED), 0, options);
      return 'placed';
    } catch (error: unknown) {
      return error instanceof InvalidArgumentError ? 'InvalidArgumentError' : String(error);
    }
  };

  it('refuses unlayered without a selection, the inspector strings and a malformed selection, before anything is copied', () => {
    const reference = pdfReference(21, 0);
    expect(
      [
        { unlayered: 'drop' },
        { optionalContent: 'merge', unlayered: 'keep' },
        { optionalContent: { on: [reference] }, unlayered: 'none' },
        { optionalContent: 'default' },
        { optionalContent: 'print' },
        { optionalContent: 'ignore' },
        { optionalContent: 1 },
        { optionalContent: { on: reference } },
        { optionalContent: { on: [pdfName('B')] } },
        { optionalContent: { on: [{ kind: 'reference', objectNumber: 21, generation: 65_536 }] } },
        { optionalContent: { on: [{ kind: 'reference', objectNumber: 21, generation: 65_535 }] } },
        { optionalContent: { on: [{ kind: 'reference', objectNumber: 0, generation: 0 }] } },
        { optionalContent: { on: Array.from({ length: 1_000_001 }, () => reference) } },
        { optionalContent: { on: Array.from({ length: 1_000_000 }, () => reference) } },
        { optionalContent: { on: [reference] }, maxOperations: -1 },
        { maxContentBytes: 0.5 },
      ].map(refused),
    ).toStrictEqual([
      'InvalidArgumentError',
      'InvalidArgumentError',
      'InvalidArgumentError',
      'InvalidArgumentError',
      'InvalidArgumentError',
      'InvalidArgumentError',
      'InvalidArgumentError',
      'InvalidArgumentError',
      'InvalidArgumentError',
      'InvalidArgumentError',
      'placed',
      'InvalidArgumentError',
      'InvalidArgumentError',
      'placed',
      'InvalidArgumentError',
      'InvalidArgumentError',
    ]);
  });

  // A page whose Resources, object 5, define GS0, a constant alpha of 0.5, and image Im, and whose `content` draws form Fm, whose Resources name object 5, form Fn, which has none, or form G, whose own Resources name only Fm; Fm and Fn each fill in A under GS0 and draw Im in A, and fill in B, for a placement that selects A.
  const sharedResources = (content: string): LoadedDocument => {
    const drawing = '/OC /A BDC /GS0 gs 1 0 0 rg 0 0 10 10 re f q 10 0 0 10 20 0 cm /Im Do Q EMC /OC /B BDC 0 0 1 rg 0 20 10 10 re f EMC';
    return loadDocument(
      makePdf(
        '/Contents 4 0 R/Resources 5 0 R',
        [
          { number: 4, body: streamBody('', content) },
          { number: 5, body: '<</Properties<</A 20 0 R/B 21 0 R>>/ExtGState<</GS0<</ca 0.5>>>>/XObject<</Fm 30 0 R/Fn 31 0 R/G 32 0 R/Im 33 0 R>>>>' },
          { number: 20, body: '<</Type/OCG/Name(A)>>' },
          { number: 21, body: '<</Type/OCG/Name(B)>>' },
          { number: 30, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 140 100]/Resources 5 0 R', drawing) },
          { number: 31, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 140 100]', drawing) },
          { number: 32, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 140 100]/Resources<</XObject<</Fm 30 0 R>>>>', 'q 1 0 0 1 40 40 cm /Fm Do Q') },
          {
            number: 33,
            body: streamBody('/Type/XObject/Subtype/Image/Width 1/Height 1/ColorSpace/DeviceRGB/BitsPerComponent 8/Filter/ASCIIHexDecode', '00ff00>'),
          },
        ],
        '/OCProperties<</OCGs[20 0 R 21 0 R]>>',
      ),
    );
  };

  it("draws a form whose Resources are the page's, and one without Resources, with the page's resources wherever it is drawn", () => {
    const selection = { on: [pdfReference(20, 0)] };
    const compared = (content: string): [number, boolean] => {
      const source = sharedResources(content);
      const placed = placedPixels(source, { optionalContent: selection });
      return [
        differing(placed, renderPage(source, 0, { size: SIZE, optionalContent: selection }).rgba),
        differing(placed, renderPage(source, 0, { size: SIZE, optionalContent: { on: [] } }).rgba) > 0,
      ];
    };
    expect([compared('/Fm Do'), compared('/Fn Do'), compared('/G Do')]).toStrictEqual([
      [0, true],
      [0, true],
      [0, true],
    ]);
  });

  it('refuses a page whose own dictionary has an OC entry', () => {
    const source = loadDocument(
      makePdf(
        '/Contents 4 0 R/OC 20 0 R',
        [
          { number: 4, body: streamBody('', contents) },
          { number: 20, body: '<</Type/OCG/Name(A)>>' },
        ],
        '/OCProperties<</OCGs[20 0 R]/D<<>>>>',
      ),
    );
    const place = (): PdfForm => placePage(createDocument(), source, 0, { optionalContent: { on: [] } });
    expect(place).toThrow(UnsupportedFeatureError);
    expect(place).toThrow(expect.objectContaining({ reason: 'optional-content' }));
  });

  it('writes no group for a soft-mask group copied unfiltered whose Resources list one it never names', () => {
    // The soft mask's group is reached through an indirect graphics state, and its Properties list A, which its content does not name.
    const source = loadDocument(
      makePdf(
        '/Contents 4 0 R/Resources<</ExtGState<</GS 60 0 R>>/Properties<</B 21 0 R>>>>',
        [
          { number: 4, body: streamBody('', '/OC /B BDC /GS gs 0 0 1 rg 10 10 100 80 re f EMC') },
          { number: 20, body: '<</Type/OCG/Name(A)>>' },
          { number: 21, body: '<</Type/OCG/Name(B)>>' },
          { number: 60, body: '<</Type/ExtGState/SMask<</S/Luminosity/G 61 0 R>>>>' },
          {
            number: 61,
            body: streamBody(
              '/Type/XObject/Subtype/Form/BBox[0 0 140 100]/Group<</S/Transparency/CS/DeviceGray>>/Resources<</Properties<</Unused 20 0 R>>>>',
              '1 g 0 0 70 100 re f',
            ),
          },
        ],
        '/OCProperties<</OCGs[20 0 R 21 0 R]/D<</OFF[21 0 R]>>>>',
      ),
    );
    const selection = { on: [pdfReference(21, 0)] };
    const saved = (options: PlacePageOptions): string => {
      const target = createDocument();
      const form = placePage(target, source, 0, options);
      target.addPage({ mediaBox: pageBox }).draw(content => {
        content.form(form, [...identity]);
      });
      return target
        .save()
        .chunks.map(chunk => latin1Text(chunk))
        .join('');
    };
    expect([
      differing(placedPixels(source, { optionalContent: selection }), renderPage(source, 0, { size: SIZE, optionalContent: selection }).rgba),
      saved({ optionalContent: selection }).includes('OCG'),
      saved({}).includes('OCG'),
    ]).toStrictEqual([0, false, true]);
  });

  it('counts the operations and content bytes of a form at every draw, placing at each limit and refusing one past it', () => {
    // Three draws of a form whose four operations and 27 bytes are read at every draw, beside the page's three operations and 20 bytes and the 13 bytes each renamed Do writes: 15 operations and 140 bytes.
    const source = loadDocument(
      makePdf(
        '/Contents 4 0 R/Resources<</XObject<</Fm 50 0 R>>>>',
        [
          { number: 4, body: streamBody('', '/Fm Do /Fm Do /Fm Do') },
          { number: 20, body: '<</Type/OCG/Name(A)>>' },
          { number: 50, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 10 10]/Resources<</Properties<</A 20 0 R>>>>', '/OC /A BDC 0 0 1 1 re f EMC') },
        ],
        '/OCProperties<</OCGs[20 0 R]/D<</OFF[20 0 R]>>>>',
      ),
    );
    const outcome = (limits: Pick<PlacePageOptions, 'maxOperations' | 'maxContentBytes'>): string => {
      try {
        placePage(createDocument(), source, 0, { optionalContent: { on: [pdfReference(20, 0)] }, ...limits });
        return 'placed';
      } catch (error: unknown) {
        return error instanceof ResourceLimitError ? error.reason : String(error);
      }
    };
    expect([
      outcome({ maxOperations: 15 }),
      outcome({ maxOperations: 14 }),
      outcome({ maxContentBytes: 140 }),
      outcome({ maxContentBytes: 139 }),
    ]).toStrictEqual(['placed', 'max-operations', 'placed', 'max-content-bytes']);
  });

  const NOTHING = { optionalContent: { on: [] } } as const;
  // What one more entry in the dictionary that `holders` resources share adds to the charge of a placement.
  const perEntry = (source: (holders: number, entries: number) => Uint8Array, holders: number): number =>
    (probe(source(holders, 90), NOTHING).charge - probe(source(holders, 40), NOTHING).charge) / 50;

  it.each([1, 9])('charges reading each entry of a Font dictionary that the Resources of %i forms name once', forms => {
    // Each entry takes 12 bytes, its name and value are parsed, its value is copied, and it is read as the Resources are pruned.
    expect(perEntry(sharedFonts, forms)).toBe(12 + 4 * 128);
  });

  it('charges each procedure of a CharProcs dictionary for each Type 3 font that names it', () => {
    expect(perEntry(sharedProcedures, 5) - perEntry(sharedProcedures, 1)).toBe(4 * 128);
  });

  it.each([
    ['name taken in an XObject dictionary once however many forms draw through it', sharedXObjects],
    ['entry of a graphics state copied for the font in it once however many names give it', namesOfOneState],
    ['entry of a Font dictionary copied for the fonts in it once however many patterns name it', patternsOnOneFontDictionary],
    ['entry of an XObject dictionary copied for the forms drawn through it once however many forms name it', formsOnOneXObjectDictionary],
  ])('charges each %s', (_, source) => {
    expect(perEntry(source, 9)).toBe(perEntry(source, 1));
  });

  // Annex C, Table C.1: a file can hold a name past 127 bytes, which is read and copied as it is.
  it('keeps the resources a selection leaves in use under names of 127 and of 128 bytes', () => {
    const [longest, longer, unused] = ['L'.repeat(127), 'M'.repeat(128), 'U'.repeat(128)];
    const source = makePdf(`/Contents 4 0 R/Resources<</ColorSpace<</${unused}/DeviceGray/${longer}/DeviceGray/${longest}/DeviceGray>>>>`, [
      { number: 4, body: streamBody('', `/${longest} cs 1 sc 0 0 1 1 re f /${longer} cs 1 sc 0 0 1 1 re f`) },
    ]);
    expect(keysAt(drawn(loadDocument(source), NOTHING), ['ColorSpace'])).toStrictEqual([longer, longest]);
  });

  it('writes a Font dictionary that several patterns name once, with each font in it that one of them changes', () => {
    const placed = drawn(loadDocument(patternsOnOneFontDictionary(3, 1)), NOTHING);
    const categories = keysAt(placed, ['Pattern']).map(name => at(placed, ['Pattern', name, 'Resources', 'Font']));
    const [first] = categories;
    expect([first?.kind, categories]).toStrictEqual(['reference', [first, first, first]]);
    const fonts = ['Pattern', 'F100', 'Resources', 'Font'];
    const listed = Array.from({ length: 9 }, (_, index) => `T${String(100 + index)}`);
    // T103 on are selected by no pattern, so they keep what they hold.
    expect([keysAt(placed, fonts), listed.map(name => keysAt(placed, [...fonts, name, 'Resources']).length)]).toStrictEqual([
      [...listed, 'K100'],
      [0, 0, 0, 1, 1, 1, 1, 1, 1],
    ]);
  });

  it('writes an XObject dictionary that several forms keep whole once, with the forms each of them draws', () => {
    const placed = drawn(loadDocument(formsOnOneXObjectDictionary(3, 1)), NOTHING);
    const categories = keysAt(placed, ['XObject']).map(name => at(placed, ['XObject', name, 'Resources', 'XObject']));
    const [first] = categories;
    expect([first?.kind, categories]).toStrictEqual(['reference', [first, first, first]]);
    const drawnBy = (name: string): string => {
      const form = at(placed, ['XObject', name]);
      return form?.kind === 'reference' ? latin1Text(placed.decodeStream(form).data) : '';
    };
    const [named = ''] = keysAt(placed, ['XObject']);
    const forms = ['XObject', named, 'Resources', 'XObject'];
    const added = keysAt(placed, forms).filter(name => name.startsWith('PWLAYER'));
    expect([keysAt(placed, forms).length, added, keysAt(placed, ['XObject']).map(drawnBy)]).toStrictEqual([
      13,
      ['PWLAYER0', 'PWLAYER1', 'PWLAYER2'],
      ['PWLAYER0', 'PWLAYER1', 'PWLAYER2'].map(name => `/Missing gs /${name} Do`),
    ]);
  });

  it('writes a Font dictionary that the Resources of a font in it name once, though it then holds itself', () => {
    // The pattern selects A, whose procedure selects B through the same dictionary.
    const placed = drawn(
      loadDocument(
        makePdf('/Contents 4 0 R/Resources<</Pattern<</P 6 0 R>>>>', [
          { number: 4, body: streamBody('', '/P scn') },
          { number: 6, body: tiling('/Font 7 0 R', '/A 1 Tf') },
          { number: 7, body: `<</A${directFont('<</Font 7 0 R>>', 10)}/B${directFont()}>>` },
          { number: 10, body: streamBody('', '0 0 d0 /B 1 Tf') },
          procedure,
        ]),
      ),
      NOTHING,
    );
    const fonts = ['Pattern', 'P', 'Resources', 'Font'];
    const inner = [...fonts, 'A', 'Resources', 'Font'];
    expect([at(placed, fonts)?.kind, at(placed, inner)]).toStrictEqual(['reference', at(placed, fonts)]);
    expect([keysAt(placed, inner), keysAt(placed, [...inner, 'B', 'Resources'])]).toStrictEqual([['A', 'B'], []]);
  });

  it.each(['/P scn /Q scn', '/Q scn /P scn'])('counts the nesting of a font in a Font dictionary where each pattern holds it, painting %s', content => {
    // P holds K at the third level of its Resources and Q through a font of its own, whose Resources nest three levels deeper, which puts the colour space array of K ten levels deep.
    const source = makePdf('/Contents 4 0 R/Resources<</Pattern<</P 5 0 R/Q 6 0 R>>>>', [
      { number: 4, body: streamBody('', content) },
      { number: 5, body: tiling('/Font 7 0 R', '/K 1 Tf') },
      { number: 6, body: tiling(`/Font<</T${directFont('<</Font 7 0 R>>', 10)}>>`, '/T 1 Tf') },
      { number: 7, body: `<</K${directFont('<</ColorSpace<</C[/Indexed/DeviceRGB 0<000000>]>>/Properties<</Dropped<</MCID 0>>>>>>')}>>` },
      { number: 10, body: streamBody('', '0 0 d0 /K 1 Tf') },
      procedure,
    ]);
    const place = (maxNesting: number) => () => placePage(createDocument(), loadDocument(source, { maxNesting }), 0, NOTHING);
    expect(place(10)).not.toThrow();
    expect(place(9)).toThrow(ResourceLimitError);
    expect(place(9)).toThrow(expect.objectContaining({ reason: 'max-nesting' }));
  });

  it.each([
    ['forms without Resources', formsOnPageResources(3, ''), 'XObject', ['XObject'], ['PWLAYER0', 'PWLAYER1', 'PWLAYER2']],
    ["forms that name the page's Resources", formsOnPageResources(3, '/Resources 7 0 R'), 'XObject', ['XObject'], ['PWLAYER0', 'PWLAYER1', 'PWLAYER2']],
    ['tiling patterns that name one dictionary', patternsOnOneDictionary(3), 'Pattern', ['Font'], ['Kept']],
  ])('writes the resources that %s share as one object', (_, bytes, category, categories, names) => {
    const placed = drawn(loadDocument(bytes), NOTHING);
    const holders = keysAt(placed, [category]);
    const resources = holders.map(name => at(placed, [category, name, 'Resources']));
    const [first] = resources;
    expect([first?.kind, holders.length, resources]).toStrictEqual(['reference', 3, [first, first, first]]);
    const shared = [category, holders[0] ?? '', 'Resources'];
    expect([keysAt(placed, shared), keysAt(placed, [...shared, ...categories])]).toStrictEqual([categories, names]);
  });

  it.each([
    ['a graphics state that several names give', namesOfOneState(3, 2), ['ExtGState'], []],
    [
      'a graphics state that several shading patterns name',
      makePdf(`/Contents 4 0 R/Resources<</Pattern${listing(3)}>>`, [
        { number: 4, body: using(3, 'scn') },
        { number: 7, body: `<</Font[${directFont()} 1]>>` },
        procedure,
        ...numbered(3, '<</PatternType 2/Shading<<>>/ExtGState 7 0 R>>'),
      ]),
      ['Pattern'],
      ['ExtGState'],
    ],
    [
      'a Font array that several graphics states name',
      makePdf(`/Contents 4 0 R/Resources<</ExtGState${listing(3)}>>`, [
        { number: 4, body: using(3, 'gs') },
        { number: 7, body: `[${directFont()} 1]` },
        procedure,
        ...numbered(3, '<</Font 7 0 R>>'),
      ]),
      ['ExtGState'],
      ['Font'],
    ],
  ])('writes %s as one object when the font in it changes', (_, bytes, category, path) => {
    const placed = drawn(loadDocument(bytes), NOTHING);
    const values = keysAt(placed, category).map(name => at(placed, [...category, name, ...path]));
    const [first] = values;
    const saved = Array.from(placed.save().chunks, chunk => latin1Text(chunk)).join('');
    expect([first?.kind, values, saved.split('/CharProcs').length - 1, saved.includes('Dropped')]).toStrictEqual([
      'reference',
      [first, first, first],
      1,
      false,
    ]);
  });

  it('copies an image that the content or a tiling pattern draws without its alternate images, whose groups the selection does not read', () => {
    // Group 21, off, holds the alternate of both images that is the default for printing.
    const image = '/Type/XObject/Subtype/Image/Width 1/Height 1/ColorSpace/DeviceGray/BitsPerComponent 8/Filter/ASCIIHexDecode';
    const alternates = '/Alternates[<</Image 9 0 R/DefaultForPrinting true/OC 21 0 R>>]';
    const source = loadDocument(
      makePdf(
        '/Contents 4 0 R/Resources<</XObject<</Im 7 0 R>>/Pattern<</P 6 0 R>>>>',
        [
          { number: 4, body: streamBody('', '/Im Do /P scn') },
          {
            number: 6,
            body: streamBody('/PatternType 1/PaintType 1/TilingType 1/BBox[0 0 9 9]/XStep 9/YStep 9/Resources<</XObject<</In 8 0 R>>>>', '/In Do'),
          },
          { number: 7, body: streamBody(`${image}${alternates}`, '40>') },
          { number: 8, body: streamBody(`${image}${alternates}`, '40>') },
          { number: 9, body: streamBody(image, '80>') },
          { number: 21, body: '<</Type/OCG/Name(Off)>>' },
        ],
        '/OCProperties<</OCGs[21 0 R]/D<<>>>>',
      ),
    );
    const placed = drawn(source, NOTHING);
    const merged = drawn(source);
    const paths = [
      ['XObject', 'Im'],
      ['Pattern', 'P', 'Resources', 'XObject', 'In'],
    ];
    const has = (document: LoadedDocument): Array<boolean> => paths.map(path => at(document, [...path, 'Alternates']) !== undefined);
    const saved = Array.from(placed.save().chunks, chunk => latin1Text(chunk)).join('');
    expect([has(placed), has(merged), saved.includes('/OCG')]).toStrictEqual([[false, false], [true, true], false]);
    expect(paths.map(path => at(placed, [...path, 'Width']))).toStrictEqual([pdfInteger(1), pdfInteger(1)]);
  });

  // ISO 32000-1:2008, 8.9.5.4: where the OC entry of an image hides it, the first alternate whose own OC entry shows it is drawn, and one without an OC entry never is. The image is grey 0x40 and images 8 and 9 are 0x80 and 0xC0; group 21 is selected and 20 is not.
  it.each<[string, { oc: string; alternates: string; eight?: string; content?: string }, number, Array<number>]>([
    ['the visible alternate of a hidden image', { oc: '/OC 20 0 R', alternates: '<</Image 8 0 R/OC 21 0 R>>' }, 0x80, [21]],
    [
      'the first visible alternate, past a hidden one and one without a group',
      {
        oc: '/OC 20 0 R',
        alternates: '<</Image 8 0 R/OC 20 0 R>><</Image 8 0 R/DefaultForPrinting true>><</Image 9 0 R/OC 21 0 R>><</Image 8 0 R/OC 21 0 R>>',
      },
      0xc0,
      [21],
    ],
    ['the image where it is visible', { oc: '/OC 21 0 R', alternates: '<</Image 8 0 R/OC 21 0 R>>' }, 0x40, [21]],
    ['nothing where no alternate names a visible group', { oc: '/OC 20 0 R', alternates: '<</Image 8 0 R>><</Image 9 0 R/OC 20 0 R>>' }, 0xff, []],
    ['nothing where the alternate itself is hidden', { oc: '/OC 20 0 R', alternates: '<</Image 8 0 R/OC 21 0 R>>', eight: '/OC 20 0 R' }, 0xff, [21]],
    ['nothing in hidden content', { oc: '/OC 20 0 R', alternates: '<</Image 8 0 R/OC 21 0 R>>', content: '/OC /Off BDC /Im Do EMC' }, 0xff, []],
    [
      'an alternate without the entries that could hide or replace it',
      { oc: '/OC 20 0 R', alternates: '<</Image 8 0 R/OC 21 0 R>>', eight: '/OC 21 0 R/Alternates[<</Image 9 0 R>>]' },
      0x80,
      [21],
    ],
  ])('draws %s', (_, { oc, alternates, eight = '', content = '/Im Do' }, sample, kept) => {
    const image = '/Type/XObject/Subtype/Image/Width 1/Height 1/ColorSpace/DeviceGray/BitsPerComponent 8/Filter/ASCIIHexDecode';
    const source = loadDocument(
      makePdf(
        '/Contents 4 0 R/Resources<</XObject<</Im 7 0 R/PWLAYER0 9 0 R>>/Properties<</Off 20 0 R>>>>',
        [
          { number: 4, body: streamBody('', content) },
          { number: 7, body: streamBody(`${image}${oc}/Alternates[${alternates}]`, '40>') },
          { number: 8, body: streamBody(`${image}${eight}`, '80>') },
          { number: 9, body: streamBody(image, 'C0>') },
          ...[20, 21].map(number => ({ number, body: `<</Type/OCG/Name(${String(number)})>>` })),
        ],
        '/OCProperties<</OCGs[20 0 R 21 0 R]/D<<>>>>',
      ),
    );
    const target = createDocument();
    const form = placePage(target, source, 0, { optionalContent: { on: [pdfReference(21, 0)] } });
    target.addPage({ mediaBox: pageBox }).draw(builder => {
      builder.form(form, [...identity]);
    });
    const placed = loadDocument(target.save().chunks);
    const written = Array.from(placed.save().chunks, chunk => latin1Text(chunk)).join('');
    expect([
      renderPage(placed, 0, { size: SIZE }).rgba[99 * 140 * 4],
      form.placement.optionalContent.kept.map(({ objectNumber }) => objectNumber),
      /\/OCG|\/OC |\/Alternates/u.test(written),
    ]).toStrictEqual([sample, kept, false]);
  });

  // Every dictionary between the page's Resources and the images is an object of its own, which both placements reach.
  it.each([
    ['selected', 'merged'],
    ['merged', 'selected'],
  ] as const)('keeps the images of a selection and of a merge apart in one target, the %s form drawn before the %s one', (...order) => {
    const image = '/Type/XObject/Subtype/Image/Width 1/Height 1/ColorSpace/DeviceGray/BitsPerComponent 8/Filter/ASCIIHexDecode';
    const alternates = '/Alternates[<</Image 9 0 R/DefaultForPrinting true>>]';
    const source = loadDocument(
      makePdf(
        '/Contents 4 0 R/Resources<</XObject 10 0 R/Pattern 11 0 R>>',
        [
          { number: 4, body: streamBody('', '/Im Do /P scn') },
          { number: 6, body: streamBody('/PatternType 1/PaintType 1/TilingType 1/BBox[0 0 9 9]/XStep 9/YStep 9/Resources 12 0 R', '/In Do') },
          { number: 7, body: streamBody(`${image}/OC 21 0 R${alternates}`, '40>') },
          { number: 8, body: streamBody(`${image}${alternates}`, '40>') },
          { number: 9, body: streamBody(image, '80>') },
          { number: 10, body: '<</Im 7 0 R>>' },
          { number: 11, body: '<</P 6 0 R>>' },
          { number: 12, body: '<</XObject 13 0 R>>' },
          { number: 13, body: '<</In 8 0 R>>' },
          { number: 21, body: '<</Type/OCG/Name(Off)>>' },
        ],
        '/OCProperties<</OCGs[21 0 R]/D<</OFF[21 0 R]>>>>',
      ),
    );
    const target = createDocument();
    const forms = {
      selected: placePage(target, source, 0, { optionalContent: { on: [pdfReference(21, 0)] } }),
      merged: placePage(target, source, 0),
    };
    for (const name of order) {
      target.addPage({ mediaBox: pageBox }).draw(content => {
        content.form(forms[name], [...identity]);
      });
    }
    const placed = loadDocument(target.save().chunks);
    const read = (page: number): Array<ReadonlyArray<boolean>> => {
      const follow = (path: ReadonlyArray<string>): PdfObject | undefined =>
        path.reduce<PdfObject | undefined>((holder, name) => get(placed, dictionaryOf(holder)?.get(key(name))), pdfDictionary(placed.page(page).resources()));
      const form = ['XObject', 'Fm1', 'Resources'];
      return [
        [...form, 'XObject', 'Im'],
        [...form, 'Pattern', 'P', 'Resources', 'XObject', 'In'],
      ].map(path => ['Width', 'OC', 'Alternates'].map(name => dictionaryOf(follow(path))?.has(key(name)) === true));
    };
    const expected = {
      selected: [
        [true, false, false],
        [true, false, false],
      ],
      merged: [
        [true, true, true],
        [true, false, true],
      ],
    };
    expect([read(0), read(1)]).toStrictEqual(order.map(name => expected[name]));
    // ISO 32000-1:2008, 8.11.3.3: the image, grey 0x40, is drawn by the selection of its group and not by the merge, whose group is off.
    // The image covers the unit square at the bottom left, in the last of 100 rows of 140 pixels.
    const sample = (page: number): number | undefined => renderPage(placed, page, { size: SIZE }).rgba[99 * 140 * 4];
    expect([sample(0), sample(1)]).toStrictEqual(order.map(name => (name === 'selected' ? 0x40 : 255)));
  });

  it('writes the Resources that fonts written directly and a tiling pattern share as one object for the fonts and in the pattern', () => {
    const fonts = Array.from({ length: 3 }, (_, index) => `/F${String(100 + index)}${directFont('7 0 R')}`).join('');
    const bytes = makePdf(`/Contents[4 0 R 5 0 R]/Resources<</Font<<${fonts}>>/Pattern<</P 6 0 R>>>>`, [
      { number: 4, body: using(3, '1 Tf') },
      { number: 5, body: streamBody('', '/P scn') },
      { number: 6, body: streamBody('/PatternType 1/PaintType 1/TilingType 1/BBox[0 0 9 9]/XStep 9/YStep 9/Resources 7 0 R', '0 0 5 5 re f') },
      { number: 7, body: '<</Font<</Kept 8 0 R>>/Properties<</Dropped<</MCID 0>>>>>>' },
      { number: 8, body: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>' },
      procedure,
    ]);
    const placed = drawn(loadDocument(bytes), NOTHING);
    const resources = keysAt(placed, ['Font']).map(name => at(placed, ['Font', name, 'Resources']));
    const [first] = resources;
    expect([first?.kind, resources]).toStrictEqual(['reference', [first, first, first]]);
    expect(
      [
        ['Font', 'F100'],
        ['Pattern', 'P'],
      ].map(holder => [keysAt(placed, [...holder, 'Resources']), keysAt(placed, [...holder, 'Resources', 'Font'])]),
    ).toStrictEqual([
      [['Font'], ['Kept']],
      [['Font'], ['Kept']],
    ]);
  });

  it('charges linear work for forms without Resources', () => {
    const [forty, eighty] = [40, 80].map(forms => probe(formsOnPageResources(forms, ''), NOTHING).charge);
    expect(eighty).toBeLessThanOrEqual(2 * (forty ?? 0));
  });

  it('keeps the entries of a shared Font dictionary that each form uses, in the order the dictionary holds them', () => {
    const placed = drawn(loadDocument(sharedFonts(2, 40)), NOTHING);
    const kept = keysAt(placed, ['XObject']).map(name => keysAt(placed, ['XObject', name, 'Resources', 'Font']));
    expect(kept).toStrictEqual([
      ['K110', 'K130'],
      ['K111', 'K130'],
    ]);
  });
});
