import type { IllustratorDocument } from '../model/illustratorDocument.ts';

import { InvalidArgumentError, ValidationError, loadDocument, md5, pdfName } from '@pdfwright/core';
import { describe, expect, it } from 'vitest';

import { nameBasedUuidOfDigest } from '../native/nameBasedUuid.ts';

import { manualCheckModel, processRasterManualCheckModel } from './manualCheckModel.ts';
import { normalizeModel } from './normalizeModel.ts';
import { readIllustratorPdf } from './readIllustratorPdf.ts';
import { writeUnchecked } from './writeUnchecked.ts';

// The decoder maps every byte to one character, so string offsets equal byte offsets.
const latin1 = (bytes: Uint8Array): string => new TextDecoder('latin1').decode(bytes);
const hex = (bytes: Uint8Array): string => md5(bytes).toHex();
const compatibility = 'illustrator-17';

// Each raster's placement kind, source flag and the first colour bytes stored, in native order.
const rasters = (native: Uint8Array) =>
  Array.from(latin1(native).matchAll(/\(\) (\d) XG\r[^\r]*\r\[[^\]]*\] \d+ \d+ (\d) Xh\r[^\r]*\r%%BeginData: (\d+)\rXI\n/gu), match => {
    const start = match.index + match[0].length;
    return { flag: match[1], kind: match[2], stored: native.slice(start, start + Number(match[3]) - 3) };
  });

// The header line, page boxes and page operators of a written file.
const content = (bytes: Uint8Array) => {
  const loaded = loadDocument(bytes);
  const page = loaded.page(0);
  const pageObject = loaded.get(page.reference);
  const contents = pageObject.kind === 'dictionary' ? pageObject.entries.get(pdfName('Contents').bytes) : undefined;
  return {
    header: latin1(bytes.subarray(0, 9)),
    boxes: page.boxes(),
    operators: contents?.kind === 'reference' ? latin1(loaded.decodeStream(contents).data) : '',
  };
};

describe('the native form of compatibility 17', () => {
  it.each([
    { name: 'spot plates, bleed and a hidden layer', model: manualCheckModel },
    { name: 'tints of a process swatch', model: processRasterManualCheckModel },
  ])('reads back artwork with $name', ({ model }) => {
    const document = model();
    const read = readIllustratorPdf(writeUnchecked(document, { compatibility }));
    expect(read.document).toStrictEqual(normalizeModel(document));
    expect(read.skipped).toStrictEqual([]);
    expect(read.compression).toStrictEqual({ kind: 'zlib' });
    expect(read.privateKeys.slice(0, 3)).toStrictEqual(['AIMetaData', 'AIPrivateData1', 'AIPrivateData2']);
    expect(latin1(read.privateDataHeader ?? new Uint8Array())).toMatch(/^%%BoundingBox: [^\r]*\r%%HiResBoundingBox: [^\r]*\r%AI7_Thumbnail: \d+ \d+ 8\r/u);
  });

  it('names the format version and leaves out every line that newer versions add', () => {
    const { header, native } = readIllustratorPdf(writeUnchecked(manualCheckModel(), { compatibility }));
    expect(header.get('%%Creator')).toBe('Adobe Illustrator(R) 17.0');
    expect(header.get('%AI5_FileFormat')).toBe('13.0');
    expect(header.get('%AI9_OpenToView')).toMatch(/^-\d+ \d+ 1 1908 1024 /u);
    expect(latin1(native)).not.toMatch(/AI17_|AI24_LargeCanvasScale|AI10_OpenToVie/u);
  });

  it('stores every one-component plate as 255 less its ink amounts, and CMYK as given, all flagged as embedded with alpha', () => {
    const document = manualCheckModel();
    const pdf = rasters(readIllustratorPdf(writeUnchecked(document)).native);
    const saved = rasters(readIllustratorPdf(writeUnchecked(document, { compatibility })).native);
    expect(pdf.map(({ flag, kind }) => [flag, kind])).toStrictEqual([
      ['0', '0'],
      ['0', '0'],
      ['1', '3'],
      ['1', '3'],
    ]);
    expect(saved).toStrictEqual(
      pdf.map(({ kind, stored }) => (kind === '3' ? { flag: '1', kind: '2', stored: stored.map(ink => 255 - ink) } : { flag: '1', kind, stored })),
    );
  });

  it('writes a PDF 1.5 file whose page draws what the other form draws', () => {
    const document = processRasterManualCheckModel();
    const pdf = content(writeUnchecked(document));
    const saved = content(writeUnchecked(document, { compatibility }));
    expect([pdf.header, saved.header]).toStrictEqual(['%PDF-1.7\n', '%PDF-1.5\n']);
    expect(saved.operators).toContain('/OC /MC4 BDC');
    expect({ ...saved, header: undefined }).toStrictEqual({ ...pdf, header: undefined });
  });

  // The rule leaves the identifier of the other form as it was: the digest of the layers' bytes, rasters included.
  it('derives the artboard identifier from the layers with each raster plane counted as the digest of its samples', () => {
    const { native } = readIllustratorPdf(writeUnchecked(manualCheckModel(), { compatibility }));
    const text = latin1(native);
    const items = manualCheckModel().layers.flatMap(layer => layer.items.flatMap(item => (item.kind === 'clipGroup' ? item.items : [item])));
    const planes = items.flatMap(item => {
      if (item.kind !== 'raster') {
        return [];
      }
      const { width, height, color, alpha } = item;
      const ink = color.space === 'spot' ? new Uint8Array(width * height).fill(255) : undefined;
      const samples = ink ?? (color.space === 'cmyk' ? color.samples : new Uint8Array());
      return [{ length: samples.length + alpha.length, digests: [md5(samples), md5(alpha)] }];
    });
    const parts: Array<Uint8Array> = [];
    let at = text.indexOf('%AI5_BeginLayer\r');
    for (const { length, digests } of planes) {
      const start = text.indexOf('\rXI\n', at) + 4;
      parts.push(native.subarray(at, start), ...digests);
      at = start + length;
    }
    parts.push(native.subarray(at, text.indexOf('%%PageTrailer\r')));
    expect(planes).toHaveLength(4);
    const identifier = nameBasedUuidOfDigest('artboard', md5(Uint8Array.from(parts.flatMap(part => [...part]))));
    expect(text).toContain(`%_(${identifier}) /String (ArtboardUUID) ,\r`);
  });

  it('refuses a compression choice, which this form does not have, and an unknown compatibility', () => {
    const document = manualCheckModel();
    const compressed = () => writeUnchecked(document, { compatibility, compression: 'zstandard' });
    expect(compressed).toThrow(ValidationError);
    expect(compressed).toThrow(expect.objectContaining({ reason: 'illustrator-model' }));
    // @ts-expect-error -- The type names the two forms.
    const unknown = () => writeUnchecked(document, { compatibility: 'illustrator-18' });
    expect(unknown).toThrow(expect.objectContaining({ reason: 'illustrator-model' }));
  });

  it('keeps a creator the caller gives', () => {
    const { header } = readIllustratorPdf(writeUnchecked(manualCheckModel(), { compatibility, creator: 'Proof maker' }));
    expect(header.get('%%Creator')).toBe('Proof maker');
    expect(() => writeUnchecked(manualCheckModel(), { compatibility, creator: 'é' })).toThrow(InvalidArgumentError);
  });

  // The same digest in every runtime the suite runs in. The form has no pinned output revision while writeIllustratorPdf refuses it.
  it.each([
    { name: 'spot plates', model: manualCheckModel, digest: '99176e0076cac16addebea604f211cbb' },
    { name: 'tints of a process swatch', model: processRasterManualCheckModel, digest: '3ee7536e1d6717ab9d309cb899ad13f6' },
  ] as const satisfies Array<{ name: string; model: () => IllustratorDocument; digest: string }>)(
    'writes the same bytes for $name in every runtime',
    ({ model, digest }) => {
      expect(hex(writeUnchecked(model(), { compatibility }))).toBe(digest);
    },
  );
});
