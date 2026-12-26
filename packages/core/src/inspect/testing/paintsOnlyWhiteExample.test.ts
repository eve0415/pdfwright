import type { TestObject } from '../../testing/pdfBuilder.ts';
import type { TestPage } from '../../testing/textPdf.ts';

import { describe, expect, it } from 'vitest';

import { cmyk, gray } from '../../document/color.ts';
import { createDocument } from '../../document/pdfDocument.ts';
import { rect } from '../../document/rect.ts';
import { embedFont } from '../../font/embed/embedFont.ts';
import { parseOpenTypeFont } from '../../font/fontFile/parseOpenTypeFont.ts';
import { pt } from '../../length/length.ts';
import { streamBody } from '../../testing/pdfBuilder.ts';
import { syntheticTrueType } from '../../testing/syntheticTrueType.ts';
import { textPdfBytes } from '../../testing/textPdf.ts';

import { paintsOnlyWhite } from './paintsOnlyWhiteExample.ts';

const FILL = '0 0 10 10 re f';

const onlyWhite = (page: TestPage, objects: ReadonlyArray<TestObject> = [], catalog = ''): boolean =>
  paintsOnlyWhite(textPdfBytes({ pages: [page], objects, catalog }), 0);

// A spot whose tint transform gives the alternate colour named, at tint 0 and at tint 1.
const spot = (name: string, alternate: string, atZero: string, atOne: string): string =>
  `[/Separation/${name}/${alternate}<</FunctionType 2/Domain[0 1]/C0[${atZero}]/C1[${atOne}]/N 1>>]`;

// A Square annotation, object 100, with the flags and entries given.
const annotation = (flags: number, entries: string): TestObject => ({
  number: 100,
  body: `<</Type/Annot/Subtype/Square/Rect[0 0 10 10]/F ${String(flags)}${entries}>>`,
});

describe('readme paint check', () => {
  it.each([
    ['nothing', '', true],
    ['white in each device space', `1 g ${FILL} 1 1 1 rg ${FILL} 0 0 0 0 k ${FILL}`, true],
    ['a grey just short of white', `0.999 g ${FILL}`, false],
    ['black, the initial colour', FILL, false],
    ['a spot at tint 0 whose alternate is white', `/White cs 0 sc ${FILL}`, true],
    ['a spot at tint 0 whose alternate is black', `/Black cs 0 sc ${FILL}`, false],
    ['a spot named White at tint 1', `/White cs 1 sc ${FILL}`, false],
    ['red in hidden optional content', `/OC /Off BDC 1 0 0 rg ${FILL} EMC`, true],
    ['red at alpha 0', `/Clear gs 1 0 0 rg ${FILL}`, true],
    ['white under a Difference blend mode', `/Difference gs 1 g ${FILL}`, false],
    ['a clipping path only', '0 0 10 10 re W n', true],
  ])('reads a page painting %s', (_name, content, expected) => {
    const resources = `/ColorSpace<</White ${spot('White', 'DeviceCMYK', '0 0 0 0', '0 0 0 0.1')}/Black ${spot('Black', 'DeviceGray', '0', '1')}>>/Properties<</Off 10 0 R>>/ExtGState<</Clear<</ca 0>>/Difference<</BM/Difference>>>>`;
    expect(onlyWhite({ content, resources }, [{ number: 10, body: '<</Type/OCG/Name(Off)>>' }], '/OCProperties<</OCGs[10 0 R]/D<</OFF[10 0 R]>>>>')).toBe(
      expected,
    );
  });

  it('reads the appearances of printable annotations, and one without an appearance as ink', () => {
    const appearance = { number: 101, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 10 10]/Resources<<>>', `1 0 0 rg ${FILL}`) };
    const page: TestPage = { content: '', entries: '/Annots[100 0 R]' };
    expect([
      onlyWhite(page, [annotation(4, '/AP<</N 101 0 R>>'), appearance]),
      onlyWhite(page, [annotation(0, '/AP<</N 101 0 R>>'), appearance]),
      onlyWhite(page, [annotation(4, '')]),
    ]).toStrictEqual([false, true, false]);
  });

  it('reads a page whose content cannot be read, or that paints an image, as not only white', () => {
    const image = { number: 100, body: streamBody('/Type/XObject/Subtype/Image/Width 1/Height 1/ColorSpace/DeviceGray/BitsPerComponent 8', 'ÿ') };
    expect([onlyWhite({ content: `1 g ${FILL} /Missing Do` }), onlyWhite({ content: '/Im Do', resources: '/XObject<</Im 100 0 R>>' }, [image])]).toStrictEqual([
      false,
      false,
    ]);
  });

  it('reads text in an embedded font by the colour it is drawn in', () => {
    const font = parseOpenTypeFont(syntheticTrueType({ name: 'Proof', glyphs: [{ advance: 500 }, { advance: 600 }], characters: [[0x41, 1]] }));
    const proof = (fill: 'white' | 'black'): Uint8Array => {
      const document = createDocument();
      const handle = embedFont(document, font);
      document.addPage({ mediaBox: rect(pt(0), pt(0), pt(100), pt(100)) }).draw(content => {
        content.text(text => {
          text.font(handle, 10);
          text.matrix(1, 0, 0, 1, 10, 50);
          content.fillColor(fill === 'white' ? cmyk(0, 0, 0, 0) : gray(0));
          text.show('AA');
        });
      });
      return document.save().toBytes();
    };
    expect([paintsOnlyWhite(proof('white'), 0), paintsOnlyWhite(proof('black'), 0)]).toStrictEqual([true, false]);
  });
});
