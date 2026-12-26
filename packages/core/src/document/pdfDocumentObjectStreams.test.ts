import type { CreatedSaveOptions, PdfDocument } from './pdfDocument.ts';

import { describe, expect, it } from 'vitest';

import { compareDocuments } from '../compare/compareDocuments.ts';
import { pdfDate } from '../date/pdfDate.ts';
import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { embedFont } from '../font/embed/embedFont.ts';
import { parseOpenTypeFont } from '../font/fontFile/parseOpenTypeFont.ts';
import { extractText } from '../inspect/text/extractText.ts';
import { pt } from '../length/length.ts';
import { readMetadata } from '../metadata/readMetadata.ts';
import { PdfDictionaryEntries, pdfInteger, pdfName, pdfReference, pdfString } from '../object/pdfObject.ts';
import { operationBudgets, withBudgets } from '../operation/operation.ts';
import { serializeObject } from '../serialize/serializeObject.ts';
import { latin1Text } from '../testing/pdfBuilder.ts';
import { seededBytes } from '../testing/seededBytes.ts';
import { syntheticTrueType } from '../testing/syntheticTrueType.ts';

import { loadDocument } from './loadDocument.ts';
import { createDocument } from './pdfDocument.ts';
import { rect } from './rect.ts';
import { entry, keys, objectText, reload } from './testing/inspectSaved.ts';

const generate = { objectStreams: 'generate' } as const;
const bounds = rect(pt(0), pt(0), pt(80), pt(60));
const lastModified = pdfDate({ year: 2026, month: 5, day: 8, hour: 9, minute: 10, second: 11, offset: 'Z' });

const savedIdentifier = (document: PdfDocument, options?: CreatedSaveOptions) => {
  const id = reload(document.save(options)).structure.trailer.get(pdfName('ID').bytes);
  if (id?.kind !== 'array' || id.items.length !== 2) {
    throw new Error('the trailer has no file identifier pair');
  }
  const [initial, current] = id.items;
  if (initial?.kind !== 'string' || current?.kind !== 'string') {
    throw new Error('a file identifier is not a string');
  }
  return [initial.bytes, current.bytes] as const;
};

describe('created document object streams', () => {
  it('reads back boxes, artwork, a font subset, metadata and page-piece data at the default limits', () => {
    const document = createDocument({ info: { title: 'Print proof', modificationDate: lastModified } });
    const bytes = syntheticTrueType({
      name: 'Proof',
      glyphs: [{ advance: 500 }, { advance: 600, box: [30, 0, 480, 620] }, { advance: 410, box: [25, 0, 300, 480] }],
      characters: [
        [65, 1],
        [66, 2],
      ],
    });
    const font = embedFont(document, parseOpenTypeFont(bytes));
    const image = document.image({
      width: 2,
      height: 1,
      colorSpace: 'DeviceRGB',
      bitsPerComponent: 8,
      samples: Uint8Array.of(255, 0, 0, 0, 64, 128),
      softMask: { width: 2, height: 1, samples: Uint8Array.of(100, 250) },
    });
    const group = document.group({ bbox: bounds, isolated: true, colorSpace: 'DeviceRGB' }, content => {
      content.image(image, [20, 0, 0, 10, 8, 7]);
    });
    const page = document.addPage({
      mediaBox: bounds,
      cropBox: rect(pt(1), pt(2), pt(79), pt(58)),
      bleedBox: rect(pt(2), pt(3), pt(78), pt(57)),
      trimBox: rect(pt(3), pt(4), pt(76), pt(56)),
      artBox: rect(pt(4), pt(5), pt(75), pt(55)),
    });
    const piece = document.object(pdfString(Uint8Array.of(0, 42, 255), 'hex'));
    page.pieceInfo({ lastModified, data: { Proof: { private: piece } } });
    document.pieceInfo({ data: { Proof: { private: pdfInteger(42) } } });
    page.draw(content => {
      content.group(group, [1, 0, 0, 1, 5, 6]);
      content.text(text => {
        text.font(font, 12);
        text.matrix(1, 0, 0, 1, 10, 30);
        text.show('BA');
      });
    });

    const classic = reload(document.save());
    const generated = reload(document.save(generate));
    expect(generated.structure.lastSectionKind).toBe('stream');
    expect(compareDocuments(classic, generated).differences).toStrictEqual([]);
    expect(readMetadata(generated, { scope: 'catalog' })).toStrictEqual(readMetadata(classic, { scope: 'catalog' }));
    expect(extractText(generated, 0)).toStrictEqual(extractText(classic, 0));

    const size = classic.structure.trailer.get(pdfName('Size').bytes);
    if (size?.kind !== 'integer') {
      throw new Error('the classic trailer has no Size integer');
    }
    // Read every original object too, including streams reached through image, mask and font dictionaries.
    const allObjects = (loaded: typeof classic): Array<Uint8Array> =>
      Array.from({ length: size.value - 1 }, (_, index) => serializeObject(loaded.get(pdfReference(index + 1, 0)), { fractionDigits: 5 }));
    expect(allObjects(generated)).toStrictEqual(allObjects(classic));
  });

  it('stores hundreds of distinct pages in streams of at most 100 members', () => {
    const document = createDocument();
    const widths = Array.from({ length: 301 }, (_, index) => 50 + index);
    for (const width of widths) {
      document.addPage({ mediaBox: rect(pt(0), pt(0), pt(width), pt(60)) });
    }
    const saved = document.save(generate);
    const atLimit = loadDocument(saved.chunks, { maxObjectStreamMembers: 100 });
    expect(Array.from({ length: atLimit.pageCount }, (_, index) => atLimit.page(index).boxes().MediaBox.rect)).toStrictEqual(
      widths.map(width => [0, 0, width, 60]),
    );
    const pastLimit = (): void => {
      loadDocument(saved.chunks, { maxObjectStreamMembers: 99 });
    };
    expect(pastLimit).toThrow(ResourceLimitError);
    expect(pastLimit).toThrow(expect.objectContaining({ reason: 'max-object-stream-members' }));
  });

  it('packs the page tree and eligible values and writes a covering predicted cross-reference stream', () => {
    const document = createDocument({ info: { title: 'Structure' }, metadata: { xmp: false } });
    const length = document.object(pdfInteger(3));
    document.object({ kind: 'stream', dictionary: new PdfDictionaryEntries([[pdfName('Length').bytes, length]]), data: Uint8Array.of(65, 66, 67) });
    document.object(length);
    document.object({ kind: 'null' });
    document.object(pdfString(new Uint8Array(65_535).fill(65)));
    document.object(pdfInteger(29));
    document.addPage({ mediaBox: bounds });

    const saved = document.save(generate);
    const bytes = latin1Text(saved.toBytes());
    const loaded = reload(saved);
    expect(bytes.split('\n', 1)).toStrictEqual(['%PDF-1.7']);
    expect(loaded.structure).toMatchObject({ status: 'intact', headerVersion: '1.7', lastSectionKind: 'stream', linearized: false });
    expect([...bytes.matchAll(/^(\d+) 0 obj$/gmu)].map(match => Number(match[1]))).toStrictEqual([1, 3, 4, 5, 6, 7, 10, 11, 12]);

    const objstm = loaded.get(pdfReference(11, 0));
    expect(keys(objstm).toSorted()).toStrictEqual(['Filter', 'First', 'Length', 'N', 'Type']);
    expect(objectText(entry(loaded, objstm, 'Type'))).toBe('/ObjStm');
    expect(objectText(entry(loaded, objstm, 'N'))).toBe('3');
    const xref = loaded.get(pdfReference(12, 0));
    expect(keys(xref).toSorted()).toStrictEqual(['DecodeParms', 'Filter', 'ID', 'Info', 'Length', 'Root', 'Size', 'Type', 'W']);
    expect(objectText(entry(loaded, xref, 'Type'))).toBe('/XRef');
    expect(objectText(entry(loaded, xref, 'W'))).toBe('[1 3 2]');
    expect(objectText(entry(loaded, xref, 'Filter'))).toBe('/FlateDecode');
    expect(objectText(entry(loaded, xref, 'DecodeParms'))).toBe('<</Predictor 12/Columns 6>>');
    expect(objectText(entry(loaded, xref, 'Size'))).toBe('13');
    expect([...loaded.structure.trailer.entries()].filter(([key]) => ['Root', 'Info'].includes(latin1Text(key)))).toStrictEqual([
      [pdfName('Root').bytes, pdfReference(1, 0)],
      [pdfName('Info').bytes, pdfReference(10, 0)],
    ]);
  });

  it('returns the same bytes on the second and third saves, without spending more of the operation budget', () => {
    const document = createDocument();
    document.addPage({ mediaBox: bounds });
    const budgets = operationBudgets({ maxProcessedBytes: 1, maxImageBytes: 1 });
    const classic = withBudgets(budgets, () => document.save({ objectStreams: 'preserve' }).toBytes());
    const spent = budgets.meter.used;
    const packed = withBudgets(budgets, () => document.save(generate).toBytes());
    expect(budgets.meter.used - spent).toBeLessThanOrEqual(spent);
    expect(classic).toStrictEqual(document.save().toBytes());
    expect(loadDocument(packed).structure.lastSectionKind).toBe('stream');
    expect(document.save(generate).toBytes()).toStrictEqual(packed);
    expect(document.save(generate).toBytes()).toStrictEqual(packed);
  });

  it.each(['pack', null, false])('refuses an object stream mode of %s', mode => {
    const document = createDocument();
    const options: CreatedSaveOptions = {};
    Object.defineProperty(options, 'objectStreams', { value: mode });
    const save = (): void => {
      document.save(options);
    };
    expect(save).toThrow(InvalidArgumentError);
    expect(save).toThrow(expect.objectContaining({ reason: 'invalid-object-stream-mode' }));
  });

  it.each([null, 'generate', 1])('refuses non-object save options %s', options => {
    const document = createDocument();
    const args: Parameters<PdfDocument['save']> = [];
    Object.defineProperty(args, 0, { value: options });
    const save = (): void => {
      document.save(...args);
    };
    expect(save).toThrow(InvalidArgumentError);
    expect(save).toThrow(expect.objectContaining({ reason: 'invalid-save-options' }));
  });

  it('uses the default for omitted or undefined options and ignores unknown option keys', () => {
    const document = createDocument();
    document.addPage({ mediaBox: bounds });
    const classic = document.save({ objectStreams: 'preserve' }).toBytes();
    const packed = document.save(generate).toBytes();
    const extra: CreatedSaveOptions = {};
    Object.defineProperty(extra, 'objectstreams', { value: 'generate', enumerable: true });
    expect([document.save().toBytes(), document.save(undefined).toBytes(), document.save(extra).toBytes()]).toStrictEqual([classic, classic, classic]);
    expect(document.save({ ...extra, ...generate }).toBytes()).toStrictEqual(packed);
    expect(packed).not.toStrictEqual(classic);
  });

  it('uses the XMP or supplied identifier in both layouts and hashes the saved layout otherwise', () => {
    const info = { title: 'Proof', modificationDate: lastModified };
    const first = Uint8Array.from({ length: 16 }, (_, index) => index);
    const second = first.toReversed();
    const withoutXmp = createDocument({ info, metadata: { xmp: false } });
    const withXmp = createDocument({ info });
    const supplied = createDocument({ info, fileIdentifier: [first, second] });
    for (const document of [withoutXmp, withXmp, supplied]) {
      document.addPage({ mediaBox: bounds });
    }
    const classic = savedIdentifier(withoutXmp);
    const packed = savedIdentifier(withoutXmp, generate);
    expect(classic).toStrictEqual([classic[0], classic[0]]);
    expect(packed).toStrictEqual([packed[0], packed[0]]);
    expect(packed).not.toStrictEqual(classic);
    const [xmpId] = savedIdentifier(withXmp);
    expect([savedIdentifier(withXmp), savedIdentifier(withXmp, generate)]).toStrictEqual([
      [xmpId, xmpId],
      [xmpId, xmpId],
    ]);
    expect([savedIdentifier(supplied), savedIdentifier(supplied, generate)]).toStrictEqual([
      [first, second],
      [first, second],
    ]);
  });

  it('streams the buffered chunks and keeps views of long caller streams', async () => {
    const document = createDocument();
    const short = seededBytes(16_383, 7);
    const long = seededBytes(16_384, 8);
    const shortRef = document.object({ kind: 'stream', dictionary: new PdfDictionaryEntries(), data: short });
    const longRef = document.object({ kind: 'stream', dictionary: new PdfDictionaryEntries(), data: long });
    document.addPage({ mediaBox: bounds });
    const saved = document.save(generate);
    expect(reload(saved).structure.lastSectionKind).toBe('stream');
    const reader = saved.toStream().getReader();
    for (const chunk of saved.chunks) {
      const next = await reader.read();
      expect(next.value).toBe(chunk);
    }
    expect((await reader.read()).done).toBe(true);
    expect(saved.chunks.find(chunk => chunk.buffer === long.buffer)).toBe(long);
    short[0] = 1;
    long[0] = 2;
    const reloaded = reload(saved);
    expect(reloaded.get(shortRef)).toMatchObject({ data: seededBytes(16_383, 7) });
    expect(reloaded.get(longRef)).toMatchObject({ data: long });
  });
});
