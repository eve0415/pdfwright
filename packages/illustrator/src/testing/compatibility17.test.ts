import type { IllustratorDocument, Item, RasterItem } from '../model/illustratorDocument.ts';
import type { ImagePlane, LoadedDocument, PdfObject } from '@pdfwright/core';

import { InvalidArgumentError, ValidationError, createImagePlaneEncoder, loadDocument, pdfName, pdfReference } from '@pdfwright/core';
import { md5 } from '@pdfwright/core/codec';
import { describe, expect, it } from 'vitest';

import { nameBasedUuidOfDigest } from '../native/nameBasedUuid.ts';
import { saveIllustratorPdf, writeIllustratorPdf } from '../writeIllustratorPdf.ts';

import { manualCheckModel, processRasterManualCheckModel } from './manualCheckModel.ts';
import { normalizeModel } from './normalizeModel.ts';
import { readIllustratorPdf } from './readIllustratorPdf.ts';

// The decoder maps every byte to one character, so string offsets equal byte offsets.
const latin1 = (bytes: Uint8Array): string => new TextDecoder('latin1').decode(bytes);
const compatibility = 'illustrator-17';

// The document with every raster plane compressed from bands of `rows` rows. One array gives one plane, as it does when the writer compresses it.
const withPlanes = (document: IllustratorDocument<Uint8Array>, rows: number): IllustratorDocument => {
  const planes = new Map<Uint8Array, ImagePlane>();
  const plane = (samples: Uint8Array, { width, height }: { readonly width: number; readonly height: number }, components: 1 | 4): ImagePlane => {
    const earlier = planes.get(samples);
    if (earlier !== undefined) {
      return earlier;
    }
    const encoder = createImagePlaneEncoder({ width, height, components });
    const band = width * components * rows;
    for (let offset = 0; offset < samples.length; offset += band) {
      encoder.push(samples.subarray(offset, offset + band));
    }
    const made = encoder.finish();
    planes.set(samples, made);
    return made;
  };
  const color = (item: RasterItem<Uint8Array>): RasterItem['color'] => {
    switch (item.color.space) {
      case 'cmyk': {
        return { space: 'cmyk', samples: plane(item.color.samples, item, 4) };
      }
      case 'gray':
      case 'process': {
        return { ...item.color, samples: plane(item.color.samples, item, 1) };
      }
      default: {
        return item.color.samples === undefined ? { space: 'spot', spot: item.color.spot } : { ...item.color, samples: plane(item.color.samples, item, 1) };
      }
    }
  };
  const compressed = (item: Item<Uint8Array>): Item => {
    switch (item.kind) {
      case 'raster': {
        return { ...item, color: color(item), ...(item.alpha === undefined ? null : { alpha: plane(item.alpha, item, 1) }) };
      }
      case 'clipGroup':
      case 'group': {
        return { ...item, items: item.items.map(compressed) };
      }
      default: {
        return item;
      }
    }
  };
  return { ...document, layers: document.layers.map(layer => ({ ...layer, items: layer.items.map(compressed) })) };
};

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

// The references of the image objects a page's resources name.
const imageReferences = (loaded: LoadedDocument, page: number): ReadonlyArray<PdfObject> => {
  const named = loaded.page(page).resources().get(pdfName('XObject').bytes);
  const images = named?.kind === 'reference' ? loaded.get(named) : named;
  return images?.kind === 'dictionary' ? [...images.entries.entries()].map(([, value]) => value) : [];
};

describe('the native form of compatibility 17', () => {
  it.each([
    { name: 'spot plates, bleed and a hidden layer', model: manualCheckModel },
    { name: 'tints of a process swatch', model: processRasterManualCheckModel },
  ])('reads back artwork with $name', ({ model }) => {
    const document = model();
    const read = readIllustratorPdf(writeIllustratorPdf(document, { compatibility }));
    expect(read.document).toStrictEqual(normalizeModel(document));
    expect(read.skipped).toStrictEqual([]);
    expect(read.compression).toStrictEqual({ kind: 'zlib' });
    expect(read.privateKeys.slice(0, 3)).toStrictEqual(['AIMetaData', 'AIPrivateData1', 'AIPrivateData2']);
    expect(latin1(read.privateDataHeader ?? new Uint8Array())).toMatch(/^%%BoundingBox: [^\r]*\r%%HiResBoundingBox: [^\r]*\r%AI7_Thumbnail: \d+ \d+ 8\r/u);
  });

  it('names the format version and leaves out every line that newer versions add', () => {
    const { header, native } = readIllustratorPdf(writeIllustratorPdf(manualCheckModel(), { compatibility }));
    expect(header.get('%%Creator')).toBe('Adobe Illustrator(R) 17.0');
    expect(header.get('%AI5_FileFormat')).toBe('13.0');
    expect(header.get('%AI9_OpenToView')).toMatch(/^-\d+ \d+ 1 1908 1024 /u);
    expect(latin1(native)).not.toMatch(/AI17_|AI24_LargeCanvasScale|AI10_OpenToVie/u);
  });

  it('stores every one-component plate as 255 less its ink amounts, and CMYK as given, all flagged as embedded with alpha', () => {
    const document = manualCheckModel();
    const pdf = rasters(readIllustratorPdf(writeIllustratorPdf(document)).native);
    const saved = rasters(readIllustratorPdf(writeIllustratorPdf(document, { compatibility })).native);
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
    const pdf = content(writeIllustratorPdf(document));
    const saved = content(writeIllustratorPdf(document, { compatibility }));
    expect([pdf.header, saved.header]).toStrictEqual(['%PDF-1.7\n', '%PDF-1.5\n']);
    expect(saved.operators).toContain('/OC /MC4 BDC');
    expect({ ...saved, header: undefined }).toStrictEqual({ ...pdf, header: undefined });
  });

  // The rule leaves the identifier of the other form as it was: the digest of the layers' bytes, rasters included.
  it('derives the artboard identifier from the layers with each raster plane counted as the digest of its samples', () => {
    const { native } = readIllustratorPdf(writeIllustratorPdf(manualCheckModel(), { compatibility }));
    const text = latin1(native);
    const items = manualCheckModel().layers.flatMap(layer => layer.items.flatMap(item => (item.kind === 'clipGroup' ? item.items : [item])));
    const planes = items.flatMap(item => {
      if (item.kind !== 'raster') {
        return [];
      }
      const { width, height, color, alpha } = item;
      if (alpha === undefined) {
        throw new Error('missing alpha');
      }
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

  it('is written only when asked for: naming the other form writes what naming none does', () => {
    const document = processRasterManualCheckModel();
    const standard = writeIllustratorPdf(document);
    expect(writeIllustratorPdf(document, { compatibility: 'pdf' })).toStrictEqual(standard);
    expect(readIllustratorPdf(standard).compression.kind).toBe('zstandard');
  });

  it('refuses a compression choice, which this form does not have, and an unknown compatibility', () => {
    const document = manualCheckModel();
    const compressed = () => writeIllustratorPdf(document, { compatibility, compression: 'zstandard' });
    expect(compressed).toThrow(ValidationError);
    expect(compressed).toThrow(expect.objectContaining({ illustratorReason: 'illustrator-model' }));
    // @ts-expect-error -- The type names the two forms.
    const unknown = () => writeIllustratorPdf(document, { compatibility: 'illustrator-18' });
    expect(unknown).toThrow(expect.objectContaining({ illustratorReason: 'illustrator-model' }));
  });

  // Bands of 7 rows end inside neither raster's height alike: one holds 64 rows and the other 1.
  it.each([1, 7, 1000])('writes the same file from planes pushed %i rows at a time as from arrays', rows => {
    const document = processRasterManualCheckModel();
    const banded = withPlanes(document, rows);
    const saved = saveIllustratorPdf(banded, { compatibility });
    expect(saved.toBytes()).toStrictEqual(writeIllustratorPdf(document, { compatibility }));
  });

  it('streams the saved file in chunks that share the planes, so no chunk holds the native copy', async () => {
    const saved = saveIllustratorPdf(withPlanes(processRasterManualCheckModel(), 3), { compatibility });
    const chunks: Array<Uint8Array> = [];
    for await (const chunk of saved.toStream()) {
      chunks.push(chunk);
    }
    expect(chunks).toStrictEqual([...saved.chunks]);
    expect(Math.max(...chunks.map(chunk => chunk.length))).toBeLessThan(readIllustratorPdf(saved.toBytes()).native.length / 2);
  });

  it('draws the plate and its 30 % copy from one image object', () => {
    const loaded = loadDocument(writeIllustratorPdf(processRasterManualCheckModel(), { compatibility }));
    const images = Array.from({ length: 40 }, (_, index) => loaded.get(pdfReference(index + 1, 0))).flatMap(value =>
      value.kind === 'stream' && value.dictionary.get(pdfName('Height').bytes) !== undefined
        ? [value.dictionary.get(pdfName('SMask').bytes) !== undefined]
        : [],
    );
    // Two soft masks, then the plate, the design and the ramp.
    expect(images.filter(Boolean)).toHaveLength(3);
    expect(images.filter(masked => !masked)).toHaveLength(2);
  });

  // The raster runs from the first artboard over the gap onto the second, and the native copy holds it once.
  it('writes several artboards in this form, and a raster that two of them show as one image', () => {
    const samples = Uint8Array.of(1, 2, 3, 4, 50, 60, 70, 80);
    const document: IllustratorDocument<Uint8Array> = {
      artboards: [
        { width: 100, height: 70 },
        { x: 120, y: 10, width: 60, height: 50, name: '台座' },
      ],
      layers: [
        {
          name: 'Art',
          items: [
            {
              kind: 'raster',
              width: 2,
              height: 1,
              bounds: { x: 50, y: 20, width: 100, height: 20 },
              color: { space: 'cmyk', samples },
              alpha: Uint8Array.of(200, 90),
            },
          ],
        },
      ],
      lastModified: manualCheckModel().lastModified,
    };
    const bytes = saveIllustratorPdf(withPlanes(document, 1), { compatibility }).toBytes();
    const read = readIllustratorPdf(bytes);
    expect(latin1(bytes.subarray(0, 9))).toBe('%PDF-1.5\n');
    expect(read.compression).toStrictEqual({ kind: 'zlib' });
    expect(read.header.get('%AI5_FileFormat')).toBe('13.0');
    expect(read.document).toStrictEqual(normalizeModel(document));
    expect(rasters(read.native)).toStrictEqual([{ flag: '1', kind: '0', stored: samples }]);
    const loaded = loadDocument(bytes);
    const [first, second] = [0, 1].map(index => imageReferences(loaded, index));
    expect(first).toHaveLength(1);
    expect(second).toStrictEqual(first);
  });

  it('keeps a creator the caller gives', () => {
    const { header } = readIllustratorPdf(writeIllustratorPdf(manualCheckModel(), { compatibility, creator: 'Proof maker' }));
    expect(header.get('%%Creator')).toBe('Proof maker');
    expect(() => writeIllustratorPdf(manualCheckModel(), { compatibility, creator: 'é' })).toThrow(InvalidArgumentError);
  });
});

// The decoded samples of each image object of a file, in object order.
const samplesOf = (bytes: Uint8Array) => {
  const loaded = loadDocument(bytes);
  return Array.from({ length: 40 }, (_, index) => pdfReference(index + 1, 0)).flatMap(reference => {
    const value = loaded.get(reference);
    return value.kind === 'stream' && value.dictionary.get(pdfName('Height').bytes) !== undefined ? [loaded.decodeStream(reference).data] : [];
  });
};

describe('compressed planes in the other form', () => {
  it('write the native copy that arrays write, and a page with the same samples', () => {
    const document = manualCheckModel();
    const planes = saveIllustratorPdf(withPlanes(document, 5)).toBytes();
    const arrays = writeIllustratorPdf(document);
    expect(readIllustratorPdf(planes).native).toStrictEqual(readIllustratorPdf(arrays).native);
    expect(samplesOf(planes)).toStrictEqual(samplesOf(arrays));
    expect(samplesOf(arrays).length).toBeGreaterThan(4);
  });
});
