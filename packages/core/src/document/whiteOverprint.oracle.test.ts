import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { readPlate, renderPlates, renderRgbPixel } from '../../../../scripts/plateOracle.ts';
import { pt } from '../length/length.ts';
import { buildPdf, streamBody } from '../testing/pdfBuilder.ts';

import { cmyk } from './color.ts';
import { loadDocument } from './loadDocument.ts';
import { createDocument } from './pdfDocument.ts';
import { rect } from './rect.ts';

const makePdf = (mode: 0 | 1): Uint8Array => {
  const document = createDocument();
  const spot = document.separation({ name: 'Spot', alternate: cmyk(0, 1, 0, 0) });
  const page = document.addPage({ mediaBox: rect(pt(0), pt(0), pt(40), pt(20)), group: { colorSpace: 'DeviceCMYK' } });
  page.draw(content => {
    content.fillColor(cmyk(1, 0, 0, 0));
    content.path(p => p.rect(0, 0, 40, 20));
    content.fill('nonzero');
    content.fillColor(spot, 1);
    content.path(p => p.rect(0, 0, 40, 10));
    content.fill('nonzero');
    content.graphicsState({ overprintFill: true, overprintMode: mode });
    content.fillColor(cmyk(0, 0, 0, 0));
    content.path(p => p.rect(10, 0, 20, 20));
    content.fill('nonzero', { acknowledgeInvisibleOverprint: mode === 1 });
  });
  return document.save().toBytes();
};

// A cyan page with a white stencil over its middle half, from x 10 to 30.
const makeStencilPdf = (mode: 0 | 1): Uint8Array => {
  const document = createDocument();
  const stencil = document.image({ width: 1, height: 1, colorSpace: 'ImageMask', bitsPerComponent: 1, samples: Uint8Array.of(0x80) });
  const page = document.addPage({ mediaBox: rect(pt(0), pt(0), pt(40), pt(20)), group: { colorSpace: 'DeviceCMYK' } });
  page.draw(content => {
    content.fillColor(cmyk(1, 0, 0, 0));
    content.path(p => p.rect(0, 0, 40, 20));
    content.fill('nonzero');
    content.graphicsState({ overprintFill: true, overprintMode: mode });
    content.fillColor(cmyk(0, 0, 0, 0));
    content.image(stencil, [20, 0, 0, 20, 10, 0], { acknowledgeInvisibleOverprint: mode === 1 });
  });
  return document.save().toBytes();
};

// A page in a DeviceCMYK group whose content is `contents`, or that has none, with the graphics state /G that turns overprint on in mode 1.
const makeLoadedPdf = (contents: string): Uint8Array =>
  buildPdf([
    {
      xref: 'classic',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
        { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1/MediaBox[0 0 40 20]>>' },
        {
          number: 3,
          body: `<</Type/Page/Parent 2 0 R/Group<</S/Transparency/CS/DeviceCMYK>>/Resources<</ExtGState<</G<</op true/OP true/OPM 1>>>>>>${contents === '' ? '' : '/Contents 4 0 R'}>>`,
        },
        { number: 4, body: streamBody('', contents) },
      ],
      trailer: '/Root 1 0 R',
    },
  ]).bytes;

describe('white overprint plates', () => {
  it('leaves cyan under an acknowledged white stencil in OPM 1 and knocks it out in OPM 0', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'pdfwright-white-stencil-'));
    try {
      const cyan = async (mode: 0 | 1): Promise<{ inside: number; outside: number }> => {
        const file = path.join(directory, `opm${String(mode)}.pdf`);
        await writeFile(file, makeStencilPdf(mode));
        const plate = await readPlate(await renderPlates(file, path.join(directory, `mode${String(mode)}`), true), new TextEncoder().encode('Cyan'));
        return { inside: plate.inkAt(20, 10), outside: plate.inkAt(5, 10) };
      };
      const [one, zero] = [await cyan(1), await cyan(0)];
      expect(one.inside).toBeGreaterThan(250);
      expect(one.outside).toBeGreaterThan(250);
      expect(zero.inside).toBeLessThan(5);
      expect(zero.outside).toBeGreaterThan(250);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('knocks cyan out under white appended without isolation to a page with no content, and not after content that leaves OPM 1 on', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'pdfwright-white-append-'));
    try {
      const printed = async (contents: string): Promise<{ readonly cyan: number; readonly red: number }> => {
        const document = loadDocument(makeLoadedPdf(contents));
        document.page(0).appendContent(
          content => {
            content.fillColor(cmyk(1, 0, 0, 0));
            content.path(p => p.rect(0, 0, 40, 20));
            content.fill('nonzero');
            content.fillColor(cmyk(0, 0, 0, 0));
            content.path(p => p.rect(10, 0, 20, 20));
            // The page's own content is not read, so white after it is written only when acknowledged.
            content.fill('nonzero', { acknowledgeInvisibleOverprint: contents !== '' });
          },
          { isolate: false },
        );
        const name = contents === '' ? 'blank' : 'overprinting';
        const file = path.join(directory, `${name}.pdf`);
        await writeFile(file, document.save().toBytes());
        const plate = await readPlate(await renderPlates(file, path.join(directory, name), true), new TextEncoder().encode('Cyan'));
        const [red] = await renderRgbPixel(file, path.join(directory, `${name}.pam`), 20, 10);
        return { cyan: plate.inkAt(20, 10), red };
      };
      const [blank, overprinting] = [await printed(''), await printed('/G gs')];
      expect(blank.cyan).toBeLessThan(5);
      expect(blank.red).toBeGreaterThan(250);
      expect(overprinting.cyan).toBeGreaterThan(250);
      expect(overprinting.red).toBeLessThan(5);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('leaves cyan under OPM 1 and knocks cyan out under OPM 0', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'pdfwright-white-overprint-'));
    try {
      const opm1 = path.join(directory, 'opm1.pdf');
      const opm0 = path.join(directory, 'opm0.pdf');
      await writeFile(opm1, makePdf(1));
      await writeFile(opm0, makePdf(0));
      const first = await renderPlates(opm1, path.join(directory, 'mode1'), true);
      const second = await renderPlates(opm0, path.join(directory, 'mode0'), true);
      const cyan1 = await readPlate(first, new TextEncoder().encode('Cyan'));
      const cyan0 = await readPlate(second, new TextEncoder().encode('Cyan'));
      expect(cyan1.inkAt(20, 5)).toBeGreaterThan(250);
      expect(cyan0.inkAt(20, 5)).toBeLessThan(5);
      expect(cyan0.inkAt(5, 5)).toBeGreaterThan(250);
      const mupdf1 = await renderRgbPixel(opm1, path.join(directory, 'mode1.pam'), 20, 5);
      const mupdf0 = await renderRgbPixel(opm0, path.join(directory, 'mode0.pam'), 20, 5);
      expect(mupdf0[0] - mupdf1[0]).toBeGreaterThan(240);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
