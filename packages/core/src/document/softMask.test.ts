import type { SoftMask } from './contentBuilder.ts';
import type { DocumentHost } from './documentHost.ts';
import type { PdfGroup } from './group.ts';
import type { LoadedDocument } from './loadDocument.ts';

import { describe, expect, it } from 'vitest';

import { ValidationError } from '../error/validationError.ts';
import { pt } from '../length/length.ts';
import { pdfName } from '../object/pdfObject.ts';
import { renderPage } from '../render/renderPage.ts';

import { gray, rgb } from './color.ts';
import { createDocument } from './pdfDocument.ts';
import { rect } from './rect.ts';
import { entry, objectText, pageContent, pageResource, reload } from './testing/inspectSaved.ts';

const mediaBox = rect(pt(0), pt(0), pt(40), pt(20));

// A group over the left half of the page in a gray of `level`.
const half = (document: DocumentHost, level: number, colorSpace?: 'DeviceGray'): PdfGroup =>
  document.group({ bbox: rect(pt(0), pt(0), pt(20), pt(20)), isolated: true, ...(colorSpace === undefined ? null : { colorSpace }) }, content => {
    content.fillColor(gray(level));
    content.path(path => path.rect(0, 0, 20, 20));
    content.fill('nonzero');
  });

// The red a black page-wide fill under the mask leaves of the white page, at the middle of each half.
const shown = (document: LoadedDocument): ReadonlyArray<number | undefined> => {
  const { rgba, width, height } = renderPage(document, 0);
  return [10, 30].map(x => rgba[(Math.floor(height / 2) * width + Math.floor((x / 40) * width)) * 4]);
};

const masked = (make: (document: DocumentHost) => SoftMask): LoadedDocument => {
  const document = createDocument();
  const softMask = make(document);
  document.addPage({ mediaBox, group: { colorSpace: 'DeviceRGB' } }).draw(content => {
    content.graphicsState({ softMask });
    content.fillColor(rgb(0, 0, 0));
    content.path(path => path.rect(0, 0, 40, 20));
    content.fill('nonzero');
  });
  return reload(document.save());
};

const maskText = (document: LoadedDocument, name = 'GS1'): string =>
  objectText(entry(document, pageResource(document, 0, 'ExtGState', name), 'SMask')).replace(/\d+ 0 R/u, 'group');

describe('soft masks', () => {
  it.each<{ name: string; make: (document: DocumentHost) => SoftMask; written: string; red: ReadonlyArray<number> }>([
    {
      name: 'the alpha of a group, whatever its colour',
      make: document => ({ kind: 'alpha', group: half(document, 0) }),
      written: '<</Type/Mask/S/Alpha/G group>>',
      red: [0, 255],
    },
    {
      name: 'the luminosity of a group over black',
      make: document => ({ kind: 'luminosity', group: half(document, 0.2, 'DeviceGray') }),
      written: '<</Type/Mask/S/Luminosity/G group>>',
      red: [204, 255],
    },
    {
      name: 'the luminosity of a group over a backdrop',
      make: document => ({ kind: 'luminosity', group: half(document, 0.2, 'DeviceGray'), backdrop: [0.6] }),
      written: '<</Type/Mask/S/Luminosity/G group/BC[0.6]>>',
      red: [204, 102],
    },
  ])('masks by $name', ({ make, written, red }) => {
    const document = masked(make);
    expect(maskText(document)).toBe(written);
    expect(shown(document)).toStrictEqual(red);
  });

  it('names masks by their groups and backdrops, sharing one among equal calls', () => {
    const document = createDocument();
    const [first, second] = [half(document, 0.2, 'DeviceGray'), half(document, 0.8, 'DeviceGray')];
    document.addPage({ mediaBox }).draw(content => {
      for (const softMask of [
        { kind: 'luminosity', group: first },
        { kind: 'luminosity', group: second },
        { kind: 'alpha', group: first },
        { kind: 'luminosity', group: first, backdrop: [0.5] },
        { kind: 'luminosity', group: first },
        'None',
      ] as const satisfies ReadonlyArray<SoftMask | 'None'>) {
        content.graphicsState({ softMask });
      }
    });
    const saved = reload(document.save());
    expect(pageContent(saved, 0)).toBe('q\n/GS1 gs\n/GS2 gs\n/GS3 gs\n/GS4 gs\n/GS1 gs\n/GS5 gs\nQ\n');
    const groups = ['GS1', 'GS2', 'GS3'].map(name => /G (\d+)/u.exec(objectText(entry(saved, pageResource(saved, 0, 'ExtGState', name), 'SMask')))?.[1]);
    expect([groups[0] === groups[2], groups[0] === groups[1], maskText(saved, 'GS5')]).toStrictEqual([true, false, '/None']);
  });

  it('writes the group of a mask a loaded document sets, and masks inside a group', () => {
    const created = createDocument();
    created.addPage({ mediaBox, group: { colorSpace: 'DeviceRGB' } });
    const document = reload(created.save());
    const softMask = { kind: 'luminosity', group: half(document, 0.2, 'DeviceGray') } as const satisfies SoftMask;
    const art = document.group({ bbox: mediaBox }, content => {
      content.graphicsState({ softMask });
      content.fillColor(rgb(0, 0, 0));
      content.path(path => path.rect(0, 0, 40, 20));
      content.fill('nonzero');
    });
    document.page(0).appendContent(content => {
      content.group(art, [1, 0, 0, 1, 0, 0]);
    });
    expect(shown(reload(document.save()))).toStrictEqual([204, 255]);
  });

  it.each<{ name: string; make: (document: DocumentHost) => SoftMask }>([
    { name: 'the luminosity of a group without a colour space', make: document => ({ kind: 'luminosity', group: half(document, 0) }) },
    { name: 'a backdrop of too many components', make: document => ({ kind: 'luminosity', group: half(document, 0, 'DeviceGray'), backdrop: [0, 0] }) },
    { name: 'a backdrop past 1', make: document => ({ kind: 'luminosity', group: half(document, 0, 'DeviceGray'), backdrop: [1.001] }) },
  ])('refuses $name', ({ make }) => {
    const set = (): void => {
      masked(make);
    };
    expect(set).toThrow(ValidationError);
    expect(set).toThrow(expect.objectContaining({ reason: 'soft-mask' }));
  });

  it.each([null, 'none', { length: 1, 0: 0.5 }])('refuses the backdrop %j a caller without type checking passes', backdrop => {
    const set = (): void => {
      masked(document => {
        const mask: SoftMask = { kind: 'luminosity', group: half(document, 0, 'DeviceGray') };
        const given: object = { backdrop };
        return Object.assign(mask, given);
      });
    };
    expect(set).toThrow(ValidationError);
    expect(set).toThrow(expect.objectContaining({ reason: 'soft-mask' }));
  });

  it('refuses a mask whose group paints a gradient an append undid', () => {
    const created = createDocument();
    created.addPage({ mediaBox });
    const document = reload(created.save());
    const page = document.page(0);
    const groups: Array<PdfGroup> = [];
    expect(() => {
      page.appendContent(() => {
        const shading = document.shading({
          kind: 'axial',
          start: [0, 0],
          end: [40, 0],
          stops: [
            { offset: 0, color: gray(0) },
            { offset: 1, color: gray(1) },
          ],
        });
        groups.push(
          document.group({ bbox: mediaBox }, content => {
            content.shading(shading);
          }),
        );
        throw new RangeError('stop');
      });
    }).toThrow(RangeError);
    // The number of the undone gradient goes to another object.
    document.object(pdfName('Other'));
    expect(groups).toHaveLength(1);
    expect(() => {
      page.appendContent(content => {
        for (const group of groups) {
          content.graphicsState({ softMask: { kind: 'alpha', group } });
        }
      });
    }).toThrow(ValidationError);
  });

  it.each<{ name: string; make: (document: DocumentHost) => object | string | number | null }>([
    { name: 'null', make: () => null },
    { name: 'a string', make: () => 'none' },
    { name: 'a number', make: () => 1 },
    { name: 'an empty array', make: () => [] },
    { name: 'a mask without a group', make: () => ({ kind: 'alpha' }) },
    { name: 'a group of null', make: () => ({ kind: 'alpha', group: null }) },
    { name: 'a group that is a string', make: () => ({ kind: 'luminosity', group: 'Fm1' }) },
    { name: 'a group built by hand', make: () => ({ kind: 'alpha', group: { kind: 'PdfGroup' } }) },
    { name: 'a group of another document', make: () => ({ kind: 'alpha', group: half(createDocument(), 0) }) },
    { name: 'an unknown kind', make: document => ({ kind: 'shape', group: half(document, 0, 'DeviceGray') }) },
  ])('refuses $name for a mask, and writes nothing', ({ make }) => {
    const document = createDocument();
    const softMask = make(document);
    const page = document.addPage({ mediaBox });
    page.draw(content => {
      const set = (): void => {
        // @ts-expect-error A caller without type checking can pass any value.
        content.graphicsState({ softMask });
      };
      expect(set).toThrow(ValidationError);
      expect(set).toThrow(expect.objectContaining({ reason: 'soft-mask' }));
    });
    expect(pageContent(reload(document.save()), 0)).toBe('q\nQ\n');
  });
});
