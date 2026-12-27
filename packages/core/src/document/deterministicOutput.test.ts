import { describe, expect, it } from 'vitest';

import fograBytes from '../../../../tests/fixtures/icc/fogra28l.icc?icc-bytes';
import srgbBytes from '../../../../tests/fixtures/icc/sRGB.icm?icc-bytes';
import { convertToCmyk } from '../colorConvert/convertToCmyk.ts';
import { pdfDate } from '../date/pdfDate.ts';
import { embedFont } from '../font/embed/embedFont.ts';
import { parseOpenTypeFont } from '../font/fontFile/parseOpenTypeFont.ts';
import { md5 } from '../hash/md5.ts';
import { pt } from '../length/length.ts';
import { setMetadata } from '../metadata/setMetadata.ts';
import { comparison } from '../testing/byteComparison.ts';
import { syntheticTrueType } from '../testing/syntheticTrueType.ts';

import { rgb } from './color.ts';
import { loadDocument } from './loadDocument.ts';
import { createDocument } from './pdfDocument.ts';
import { rect } from './rect.ts';
import { createProductionPage } from './testing/productionPageFixture.ts';

const date = pdfDate({ year: 2024, month: 3, day: 2, hour: 1, minute: 4, second: 5, offset: 'Z' });
const digest = (bytes: Uint8Array): string => [...md5(bytes)].map(byte => byte.toString(16).padStart(2, '0')).join('');

const metadataBytes = (): Uint8Array => {
  const document = createDocument({ info: { title: 'Print proof', author: '山田 太郎', modificationDate: date } });
  document.addPage({ mediaBox: rect(pt(0), pt(0), pt(100), pt(100)) });
  return document.save().toBytes();
};

const conversionBytes = (): Uint8Array => {
  const created = createDocument();
  const image = created.image({ width: 2, height: 1, colorSpace: 'DeviceRGB', bitsPerComponent: 8, samples: Uint8Array.of(255, 0, 0, 0, 0, 255) });
  const group = created.group({ bbox: rect(pt(0), pt(0), pt(20), pt(20)), isolated: true, colorSpace: 'DeviceRGB' }, content => {
    content.fillColor(rgb(0.2, 0.4, 0.6));
    content.path(draw => draw.rect(0, 0, 20, 20));
    content.fill('nonzero');
  });
  const page = created.addPage({ mediaBox: rect(pt(0), pt(0), pt(100), pt(100)) });
  page.draw(content => {
    content.image(image, [20, 0, 0, 20, 10, 10]);
    content.group(group, [1, 0, 0, 1, 50, 50]);
  });
  const document = loadDocument(created.save().toBytes());
  convertToCmyk(document, {
    sourceRgbProfile: srgbBytes,
    outputProfile: fograBytes,
    outputIntent: { outputConditionIdentifier: 'FOGRA28' },
    pdfx: { trapped: 'False', metadataDate: date },
  });
  return document.save().toBytes();
};

// Two fonts that share a PostScript name and glyphs, so the second one's subset tag moves, and a composite glyph whose components join the subset.
const fontPdfs = (): readonly [Uint8Array, Uint8Array] => {
  const bytes = syntheticTrueType({
    name: 'Deterministic',
    unitsPerEm: 2048,
    glyphs: [
      { advance: 1024, box: [100, 0, 900, 1400] },
      { advance: 1229, box: [20, 0, 1200, 1434] },
      { advance: 1024, box: [100, 0, 950, 1434] },
      { advance: 1229, box: [20, 0, 1200, 1700], components: [{ glyph: 1 }, { glyph: 2, offset: [10, 20] }] },
    ],
    characters: [
      [0x41, 1],
      [0x42, 2],
      [0xc4, 3],
    ],
  });
  const created = createDocument();
  const fonts = [embedFont(created, parseOpenTypeFont(bytes)), embedFont(created, parseOpenTypeFont(bytes))];
  created.addPage({ mediaBox: rect(pt(0), pt(0), pt(100), pt(100)) }).draw(content => {
    for (const font of fonts) {
      content.text(writer => {
        writer.font(font, 12);
        writer.matrix(1, 0, 0, 1, 10, 10);
        writer.show('A\u{C4}B');
      });
    }
  });
  const loaded = loadDocument(created.save().toBytes());
  const font = embedFont(loaded, parseOpenTypeFont(bytes));
  loaded.page(0).appendContent(content => {
    content.text(writer => {
      writer.font(font, 9);
      writer.matrix(1, 0, 0, 1, 10, 50);
      writer.show('BA');
    });
  });
  return [created.save().toBytes(), loaded.save().toBytes()];
};

describe('deterministic output across runtimes', () => {
  it('pins documents with embedded fonts, created and appended', () => {
    const [created, appended] = fontPdfs();
    expect(fontPdfs()).toStrictEqual([created, appended]);
    expect([digest(created), digest(appended)]).toStrictEqual(['6d723c17ccc3e8149f458aae85c3d801', '4d88cabeb89e18c3b8a10487aa6a6b4b']);
  });

  it('pins a production page, fresh XMP, metadata edit and CMYK conversion', () => {
    const fresh = metadataBytes();
    const edited = loadDocument(fresh);
    setMetadata(edited, { title: 'Print proof revised', modificationDate: date });
    const conversion = conversionBytes();
    expect(comparison(conversionBytes(), conversion)).toStrictEqual([conversion.byteLength, -1]);
    expect([digest(createProductionPage().saved.toBytes()), digest(fresh), digest(edited.save().toBytes()), digest(conversion)]).toStrictEqual([
      '0ff11df9a2d4b3d1c5d2b533244b8fb8',
      '81c417fa8d4b03ae352c7e99b4ba6260',
      '00ff37c0ae6497b6e05b28ca38485024',
      '80a29ef6a2f75c39c7b733a3a4ffe187',
    ]);
  });
});
