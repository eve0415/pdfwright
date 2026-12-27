import type { ContentBuilder, GraphicsStateOptions } from './contentBuilder.ts';
import type { LoadedDocument } from './loadDocument.ts';
import type { PdfDocument, PdfPage } from './pdfDocument.ts';
import type { PdfRect } from './rect.ts';

import { describe, expect, it } from 'vitest';

import { inflateZlib } from '../flate/inflate.ts';
import { pt } from '../length/length.ts';
import { pdfDictionary, pdfName } from '../object/pdfObject.ts';
import { contiguousStreamBytes } from '../object/streamBytes.ts';
import { placePage } from '../place/placePage.ts';
import { serializeObject } from '../serialize/serializeObject.ts';
import { latin1Text } from '../testing/pdfBuilder.ts';

import { cmyk } from './color.ts';
import { loadDocument } from './loadDocument.ts';
import { createDocument } from './pdfDocument.ts';
import { rect } from './rect.ts';
import { graphicsStateDictionary } from './resourceRecord.ts';

interface DrawnPage {
  /** The names in each resource category of the page, sorted. */
  readonly names: ReadonlyMap<string, Array<string>>;
  /** The content streams, in Contents order. */
  readonly content: Array<string>;
}

type Draw = (content: ContentBuilder) => void;

// Draws one page in separate content streams, saves and reloads it, and reads back its resource names and its content streams.
const drawPage = (document: PdfDocument, draws: ReadonlyArray<Draw>): DrawnPage => {
  const page = document.addPage({ mediaBox: rect(pt(0), pt(0), pt(10), pt(10)) });
  for (const draw of draws) {
    page.draw(draw);
  }
  const loaded = loadDocument(document.save().toBytes());
  const names = new Map<string, Array<string>>();
  for (const [key, value] of loaded.page(0).resources().entries()) {
    names.set(latin1Text(key), value.kind === 'dictionary' ? [...value.entries.entries()].map(([name]) => latin1Text(name)).toSorted() : []);
  }
  const pageObject = loaded.get(loaded.page(0).reference);
  const contents = pageObject.kind === 'dictionary' ? pageObject.entries.get(pdfName('Contents').bytes) : undefined;
  const content = (contents?.kind === 'array' ? contents.items : [contents]).map(reference => {
    const stream = reference?.kind === 'reference' ? loaded.get(reference) : undefined;
    return stream?.kind === 'stream' ? latin1Text(inflateZlib(contiguousStreamBytes(stream.data)).data) : '';
  });
  return { names, content };
};

const square = (size: number): PdfRect => rect(pt(0), pt(0), pt(size), pt(size));

const blankPage = (): LoadedDocument => {
  const document = createDocument();
  document.addPage({ mediaBox: square(1) });
  return loadDocument(document.save().toBytes());
};

// A document with one of each resource, and a draw that uses them all.
const everyResource = () => {
  const document = createDocument();
  const spot = document.separation({ name: 'Gold', alternate: cmyk(0, 0, 1, 0) });
  const shading = document.shading({
    kind: 'axial',
    start: [0, 0],
    end: [1, 0],
    stops: [
      { offset: 0, color: cmyk(0, 0, 0, 0) },
      { offset: 1, color: cmyk(0, 0, 0, 1) },
    ],
  });
  const image = document.image({ width: 1, height: 1, colorSpace: 'DeviceGray', bitsPerComponent: 8, samples: Uint8Array.of(7) });
  const [group, mask] = [document.group({ bbox: square(1) }, () => undefined), document.group({ bbox: square(1) }, () => undefined)];
  const layer = document.optionalContentGroup('Layer');
  const form = placePage(document, blankPage(), 0);
  const draw: Draw = content => {
    content.form(form, [1, 0, 0, 1, 0, 0]);
    content.graphicsState({ softMask: { kind: 'alpha', group: mask } });
    content.fillColor(spot, 1);
    content.shading(shading);
    content.image(image, [1, 0, 0, 1, 0, 0]);
    content.group(group, [1, 0, 0, 1, 0, 0]);
    content.optionalContent(layer, () => undefined);
  };
  return { document, spot, draw };
};

const half: Draw = content => {
  content.graphicsState({ fillAlpha: 0.5 });
};

// Draws `draw` on the page and then fails, and checks that the page's draw throws that failure.
const drawFailing = (page: PdfPage, draw: Draw): void => {
  const failure = new RangeError('stop');
  expect(() => {
    page.draw(content => {
      draw(content);
      throw failure;
    });
  }).toThrow(failure);
};

// The bytes of a document whose page was drawn on, then drawn on by `between`, given a draw that uses every resource, and then drawn on again.
const savedAround = (between: (page: PdfPage, draw: Draw) => void): Uint8Array => {
  const { document, spot, draw } = everyResource();
  const page = document.addPage({ mediaBox: square(10) });
  page.draw(content => {
    content.fillColor(spot, 0.5);
  });
  between(page, draw);
  page.draw(half);
  return document.save().toBytes();
};

describe('content resources', () => {
  // ISO 32000-1:2008, 8.4.5, Table 58: CA and ca are the stroke and fill alpha, BM the blend mode, OP and op the stroke and fill overprint, OPM the overprint mode, and SMask /None no soft mask.
  it.each([
    {
      options: 'every option',
      state: { strokeAlpha: 0.25, fillAlpha: 0.75, blendMode: 'Multiply', overprintStroke: true, overprintFill: false, overprintMode: 1, softMask: 'None' },
      written: '<</CA 0.25/ca 0.75/BM/Multiply/OP true/op false/OPM 1/SMask/None>>',
    },
    { options: 'stroke overprint alone', state: { overprintStroke: true }, written: '<</OP true>>' },
    { options: 'fill overprint alone', state: { overprintFill: true }, written: '<</op true>>' },
    { options: 'stroke alpha alone', state: { strokeAlpha: 0.5 }, written: '<</CA 0.5>>' },
    { options: 'fill alpha alone', state: { fillAlpha: 0.5 }, written: '<</ca 0.5>>' },
  ] as const satisfies Array<{ options: string; state: GraphicsStateOptions; written: string }>)(
    'writes the ExtGState keys for $options',
    ({ state, written }) => {
      expect(latin1Text(serializeObject(pdfDictionary(graphicsStateDictionary(state)), { fractionDigits: 5 }))).toBe(written);
    },
  );

  // Each draw builds its own content stream, so the names a page shares across streams come from the page's resource record.
  it('names equal graphics states once across the content streams of a page and different ones apart', () => {
    const page = drawPage(createDocument(), [
      content => {
        content.graphicsState({ fillAlpha: 0.5 });
      },
      content => {
        content.graphicsState({ fillAlpha: 0.5 });
        content.graphicsState({ fillAlpha: 0.5, strokeAlpha: 0.5 });
      },
    ]);
    expect([page.names.get('ExtGState'), page.content.map(stream => stream.match(/\/GS\d+ gs/gu))]).toStrictEqual([
      ['GS1', 'GS2'],
      [['/GS1 gs'], ['/GS1 gs', '/GS2 gs']],
    ]);
  });

  it('names a separation once across the content streams of a page, for fill and stroke', () => {
    const document = createDocument();
    const spot = document.separation({ name: 'Spot', alternate: cmyk(0, 0, 0, 1) });
    const other = document.separation({ name: 'Other', alternate: cmyk(0, 0, 0, 1) });
    const page = drawPage(document, [
      content => {
        content.fillColor(spot, 1);
      },
      content => {
        content.strokeColor(spot, 1);
        content.strokeColor(other, 1);
      },
    ]);
    expect([page.names.get('ColorSpace'), page.content.map(stream => stream.match(/\/CS\d+ (?:cs|CS)/gu))]).toStrictEqual([
      ['CS1', 'CS2'],
      [['/CS1 cs'], ['/CS1 CS', '/CS2 CS']],
    ]);
  });

  it('forgets every resource a draw that fails registered, saving the page as if it had never run', () => {
    expect(savedAround(drawFailing)).toStrictEqual(savedAround(() => undefined));
  });

  // Both draws use the state named GS1, so the page keeps what the failed one registered.
  it.each([
    {
      name: 'a draw inside it committed',
      nest: (page: PdfPage): void => {
        drawFailing(page, content => {
          half(content);
          page.draw(half);
        });
      },
    },
    {
      name: 'it ran inside a draw whose content it drew on',
      nest: (page: PdfPage): void => {
        page.draw(outer => {
          drawFailing(page, content => {
            half(content);
            half(outer);
          });
        });
      },
    },
  ])('keeps the resources of a draw that fails when $name', ({ nest }) => {
    const document = createDocument();
    const page = document.addPage({ mediaBox: square(10) });
    nest(page);
    page.draw(content => {
      content.graphicsState({ fillAlpha: 0.25 });
    });
    const states = loadDocument(document.save().toBytes()).page(0).resources().get(pdfName('ExtGState').bytes);
    expect(states === undefined ? undefined : latin1Text(serializeObject(states, { fractionDigits: 5 }))).toBe('<</GS1<</ca 0.5>>/GS2<</ca 0.25>>>>');
  });
});
