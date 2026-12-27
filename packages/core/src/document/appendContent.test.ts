import type { PdfReference } from '../object/pdfObject.ts';
import type { PdfObject } from '../object/publicObject.ts';
import type { TestObject } from '../testing/pdfBuilder.ts';
import type { ContentBuilder, GraphicsStateOptions } from './contentBuilder.ts';
import type { PdfGroup } from './group.ts';
import type { ImageOptions, PdfImage } from './image.ts';
import type { LoadedDocument } from './loadDocument.ts';
import type { ShadingOptions, ShadingStop } from './shading.ts';

import * as fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';

import { srgbProfileBytes } from '../color/srgbSource.ts';
import { pdfDate } from '../date/pdfDate.ts';
import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { ParseError } from '../error/parseError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { ValidationError } from '../error/validationError.ts';
import { inflateZlib } from '../flate/inflate.ts';
import { embedFont } from '../font/embed/embedFont.ts';
import { parseOpenTypeFont } from '../font/fontFile/parseOpenTypeFont.ts';
import { pt } from '../length/length.ts';
import { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import { pdfDictionary, pdfName, pdfReal, pdfReference } from '../object/pdfObject.ts';
import { contiguousStreamBytes } from '../object/streamBytes.ts';
import { placePage } from '../place/placePage.ts';
import { renderPage } from '../render/renderPage.ts';
import { serializeObject } from '../serialize/serializeObject.ts';
import { buildPdf, latin1Bytes, latin1Text, streamBody } from '../testing/pdfBuilder.ts';
import { syntheticTrueType } from '../testing/syntheticTrueType.ts';

import { cmyk, gray } from './color.ts';
import { internalsOf } from './documentInternals.ts';
import { prepareJpegImage } from './encodedImage.ts';
import { fontHostOf } from './fontRecord.ts';
import { loadDocument } from './loadDocument.ts';
import { rect } from './rect.ts';
import { imageJpeg } from './testing/encodedImageFixture.ts';
import { entry, keys, objectText, pageContent, reload, resolved, streamBytes } from './testing/inspectSaved.ts';

const load = (objects: ReadonlyArray<TestObject>): LoadedDocument =>
  loadDocument(buildPdf([{ xref: 'classic', objects: [{ number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' }, ...objects], trailer: '/Root 1 0 R' }]).bytes);

const page = (extra: string): Array<TestObject> => [
  { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1/MediaBox[0 0 100 100]>>' },
  { number: 3, body: `<</Type/Page/Parent 2 0 R${extra}>>` },
  { number: 4, body: streamBody('', '0 0 m 10 10 l S') },
];

const gradient = (from: ShadingStop['color'], to: ShadingStop['color']): ShadingOptions => ({
  kind: 'axial',
  start: [0, 0],
  end: [10, 0],
  stops: [
    { offset: 0, color: from },
    { offset: 1, color: to },
  ],
});

const text = (value: PdfObject): string => latin1Text(serializeObject(value, { fractionDigits: 5 }));

const object = (document: LoadedDocument, number: number): string => text(document.get(pdfReference(number, 0)));

// What a read gives, or ParseError when it throws one.
const outcome = (read: () => string): string => {
  try {
    return read();
  } catch (error: unknown) {
    if (error instanceof ParseError) {
      return 'ParseError';
    }
    throw error;
  }
};

// The content of a stream object, inflated when it is compressed.
const content = (document: LoadedDocument, number: number): string => {
  const value = document.get(pdfReference(number, 0));
  if (value.kind !== 'stream') {
    return '';
  }
  return latin1Text(value.dictionary.has(pdfName('Filter').bytes) ? inflateZlib(contiguousStreamBytes(value.data)).data : contiguousStreamBytes(value.data));
};

describe('appending page content', () => {
  it('scans at most four face entries per font when one append draws distinct new fonts', () => {
    const document = load(page('/Contents 4 0 R'));
    const bytes = syntheticTrueType({ name: 'Appended-Regular', characters: [[0x41, 1]], glyphs: [{ advance: 500 }, { advance: 600 }] });
    const fonts = Array.from({ length: 24 }, () => embedFont(document, parseOpenTypeFont(bytes)));
    const first = fonts[0];
    const face = first === undefined ? undefined : fontHostOf(document)?.records.get(first);
    if (face === undefined) {
      throw new Error('the first font was not registered');
    }
    let visited = 0;
    {
      using keys = vi.spyOn(Map.prototype, 'keys');
      using values = vi.spyOn(Map.prototype, 'values');
      using entries = vi.spyOn(Map.prototype, 'entries');
      using iterator = vi.spyOn(Map.prototype, Symbol.iterator);
      using forEach = vi.spyOn(Map.prototype, 'forEach');
      document.page(0).appendContent(content => {
        content.text(text => {
          for (const font of fonts) {
            text.font(font, 10);
            text.show('A');
          }
        });
      });
      for (const scan of [keys, values, entries, iterator, forEach]) {
        for (const map of scan.mock.contexts) {
          if (typeof map === 'object' && map !== null && 'size' in map && typeof map.size === 'number' && Map.prototype.has.call(map, face)) {
            visited += map.size;
          }
        }
      }
    }
    expect(visited).toBeLessThanOrEqual(4 * fonts.length);
  });

  it('refuses raw content whose overprint state cannot be checked', () => {
    const document = load(page('/Contents 4 0 R/Resources<<>>'));
    expect(() => {
      document.page(0).appendContent(latin1Bytes('/GS1 gs 0 0 0 0 k 0 0 10 10 re f'));
    }).toThrow(expect.objectContaining({ constructor: ValidationError, reason: 'raw-content-unchecked' }));
    expect(() => {
      document.page(0).appendContent(latin1Bytes('0 0 0 0 k 0 0 10 10 re f'), { isolate: false });
    }).toThrow(expect.objectContaining({ constructor: ValidationError, reason: 'raw-content-unchecked' }));
  });

  it('checks raw content passed through a proxy over its bytes', () => {
    const document = load(page('/Contents 4 0 R/Resources<<>>'));
    const bytes = latin1Bytes('0 0 0 0 k 0 0 10 10 re f');
    const proxied = new Proxy(bytes, {
      get: (target, key) => {
        if (key === 'length') {
          return target.length;
        }
        if (key === 'subarray') {
          return target.subarray.bind(target);
        }
        if (typeof key === 'string' && /^\d+$/u.test(key)) {
          return target[Number(key)];
        }
        // The native iterator is forwarded unbound, so it is called with the proxy as its receiver.
        return key === Symbol.iterator ? target[Symbol.iterator] : undefined;
      },
    });
    expect(() => {
      document.page(0).appendContent(proxied, { isolate: false });
    }).toThrow(expect.objectContaining({ constructor: ValidationError, reason: 'raw-content-unchecked' }));
  });

  it('throws ResourceLimitError allocation-failed with the bytes asked for when raw content reports more bytes than can be allocated', () => {
    const document = load(page('/Resources<<>>'));
    // Only the length is read before the copy is allocated.
    const reported = new Proxy(latin1Bytes('n'), { get: (_, key) => (key === 'length' ? Number.MAX_SAFE_INTEGER : undefined) });
    const append = () => {
      document.page(0).appendContent(reported);
    };
    expect(append).toThrow(ResourceLimitError);
    expect(append).toThrow(expect.objectContaining({ reason: 'allocation-failed', length: Number.MAX_SAFE_INTEGER }));
  });

  it.each([-1, 1.5, Number.NaN, 2 ** 53])('refuses raw content whose length is %d with InvalidArgumentError invalid-stream-data', length => {
    const document = load(page('/Resources<<>>'));
    const reported = new Proxy(latin1Bytes('n'), { get: (_, key) => (key === 'length' ? length : undefined) });
    const append = () => {
      document.page(0).appendContent(reported);
    };
    expect(append).toThrow(InvalidArgumentError);
    expect(append).toThrow(expect.objectContaining({ reason: 'invalid-stream-data' }));
  });

  it('appends empty raw content as an empty stream, after a separating newline when the page has content', () => {
    const plain = load(page('/Contents 4 0 R/Resources<<>>'));
    plain.page(0).appendContent(new Uint8Array(), { isolate: false });
    const empty = load(page('/Resources<<>>'));
    empty.page(0).appendContent(new Uint8Array(), { isolate: false });
    expect([object(plain, 3), content(plain, 5), object(empty, 3), content(empty, 5)]).toStrictEqual([
      '<</Type/Page/Parent 2 0 R/Contents[4 0 R 5 0 R]/Resources<<>>>>',
      '\n',
      '<</Type/Page/Parent 2 0 R/Resources<<>>/Contents 5 0 R>>',
      '',
    ]);
  });

  it('writes the raw bytes it checked when a proxy changes them after the check', () => {
    const document = load(page('/Contents 4 0 R/Resources<<>>'));
    const benign = latin1Bytes('n                     ');
    const harmful = latin1Bytes('0 0 0 0 k 0 0 9 9 re f');
    // Reading every byte once takes as many indexed reads as there are bytes; every indexed read after those sees the harmful bytes.
    let reads = 0;
    const proxied = new Proxy(benign, {
      get: (target, key) => {
        if (typeof key === 'string' && /^\d+$/u.test(key)) {
          const value = (reads >= target.length ? harmful : target)[Number(key)];
          reads++;
          return value;
        }
        if (key === 'length') {
          return target.length;
        }
        if (key === 'subarray') {
          return target.subarray.bind(target);
        }
        // The native iterator is forwarded unbound, so it is called with the proxy as its receiver.
        return key === Symbol.iterator ? target[Symbol.iterator] : undefined;
      },
    });
    document.page(0).appendContent(proxied, { isolate: false });
    const contents = entry(document, document.get(pdfReference(3, 0)), 'Contents');
    const last = contents.kind === 'array' ? contents.items.at(-1) : contents;
    expect(latin1Text(streamBytes(resolved(document, last)))).toBe('\nn                     ');
  });

  it('separates appended operators from a stream without trailing whitespace', () => {
    const isolated = load(page('/Contents 4 0 R/Resources<<>>'));
    isolated.page(0).appendContent(latin1Bytes('n'));
    const plain = load(page('/Contents 4 0 R/Resources<<>>'));
    plain.page(0).appendContent(latin1Bytes('n'), { isolate: false });
    expect([content(isolated, 7).startsWith('\nQ'), content(plain, 5).startsWith('\n')]).toStrictEqual([true, true]);
  });

  it('wraps existing content in q and Q and adds a stream after it', () => {
    const document = load(page('/Contents 4 0 R/Resources<<>>'));
    document.page(0).appendContent(latin1Bytes('1 0 0 rg 0 0 5 5 re f'));
    expect(object(document, 3)).toBe('<</Type/Page/Parent 2 0 R/Contents[6 0 R 4 0 R 7 0 R 5 0 R]/Resources<<>>>>');
    expect([content(document, 6), content(document, 4), content(document, 7), content(document, 5)]).toStrictEqual([
      'q\n',
      '0 0 m 10 10 l S',
      '\nQ\n',
      '1 0 0 rg 0 0 5 5 re f',
    ]);
  });

  it('appends without wrapping when asked, and to pages with no content or an indirect content array', () => {
    const plain = load(page('/Contents[4 0 R]/Resources<<>>'));
    plain.page(0).appendContent(latin1Bytes('n'), { isolate: false });
    expect(object(plain, 3)).toBe('<</Type/Page/Parent 2 0 R/Contents[4 0 R 5 0 R]/Resources<<>>>>');
    const empty = load(page('/Resources<<>>'));
    empty.page(0).appendContent(latin1Bytes('n'));
    expect(object(empty, 3)).toBe('<</Type/Page/Parent 2 0 R/Resources<<>>/Contents 5 0 R>>');
    const indirect = load([...page('/Contents 9 0 R/Resources<<>>'), { number: 9, body: '[4 0 R]' }]);
    indirect.page(0).appendContent(latin1Bytes('n'));
    expect([object(indirect, 3), object(indirect, 9)]).toStrictEqual([
      '<</Type/Page/Parent 2 0 R/Contents[11 0 R 4 0 R 12 0 R 10 0 R]/Resources<<>>>>',
      '[4 0 R]',
    ]);
  });

  it('draws with the content builder under resource names the page does not use yet', () => {
    const document = load(page('/Contents 4 0 R/Resources<</ColorSpace<</CS1/DeviceGray>>>>'));
    const spot = document.separation({ name: 'Spot', alternate: cmyk(0, 0.5, 0, 0) });
    document.page(0).appendContent(builder => {
      builder.fillColor(spot, 1);
      builder.path(path => path.rect(0, 0, 10, 10));
      builder.fill('nonzero');
    });
    expect(content(document, 5)).toBe('q\n/CS2 cs\n1 scn\n0 0 10 10 re\nf\nQ\n');
    document.page(0).appendContent(builder => {
      builder.strokeColor(spot, 0.5);
    });
    expect(content(document, 8)).toBe('q\n/CS2 CS\n0.5 SCN\nQ\n');
    expect(object(document, 3)).toContain('/Resources<</ColorSpace<</CS1/DeviceGray/CS2[/Separation /Spot /DeviceCMYK <<');
  });

  it('refuses group PieceInfo once content has drawn the group', () => {
    const document = load(page('/Resources<<>>'));
    const group = document.group({ bbox: rect(pt(0), pt(0), pt(10), pt(10)) }, builder => {
      builder.path(path => path.rect(0, 0, 5, 5));
      builder.fill('nonzero');
    });
    const data = { Example: { private: { kind: 'null' } } } as const;
    group.pieceInfo({ lastModified: pdfDate({ year: 2026, month: 1, day: 1, hour: 0, minute: 0, second: 0, offset: 'Z' }), data });
    document.page(0).appendContent(builder => {
      builder.group(group, [1, 0, 0, 1, 0, 0]);
    });
    expect(() => {
      group.pieceInfo({ lastModified: pdfDate({ year: 2026, month: 1, day: 2, hour: 0, minute: 0, second: 0, offset: 'Z' }), data });
    }).toThrow(ValidationError);
  });

  it('raises the catalog version for transparent graphics states in a PDF 1.3 file', () => {
    const written = latin1Text(
      buildPdf([{ xref: 'classic', objects: [{ number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' }, ...page('/Resources<<>>')], trailer: '/Root 1 0 R' }]).bytes,
    );
    const old = loadDocument(latin1Bytes(written.replace('%PDF-1.7', '%PDF-1.3')));
    old.page(0).appendContent(builder => {
      builder.graphicsState({ fillAlpha: 0.5 });
    });
    const saved = old.save();
    expect([saved.warnings.map(warning => warning.code), loadDocument(saved.chunks).catalog().get(pdfName('Version').bytes)]).toStrictEqual([
      ['version-raised'],
      pdfName('1.4'),
    ]);
  });

  it.each(['full', 'incremental'] as const)('raises the catalog version for a drawn progressive JPEG as needed when saving in %s mode', mode => {
    const baseline = prepareJpegImage({ width: 8, height: 8, components: 1, bitsPerComponent: 8, data: imageJpeg(1) });
    const progressive = prepareJpegImage({ width: 8, height: 8, components: 1, bitsPerComponent: 8, data: imageJpeg(1, true) }, { validateJpeg: false });
    const cases = [
      { header: '1.2', source: baseline },
      { header: '1.2', source: progressive, undrawn: true },
      { header: '1.2', source: progressive, raised: '1.4' },
      { header: '1.3', source: progressive },
      { header: '1.6', source: progressive },
      { header: '1.2', source: progressive, catalog: '1.6' },
    ];
    for (const { header, source, undrawn, raised, catalog } of cases) {
      const catalogVersion = catalog === undefined ? '' : `/Version/${catalog}`;
      const document = loadDocument(
        buildPdf(
          [
            {
              xref: 'classic',
              objects: [{ number: 1, body: `<</Type/Catalog/Pages 2 0 R${catalogVersion}>>` }, ...page('/Resources<<>>')],
              trailer: '/Root 1 0 R',
            },
          ],
          { header: `%PDF-${header}` },
        ).bytes,
      );
      const image = document.image({ source, colorSpace: 'DeviceGray' });
      if (undrawn !== true) {
        document.page(0).appendContent(builder => {
          builder.image(image, [8, 0, 0, 8, 0, 0]);
        });
      }
      const saved = document.save({ mode });
      const written = loadDocument(saved.chunks);
      const expectedVersion = raised ?? catalog;
      expect([written.structure.headerVersion, written.catalog().get(pdfName('Version').bytes), saved.warnings.map(warning => warning.code)]).toStrictEqual([
        header,
        expectedVersion === undefined ? undefined : pdfName(expectedVersion),
        raised === undefined ? [] : ['version-raised'],
      ]);
    }
  });

  it.each([
    ['embedded fonts', true, false],
    ['progressive JPEG images', false, true],
    ['embedded fonts and progressive JPEG images', true, true],
  ] as const)('names %s when raising the version for PDF 1.3 features', (reason, drawFont, drawJpeg) => {
    const document = loadDocument(
      buildPdf([{ xref: 'classic', objects: [{ number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' }, ...page('/Resources<<>>')], trailer: '/Root 1 0 R' }], {
        header: '%PDF-1.2',
      }).bytes,
    );
    const font = drawFont
      ? embedFont(
          document,
          parseOpenTypeFont(syntheticTrueType({ name: 'Version-Regular', glyphs: [{ advance: 500 }, { advance: 600 }], characters: [[0x41, 1]] })),
        )
      : undefined;
    const image = drawJpeg
      ? document.image({
          source: prepareJpegImage({ width: 8, height: 8, components: 1, bitsPerComponent: 8, data: imageJpeg(1, true) }),
          colorSpace: 'DeviceGray',
        })
      : undefined;
    document.page(0).appendContent(builder => {
      if (font !== undefined) {
        builder.text(writer => {
          writer.font(font, 9);
          writer.show('A');
        });
      }
      if (image !== undefined) {
        builder.image(image, [8, 0, 0, 8, 0, 0]);
      }
    });
    expect(document.save({ mode: 'incremental' }).warnings).toStrictEqual([
      {
        code: 'version-raised',
        detail: `the catalog Version is set to 1.4, the first version that reads it, for the ${reason} added, which need PDF 1.3`,
      },
    ]);
  });

  // ISO 32000-1:2008, 8.6.5.5 and 8.7.4: ICCBased colour spaces and shadings are PDF 1.3, and iccBased and shading write their objects when called.
  it.each<{ name: string; add: (document: LoadedDocument) => void; reason: string | undefined }>([
    {
      name: 'a colour space nothing draws in',
      add: document => {
        document.iccBased({ profile: srgbProfileBytes() });
      },
      reason: 'ICC-based colours',
    },
    {
      name: 'a gradient nothing paints',
      add: document => {
        document.shading(gradient(gray(0), gray(1)));
      },
      reason: 'gradients',
    },
    {
      name: 'a painted gradient in an ICCBased space',
      add: document => {
        const space = document.iccBased({ profile: srgbProfileBytes() });
        const shading = document.shading(gradient(space.color(0, 0, 0), space.color(1, 1, 1)));
        document.page(0).appendContent(builder => {
          builder.shading(shading);
        });
      },
      reason: 'ICC-based colours and gradients',
    },
    {
      name: 'a colour space and a gradient undone with the content that created them',
      add: document => {
        expect(() => {
          document.page(0).appendContent(() => {
            const space = document.iccBased({ profile: srgbProfileBytes() });
            document.shading(gradient(space.color(0, 0, 0), space.color(1, 1, 1)));
            throw new RangeError('stop');
          });
        }).toThrow(RangeError);
      },
      reason: undefined,
    },
  ])('raises the version of a PDF 1.2 file for $name only while the file holds them', ({ add, reason }) => {
    const document = loadDocument(
      buildPdf([{ xref: 'classic', objects: [{ number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' }, ...page('/Resources<<>>')], trailer: '/Root 1 0 R' }], {
        header: '%PDF-1.2',
      }).bytes,
    );
    add(document);
    const saved = document.save({ mode: 'incremental' });
    expect(saved.warnings.map(({ detail }) => detail)).toStrictEqual(
      reason === undefined ? [] : [`the catalog Version is set to 1.4, the first version that reads it, for the ${reason} added, which need PDF 1.3`],
    );
    expect(reload(saved).catalog().get(pdfName('Version').bytes)).toStrictEqual(reason === undefined ? undefined : pdfName('1.4'));
  });

  it('writes an image once however often content draws it', () => {
    const document = load(page('/Resources<<>>'));
    const image = document.image({
      width: 1,
      height: 1,
      colorSpace: 'DeviceGray',
      bitsPerComponent: 8,
      samples: Uint8Array.of(128),
      softMask: { width: 1, height: 1, samples: Uint8Array.of(255) },
    });
    for (let round = 0; round < 2; round++) {
      document.page(0).appendContent(builder => {
        builder.image(image, [10, 0, 0, 10, 0, 0]);
      });
    }
    expect(object(document, 3)).toBe('<</Type/Page/Parent 2 0 R/Resources<</XObject<</Im1 6 0 R>>>>/Contents[7 0 R 8 0 R]>>');
    expect([document.get(pdfReference(5, 0)).kind, object(document, 6).includes('/SMask 5 0 R')]).toStrictEqual(['stream', true]);
  });

  it('names a graphics state once however often content of a page selects or resets to it, the page’s own included', () => {
    const document = load(page('/Resources<</ExtGState<</Own<</ca 0.50>>/Near<</CA 0.5>>/GS1<</ca 0.5/Type/ExtGState>>>>>>'));
    const source = load(page('/Resources<<>>'));
    const form = placePage(document, source, 0);
    const [dark, light] = [0, 1].map(level =>
      document.group({ bbox: rect(pt(0), pt(0), pt(9), pt(9)), colorSpace: 'DeviceGray', isolated: true }, group => {
        group.fillColor(gray(level));
        group.path(path => path.rect(0, 0, 9, 9));
        group.fill('nonzero');
      }),
    );
    if (dark === undefined || light === undefined) {
      throw new Error('two groups are drawn');
    }
    const used = Array.from({ length: 2 }, () => {
      document.page(0).appendContent(builder => {
        builder.graphicsState({ fillAlpha: 0.5 });
        builder.graphicsState({ fillAlpha: 0.25 });
        builder.graphicsState({ softMask: { kind: 'luminosity', group: dark } });
        builder.graphicsState({ softMask: { kind: 'luminosity', group: light } });
        builder.form(form, [1, 0, 0, 1, 0, 0]);
      });
      return latin1Text(document.page(0).contentStreams().streams.at(-1)?.data ?? new Uint8Array()).match(/\/\w+ gs/gu);
    });
    const states = document.page(0).resources().get(pdfName('ExtGState').bytes);
    expect([used, states?.kind === 'dictionary' && keys(states)]).toStrictEqual([
      Array.from({ length: 2 }, () => ['/Own gs', '/GS2 gs', '/GS3 gs', '/GS4 gs', '/GS5 gs']),
      ['Own', 'Near', 'GS1', 'GS2', 'GS3', 'GS4', 'GS5'],
    ]);
  });
});

// The reason a document refuses raw content on its first page, or 'accepted'.
const rawAppend = (document: LoadedDocument, raw: string | Uint8Array, isolate: boolean): string => {
  try {
    document.page(0).appendContent(typeof raw === 'string' ? latin1Bytes(raw) : raw, { isolate });
  } catch (error: unknown) {
    return error instanceof ValidationError ? `ValidationError ${String(error.reason)}` : String(error);
  }
  return 'accepted';
};

const rawOutcome = (raw: string | Uint8Array, isolate: boolean): string => rawAppend(load(page('/Contents 4 0 R/Resources<<>>')), raw, isolate);

// The outcome of appending built content, as the class and reason of the error or 'accepted'.
const builtOutcome = (document: LoadedDocument, render: (builder: ContentBuilder) => void, isolate = true): string => {
  try {
    document.page(0).appendContent(render, { isolate });
  } catch (error: unknown) {
    return error instanceof ValidationError ? `ValidationError ${String(error.reason)}` : String(error);
  }
  return 'accepted';
};

const whiteOverprintFill = (builder: ContentBuilder): void => {
  builder.graphicsState({ overprintFill: true, overprintMode: 1 });
  builder.fillColor(cmyk(0, 0, 0, 0));
  builder.path(path => path.rect(0, 0, 5, 5));
  builder.fill('nonzero');
};

const nestedSaves =
  (levels: number) =>
  (builder: ContentBuilder): void => {
    for (let index = 0; index < levels; index++) {
      builder.save();
    }
    for (let index = 0; index < levels; index++) {
      builder.restore();
    }
  };

const unchecked = 'ValidationError raw-content-unchecked';

const fillBox = (builder: ContentBuilder, options?: { acknowledgeInvisibleOverprint: boolean }): void => {
  builder.path(path => path.rect(0, 0, 5, 5));
  builder.fill('nonzero', options);
};

const whiteFill = (builder: ContentBuilder): void => {
  builder.fillColor(cmyk(0, 0, 0, 0));
  fillBox(builder);
};

const drawn =
  (width: number) =>
  (content: ContentBuilder): void => {
    content.lineWidth(width);
  };

const append =
  (content: Uint8Array | ((builder: ContentBuilder) => void), isolate: boolean) =>
  (document: LoadedDocument): void => {
    document.page(0).appendContent(content, { isolate });
  };

// The content of a layer that paints in one separation, a shading, an image and one glyph of a font, by their names.
const drawing = (spot: string, shading: string, image: string, font: string, layer: string): string =>
  `q\n/OC /${layer} BDC\n/${spot} cs\n1 scn\n/${spot} CS\n1 SCN\n/${shading} sh\nq\n1 0 0 1 0 0 cm\n/${image} Do\nQ\nBT\n/${font} 10 Tf\n<0001> Tj\nET\nEMC\nQ\n`;

const alphaState = (fillAlpha: number): Extract<PdfObject, { kind: 'dictionary' }> =>
  pdfDictionary(new PdfDictionaryEntries([[pdfName('ca').bytes, pdfReal(fillAlpha)]]));

// A PDF 1.3 file with one page and no content.
const loadPdf13 = (): LoadedDocument =>
  loadDocument(
    buildPdf([{ xref: 'classic', objects: [{ number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' }, ...page('/Resources<<>>')], trailer: '/Root 1 0 R' }], {
      header: '%PDF-1.3',
    }).bytes,
  );

// The save warnings and the catalog Version a PDF 1.3 file gets after one append.
const versionAfter = (append: (document: LoadedDocument) => void): [Array<string>, PdfObject | undefined] => {
  const document = loadPdf13();
  append(document);
  const saved = document.save();
  return [saved.warnings.map(warning => warning.code), loadDocument(saved.chunks).catalog().get(pdfName('Version').bytes)];
};

const drawImage =
  (softMask: boolean) =>
  (document: LoadedDocument): void => {
    const options: ImageOptions = { width: 1, height: 1, colorSpace: 'DeviceGray', bitsPerComponent: 8, samples: Uint8Array.of(1) };
    if (softMask) {
      options.softMask = { width: 1, height: 1, samples: Uint8Array.of(2) };
    }
    const image = document.image(options);
    document.page(0).appendContent(builder => {
      builder.image(image, [1, 0, 0, 1, 0, 0]);
    });
  };

const placeGroup = (document: LoadedDocument): void => {
  const group = document.group({ bbox: rect(pt(0), pt(0), pt(1), pt(1)) }, builder => {
    builder.path(path => path.rect(0, 0, 1, 1));
    builder.fill('nonzero');
  });
  document.page(0).appendContent(builder => {
    builder.group(group, [1, 0, 0, 1, 0, 0]);
  });
};

describe('raw content checks', () => {
  it.each([
    ['an operator missing an operand', '1 m', true, unchecked],
    ['an unknown operator', '1 xyz', true, unchecked],
    ['an XObject paint', '/Im0 Do', true, unchecked],
    ['a shading paint', '/Sh0 sh', true, unchecked],
    ['an XObject paint without isolation', '/Im0 Do', false, unchecked],
    ['a shading paint without isolation', '/Sh0 sh', false, unchecked],
    ['a restore with no save', 'Q', true, unchecked],
    ['one restore too many', 'q Q Q', true, unchecked],
    ['a balanced save and restore', 'q Q', true, 'accepted'],
    ['a save left open', 'q 2 w', true, unchecked],
    ['a save left open without isolation', 'q 2 w', false, unchecked],
    ['one restore too few', 'q q Q', true, unchecked],
    ['two balanced saves', 'q q Q Q', true, 'accepted'],
    ['a path neither painted nor clipped', '0 0 20 20 re', true, unchecked],
    ['a path neither painted nor clipped without isolation', '0 0 20 20 re', false, unchecked],
    ['a clip whose path is not ended', '0 0 20 20 re W', true, unchecked],
    ['a path ended without painting', '0 0 20 20 re n', true, 'accepted'],
    ['a text object left open', 'BT', true, unchecked],
    ['a text object begun in another', 'BT BT ET', true, unchecked],
    ['an ET with no text object', 'ET', true, unchecked],
    ['a whole text object', 'BT ET', true, 'accepted'],
    ['a marked-content sequence left open', '/A BMC', true, unchecked],
    ['one marked-content sequence of two left open', '/A BMC /B <</MCID 0>> BDC EMC', true, unchecked],
    ['an EMC with no sequence', 'EMC', true, unchecked],
    ['nested marked-content sequences', '/A BMC /B <</MCID 0>> BDC EMC EMC', true, 'accepted'],
    ['an inline image', 'BI /W 1 /H 1 /BPC 8 /CS /G ID a EI', true, 'accepted'],
    ['an inline image with no EI', 'BI /W 1 /H 1 /BPC 8 /CS /G ID a', true, unchecked],
    ['an inline image whose EI follows its data directly', 'BI /W 1 /H 1 /BPC 8 /CS /G ID aEI', true, 'accepted'],
    ['an inline image whose only EI runs into another character', 'BI /W 1 /H 1 /BPC 8 /CS /G ID a EIq', true, unchecked],
    ['an inline image with no ID', 'BI /W 1 1 w', true, unchecked],
    ['an unterminated string', '(unterminated', true, unchecked],
    ['arrays nested past the parse limit', '['.repeat(300), true, unchecked],
    ['a line width without isolation', '1 w', false, 'accepted'],
    ['a clip without isolation', '0 0 1 1 re W n', false, 'accepted'],
  ])('checks %s (%s, isolate %s)', (_, raw, isolate, expected) => {
    expect(rawOutcome(raw, isolate)).toBe(expected);
  });

  // Without isolation, content inherits the page's graphics state, so every painting operator is refused and a path ended with n is not.
  it.each([
    ['0 0 1 1 re f', 'f'],
    ['0 0 1 1 re F', 'F'],
    ['0 0 1 1 re f*', 'f*'],
    ['0 0 1 1 re S', 'S'],
    ['0 0 1 1 re s', 's'],
    ['0 0 1 1 re B', 'B'],
    ['0 0 1 1 re B*', 'B*'],
    ['0 0 1 1 re b', 'b'],
    ['0 0 1 1 re b*', 'b*'],
    ['BI /W 1 /H 1 /CS /G /BPC 8 ID \u0000 EI', 'BI'],
    ['BT (a) Tj ET', 'Tj'],
    ['BT [(a)] TJ ET', 'TJ'],
    ["BT (a) ' ET", "'"],
    ['BT 1 2 (a) " ET', '"'],
  ])('refuses %s without isolation, which paints with %s, and accepts it isolated', raw => {
    expect([rawOutcome(raw, false), rawOutcome(raw, true)]).toStrictEqual([unchecked, 'accepted']);
  });

  it('accepts a path ended without painting when content is not isolated', () => {
    expect(rawOutcome('0 0 1 1 re n', false)).toBe('accepted');
  });
});

describe('appending built content', () => {
  // The appended content is wrapped in q and Q, which takes one of the 28 levels of ISO 32000-1:2008, Annex C, Table C.1.
  it.each([
    [27, 'accepted'],
    [28, 'ValidationError undefined'],
  ])('accepts %i nested saves only while the wrapper fits within 28 levels', (levels, expected) => {
    expect(builtOutcome(load(page('/Resources<<>>')), nestedSaves(levels))).toBe(expected);
  });

  // ISO 32000-1:2008, 11.4.7: the page group's colour space is the blending space, and 11.7.4.3 makes white with overprint mode 1 invisible only in DeviceCMYK.
  it.each([
    ['a DeviceRGB page group', '/Group<</S/Transparency/CS/DeviceRGB>>', [], 'accepted'],
    ['a DeviceGray page group', '/Group<</S/Transparency/CS/DeviceGray>>', [], 'accepted'],
    ['a DeviceCMYK page group', '/Group<</S/Transparency/CS/DeviceCMYK>>', [], 'ValidationError invisible-overprint'],
    ['no page group', '', [], 'ValidationError invisible-overprint'],
    ['a page group naming DeviceRGB indirectly', '/Group<</S/Transparency/CS 9 0 R>>', [{ number: 9, body: '/DeviceRGB' }], 'accepted'],
    ['an indirect page group of DeviceRGB', '/Group 9 0 R', [{ number: 9, body: '<</S/Transparency/CS/DeviceRGB>>' }], 'accepted'],
    // 8.6.3: a family without parameters may be written as an array of its name.
    ['a page group of [/DeviceRGB]', '/Group<</S/Transparency/CS[/DeviceRGB]>>', [], 'accepted'],
    ['a page group of [/DeviceGray], its name indirect', '/Group<</S/Transparency/CS[9 0 R]>>', [{ number: 9, body: '/DeviceGray' }], 'accepted'],
    ['a page group of [/DeviceCMYK]', '/Group<</S/Transparency/CS[/DeviceCMYK]>>', [], 'ValidationError invisible-overprint'],
    ['a CalRGB page group', '/Group<</S/Transparency/CS[/CalRGB<</WhitePoint[0.95 1 1.09]>>]>>', [], 'accepted'],
    ['a CalGray page group', '/Group<</S/Transparency/CS[/CalGray<</WhitePoint[0.95 1 1.09]>>]>>', [], 'accepted'],
    ['an ICCBased page group of 3 components', '/Group<</S/Transparency/CS[/ICCBased 9 0 R]>>', [{ number: 9, body: streamBody('/N 3', '') }], 'accepted'],
    ['an ICCBased page group of 1 component', '/Group<</S/Transparency/CS[/ICCBased 9 0 R]>>', [{ number: 9, body: streamBody('/N 1', '') }], 'accepted'],
    [
      'an ICCBased page group of 4 components',
      '/Group<</S/Transparency/CS[/ICCBased 9 0 R]>>',
      [{ number: 9, body: streamBody('/N 4', '') }],
      'ValidationError invisible-overprint',
    ],
    [
      'an ICCBased page group whose profile cannot be read',
      '/Group<</S/Transparency/CS[/ICCBased 9 0 R]>>',
      [{ number: 9, body: '<</N 3' }],
      'ValidationError invisible-overprint',
    ],
    [
      'a page group naming DeviceCMYK indirectly',
      '/Group<</S/Transparency/CS 9 0 R>>',
      [{ number: 9, body: '/DeviceCMYK' }],
      'ValidationError invisible-overprint',
    ],
  ])('reads the blending space from %s', (_, group, extra, expected) => {
    expect(builtOutcome(load([...page(`/Resources<<>>${group}`), ...extra]), whiteOverprintFill)).toBe(expected);
  });

  // ISO 32000-1:2008, 8.4.2: without isolation the content starts with whatever overprint flags and mode the page's content leaves, under which 8.6.7 can make white print on no plate.
  it.each<[string, GraphicsStateOptions | undefined, string, string]>([
    ['sets no overprint state', undefined, 'ValidationError invisible-overprint', 'accepted'],
    ['sets overprint mode 1 alone', { overprintMode: 1 }, 'ValidationError invisible-overprint', 'accepted'],
    ['turns the fill flag on alone', { overprintFill: true }, 'ValidationError invisible-overprint', 'accepted'],
    ['sets overprint mode 0', { overprintMode: 0 }, 'accepted', 'accepted'],
    ['turns the fill flag off', { overprintFill: false }, 'accepted', 'accepted'],
    ['turns the stroke flag on alone, which would set the fill flag too', { overprintStroke: true }, 'ValidationError undefined', 'accepted'],
  ])('judges white content that %s by the overprint state it can inherit without isolation', (_, options, following, isolated) => {
    const outcomes = [false, true].map(isolate =>
      builtOutcome(
        load(page('/Contents 4 0 R/Resources<<>>')),
        builder => {
          if (options !== undefined) {
            builder.graphicsState(options);
          }
          // Written as 0 0 0 0 k.
          builder.fillColor(cmyk(0, 0, 0, 0.000004));
          builder.path(path => path.rect(0, 0, 5, 5));
          builder.fill('nonzero');
        },
        isolate,
      ),
    );
    expect(outcomes).toStrictEqual([following, isolated]);
  });

  // ISO 32000-1:2008, 8.4.1, Tables 52 and 53: a page starts with both overprint flags false and overprint mode 0, which only gs changes.
  it.each<[string, string, ((document: LoadedDocument) => void) | undefined, boolean]>([
    ['no Contents', '', undefined, false],
    ['an empty Contents array', '/Contents[]', undefined, false],
    ['a Contents that names an object the file does not hold', '/Contents 9 0 R', undefined, false],
    ['content appended to an empty page without isolation', '', append(drawn(2), false), false],
    [
      'raw content appended to an empty page without isolation, which can leave any state but overprint',
      '/Contents[]',
      append(latin1Bytes('2 Tr'), false),
      false,
    ],
    ['content an isolated append wrapped', '/Contents 4 0 R', append(drawn(2), true), false],
    ['raw content after content an isolated append wrapped', '/Contents 4 0 R', append(latin1Bytes('2 Tr'), true), false],
    ['content of its own', '/Contents 4 0 R', undefined, true],
    ['content of its own after an object the file does not hold', '/Contents[9 0 R 4 0 R]', undefined, true],
    ['content of its own under content appended without isolation', '/Contents 4 0 R', append(drawn(2), false), true],
    [
      'content an edit replaced after an isolated append wrapped it',
      '/Contents 4 0 R',
      document => {
        append(drawn(2), true)(document);
        document.set(pdfReference(4, 0), { kind: 'stream', dictionary: new PdfDictionaryEntries(), data: latin1Bytes('/G gs') });
      },
      true,
    ],
  ])('takes an overprint state as inherited without isolation only where the page holds content that can set one: %s', (_, contents, before, inherits) => {
    const appended = (content: Uint8Array | ((builder: ContentBuilder) => void)): string => {
      const document = load(page(`${contents}/Resources<<>>`));
      before?.(document);
      return typeof content === 'function' ? builtOutcome(document, content, false) : rawAppend(document, content, false);
    };
    expect([
      appended(whiteFill),
      appended(builder => {
        builder.graphicsState({ overprintStroke: true });
      }),
      appended(latin1Bytes('0 0 0 0 k 0 0 5 5 re f')),
    ]).toStrictEqual(inherits ? ['ValidationError invisible-overprint', 'ValidationError undefined', unchecked] : ['accepted', 'accepted', 'accepted']);
  });

  it('writes the fill flag as false beside the stroke flag alone on a page with no content', () => {
    const document = load(page('/Resources<<>>'));
    document.page(0).appendContent(
      builder => {
        builder.graphicsState({ overprintStroke: true });
        whiteFill(builder);
      },
      { isolate: false },
    );
    expect([content(document, 5), objectText(entry(document, entry(document, pdfDictionary(document.page(0).resources()), 'ExtGState'), 'GS1'))]).toStrictEqual(
      ['q\n/GS1 gs\n0 0 0 0 k\n0 0 5 5 re\nf\nQ\n', '<</OP true/op false>>'],
    );
  });

  it('refuses white drawn on an empty page that its callback then gives content, and accepts ink there', () => {
    const outcomes = [cmyk(0, 0, 0, 0), cmyk(0, 0, 0, 1)].map(color => {
      const document = load(page('/Resources<<>>'));
      const outcome = builtOutcome(
        document,
        builder => {
          builder.fillColor(color);
          fillBox(builder);
          document.set(
            pdfReference(3, 0),
            pdfDictionary(
              new PdfDictionaryEntries([
                [pdfName('Type').bytes, pdfName('Page')],
                [pdfName('Contents').bytes, pdfReference(4, 0)],
              ]),
            ),
          );
        },
        false,
      );
      return [outcome, object(document, 3)];
    });
    expect(outcomes).toStrictEqual([
      ['ValidationError invisible-overprint', '<</Type/Page/Parent 2 0 R/Resources<<>>>>'],
      ['accepted', '<</Type/Page/Contents[4 0 R 5 0 R]>>'],
    ]);
  });

  it('accepts without isolation an acknowledged white fill, a fill with ink and one in a colour the content does not set', () => {
    const document = load(page('/Contents 4 0 R/Resources<<>>'));
    document.page(0).appendContent(
      builder => {
        fillBox(builder);
        builder.fillColor(cmyk(0, 0, 0, 0));
        fillBox(builder, { acknowledgeInvisibleOverprint: true });
        builder.fillColor(cmyk(0, 0, 0, 1));
        fillBox(builder);
      },
      { isolate: false },
    );
    expect(content(document, 5)).toBe('\nq\n0 0 5 5 re\nf\n0 0 0 0 k\n0 0 5 5 re\nf\n0 0 0 1 k\n0 0 5 5 re\nf\nQ\n');
  });

  // ISO 32000-1:2008, 7.8.3: a name means what the page's resources give it when the content runs, so content must not be left with a name that came to name something else while its callback ran.
  it.each<[string, string, (document: LoadedDocument) => void, string, Array<[string, string]>]>([
    [
      'gives the name it reused another state',
      '/Own<</ca 0.5>>',
      document => {
        document.set(pdfReference(5, 0), pdfDictionary(new PdfDictionaryEntries([[pdfName('Own').bytes, alphaState(0.25)]])));
      },
      'GS1',
      [
        ['Own', '<</ca 0.25>>'],
        ['GS1', '<</ca 0.5>>'],
      ],
    ],
    [
      'removes the name it reused',
      '/Own<</ca 0.5>>',
      document => {
        document.set(pdfReference(5, 0), pdfDictionary());
      },
      'Own',
      [['Own', '<</ca 0.5>>']],
    ],
    [
      'gives the new name it was given to another resource',
      '',
      document => {
        document.page(0).addResource('ExtGState', alphaState(0.25));
      },
      'GS2',
      [
        ['GS1', '<</ca 0.25>>'],
        ['GS2', '<</ca 0.5>>'],
      ],
    ],
    [
      'appends content selecting another state',
      '',
      document => {
        document.page(0).appendContent(inner => {
          inner.graphicsState({ fillAlpha: 0.25 });
        });
      },
      'GS2',
      [
        ['GS1', '<</ca 0.25>>'],
        ['GS2', '<</ca 0.5>>'],
      ],
    ],
    [
      'appends content selecting the same state',
      '',
      document => {
        document.page(0).appendContent(inner => {
          inner.graphicsState({ fillAlpha: 0.5 });
        });
      },
      'GS1',
      [['GS1', '<</ca 0.5>>']],
    ],
  ])('keeps the state content selected when its callback %s', (_, states, edit, name, expected) => {
    const document = load([...page('/Resources<</ExtGState 5 0 R>>'), { number: 5, body: `<<${states}>>` }]);
    document.page(0).appendContent(builder => {
      builder.graphicsState({ fillAlpha: 0.5 });
      edit(document);
    });
    const held = resolved(document, document.page(0).resources().get(pdfName('ExtGState').bytes));
    expect([
      latin1Text(document.page(0).contentStreams().streams.at(-1)?.data ?? new Uint8Array()),
      held.kind === 'dictionary' && [...held.entries.entries()].map(([key, value]) => [latin1Text(key), text(value)]),
    ]).toStrictEqual([`q\n/${name} gs\nQ\n`, expected]);
  });

  it('gives new names in every category to what content uses under names an append inside its callback took', () => {
    const document = load(page('/Resources<<>>'));
    const [outer, inner] = ['A', 'B'].map((name, index) => {
      const separation = document.separation({ name, alternate: cmyk(0, 0.5, 0, 0) });
      const shading = document.shading(gradient(gray(index), gray(1 - index)));
      const image = document.image({ width: 1, height: 1, colorSpace: 'DeviceGray', bitsPerComponent: 8, samples: Uint8Array.of(index) });
      const font = embedFont(document, parseOpenTypeFont(syntheticTrueType({ name, characters: [[0x41, 1]], glyphs: [{ advance: 500 }, { advance: 600 }] })));
      const layer = document.optionalContentGroup(name);
      return (builder: ContentBuilder): void => {
        builder.optionalContent(layer, layered => {
          layered.fillColor(separation, 1);
          layered.strokeColor(separation, 1);
          layered.shading(shading);
          layered.image(image, [1, 0, 0, 1, 0, 0]);
          layered.text(shown => {
            shown.font(font, 10);
            shown.show('A');
          });
        });
      };
    });
    if (outer === undefined || inner === undefined) {
      throw new Error('two drawings are made');
    }
    document.page(0).appendContent(builder => {
      outer(builder);
      document.page(0).appendContent(inner);
    });
    const resources = pdfDictionary(document.page(0).resources());
    const part = (category: string, name: string): ReturnType<typeof entry> => entry(document, entry(document, resources, category), name);
    const found = (category: string, names: ReadonlyArray<string>, pattern: RegExp): Array<string | undefined> =>
      names.map(name => pattern.exec(objectText(part(category, name)))?.[1]);
    expect([
      document
        .page(0)
        .contentStreams()
        .streams.map(stream => latin1Text(stream.data)),
      found('ColorSpace', ['CS1', 'CS2'], /\/Separation \/(\w)/u),
      ['Im1', 'Im2'].map(name => [...streamBytes(part('XObject', name))]),
      found('Font', ['F1', 'F2'], /\+(\w)/u),
      found('Properties', ['MC0', 'MC1'], /\/Name\((\w)\)/u),
      found('Shading', ['Sh1', 'Sh2'], /\/C0\[(\d)/u),
    ]).toStrictEqual([
      [drawing('CS1', 'Sh1', 'Im1', 'F1', 'MC0'), drawing('CS2', 'Sh2', 'Im2', 'F2', 'MC1')],
      ['B', 'A'],
      [[1], [0]],
      ['B', 'A'],
      ['B', 'A'],
      ['1', '0'],
    ]);
  });

  // ISO 32000-1:2008, 8.4.5, Table 58: CA, ca, BM and SMask are PDF 1.4 features, while op, OP and OPM are not; 11.1 makes groups and soft masks PDF 1.4 too.
  it.each([
    ['an overprint state', { overprintFill: true }, [[], undefined]],
    ['a stroke alpha', { strokeAlpha: 0.5 }, [['version-raised'], pdfName('1.4')]],
    ['a blend mode', { blendMode: 'Multiply' }, [['version-raised'], pdfName('1.4')]],
    ['a soft mask of None', { softMask: 'None' }, [['version-raised'], pdfName('1.4')]],
  ] as const)('sets the catalog version of a PDF 1.3 file for %s as needed', (_, options, expected) => {
    expect(
      versionAfter(document => {
        document.page(0).appendContent(builder => {
          builder.graphicsState(options);
        });
      }),
    ).toStrictEqual(expected);
  });

  it('raises a PDF 1.3 file to 1.4 for a placed group or a soft-masked image, and not for an image without a mask', () => {
    expect([versionAfter(placeGroup), versionAfter(drawImage(true)), versionAfter(drawImage(false))]).toStrictEqual([
      [['version-raised'], pdfName('1.4')],
      [['version-raised'], pdfName('1.4')],
      [[], undefined],
    ]);
  });

  // ISO 32000-1:2008, 7.3.3, NOTE 2: "Wherever a real number is expected, an integer may be used instead", so a component written as 0 or 1 is the same number as 0.0 or 1.0.
  it.each([
    ['every component written as a real', '/C0[0.0 0.0 0.0 0.0]/C1[0.0 0.5 0.0 0.0]', 'CS7', ['CS7']],
    ['the components a save writes, whole ones as integers', '/C0[0 0 0 0]/C1[0 0.5 0 0]', 'CS7', ['CS7']],
    ['a different tint', '/C0[0 0 0 0]/C1[0 0.4 0 0]', 'CS1', ['CS1', 'CS7']],
    ['a further function entry', '/C0[0 0 0 0]/C1[0 0.5 0 0]/Range[0 1 0 1 0 1 0 1]', 'CS1', ['CS1', 'CS7']],
    ['a fifth component', '/C0[0 0 0 0]/C1[0 0.5 0 0 0]', 'CS1', ['CS1', 'CS7']],
    ['the function entries in another order', '/C1[0 0.5 0 0]/C0[0 0 0 0]', 'CS7', ['CS7']],
    ['a component past any real a save writes', `/C0[0 0 0 0]/C1[0 1${'0'.repeat(39)}.0 0 0]`, 'CS1', ['CS1', 'CS7']],
  ])('reuses a name the page resources already give the same separation, with %s', (_, components, name, names) => {
    const spot = `[/Separation /Spot /DeviceCMYK <</FunctionType 2/Domain[0 1]${components}/N 1>>]`;
    const document = load(page(`/Contents 4 0 R/Resources<</ColorSpace<</CS7 ${spot}>>>>`));
    document.page(0).appendContent(builder => {
      builder.fillColor(document.separation({ name: 'Spot', alternate: cmyk(0, 0.5, 0, 0) }), 1);
    });
    expect([content(document, 5), keys(entry(document, pdfDictionary(document.page(0).resources()), 'ColorSpace')).toSorted()]).toStrictEqual([
      `q\n/${name} cs\n1 scn\nQ\n`,
      names,
    ]);
  });

  it('reuses the first of two names the page gives the same separation', () => {
    const spot = '[/Separation /Spot /DeviceCMYK <</FunctionType 2/Domain[0 1]/C0[0 0 0 0]/C1[0 0.5 0 0]/N 1>>]';
    const document = load(page(`/Contents 4 0 R/Resources<</ColorSpace<</CS7 ${spot}/CS8 ${spot}>>>>`));
    document.page(0).appendContent(builder => {
      builder.fillColor(document.separation({ name: 'Spot', alternate: cmyk(0, 0.5, 0, 0) }), 1);
    });
    expect(content(document, 5)).toBe('q\n/CS7 cs\n1 scn\nQ\n');
  });

  // A separation is written with five fraction digits, so a tint matches an existing one when both round to the same five digits.
  it.each([
    ['0.12345', 0.123454, 'CS7', ['CS7']],
    ['0.12345', 0.123456, 'CS1', ['CS1', 'CS7']],
    ['0.12346', 0.123456, 'CS7', ['CS7']],
  ])('compares an existing tint of %s with a tint of %d as written', (existing, tint, name, names) => {
    const spot = `[/Separation /Spot /DeviceCMYK <</FunctionType 2/Domain[0 1]/C0[0 0 0 0]/C1[0 ${existing} 0 0]/N 1>>]`;
    const document = load(page(`/Contents 4 0 R/Resources<</ColorSpace<</CS7 ${spot}>>>>`));
    document.page(0).appendContent(builder => {
      builder.fillColor(document.separation({ name: 'Spot', alternate: cmyk(0, tint, 0, 0) }), 1);
    });
    expect([content(document, 5), keys(entry(document, pdfDictionary(document.page(0).resources()), 'ColorSpace')).toSorted()]).toStrictEqual([
      `q\n/${name} cs\n1 scn\nQ\n`,
      names,
    ]);
  });

  // ISO 32000-1:2008, 7.3.5: a name byte that is not a regular character, or is NUMBER SIGN, is written as a # escape, which content names the builder writes never carry.
  it.each([
    ['an escaped solidus', 'CS#2FSpot', 'CS1', ['CS/Spot', 'CS1']],
    ['an escaped space', 'CS#207', 'CS1', ['CS 7', 'CS1']],
    ['an escaped number sign', 'CS#237', 'CS1', ['CS#7', 'CS1']],
    ['an escaped regular character', 'C#537', 'CS7', ['CS7']],
    ['an escaped control byte', 'CS#1F7', 'CS1', ['CS\u001F7', 'CS1']],
    ['an escaped byte past the printable range', 'CS#7F7', 'CS1', ['CS1', 'CS\u007F7']],
    ['the first printable byte', 'CS!7', 'CS!7', ['CS!7']],
    ['the last printable byte', 'CS~7', 'CS~7', ['CS~7']],
  ])('reuses the name of the same separation only when its key needs no escape, given %s', (_, key, name, names) => {
    const spot = '[/Separation /Spot /DeviceCMYK <</FunctionType 2/Domain[0 1]/C0[0 0 0 0]/C1[0 0.5 0 0]/N 1>>]';
    const document = load(page(`/Contents 4 0 R/Resources<</ColorSpace<</${key} ${spot}>>>>`));
    document.page(0).appendContent(builder => {
      builder.fillColor(document.separation({ name: 'Spot', alternate: cmyk(0, 0.5, 0, 0) }), 1);
    });
    expect([content(document, 5), keys(entry(document, pdfDictionary(document.page(0).resources()), 'ColorSpace')).toSorted()]).toStrictEqual([
      `q\n/${name} cs\n1 scn\nQ\n`,
      names,
    ]);
  });

  it.each([0.5, 0.12345, 0.123456, 1 / 3, 0.000004])(
    'reuses the name of a separation of tint %d an earlier save wrote, after the file is loaded again',
    tint => {
      const first = load(page('/Contents 4 0 R/Resources<<>>'));
      first.page(0).appendContent(builder => {
        builder.fillColor(first.separation({ name: 'Spot', alternate: cmyk(0, tint, 0, 0) }), 1);
      });
      const reloaded = loadDocument(first.save().chunks);
      reloaded.page(0).appendContent(builder => {
        builder.fillColor(reloaded.separation({ name: 'Spot', alternate: cmyk(0, tint, 0, 0) }), 1);
      });
      expect(keys(resolved(reloaded, reloaded.page(0).resources().get(pdfName('ColorSpace').bytes)))).toStrictEqual(['CS1']);
    },
  );

  // ISO 32000-1:2008, 7.3.3: a save can write more fraction digits than the five the content is written with, so two states apart by less than those stay two.
  it('keeps the graphics states and colour spaces of the page as they are when appended content selects one that differs past the fifth fraction digit', () => {
    const spot = '[/Separation /Spot /DeviceCMYK <</FunctionType 2/Domain[0 1]/C0[0 0 0 0]/C1[0 0.500001 0 0]/N 1>>]';
    const document = load(page(`/Contents 4 0 R/Resources<</ExtGState<</Own<</ca 0.5>>>>/ColorSpace<</CS7 ${spot}>>>>`));
    for (const fillAlpha of [0.500003, 0.500004, 0.5, 0.500003]) {
      document.page(0).appendContent(builder => {
        builder.graphicsState({ fillAlpha });
        builder.fillColor(document.separation({ name: 'Spot', alternate: cmyk(0, 0.5, 0, 0) }), 1);
      });
    }
    const resources = loadDocument(document.save({ fractionDigits: 10 }).chunks)
      .page(0)
      .resources();
    expect(latin1Text(serializeObject(pdfDictionary(resources), { fractionDigits: 10 }))).toBe(
      `<</ExtGState<</Own<</ca 0.5>>/GS1<</ca 0.500003>>/GS2<</ca 0.500004>>>>/ColorSpace<</CS7${spot}>>>>`,
    );
  });

  it('leaves the resources a page inherits where they are when they name everything the appended content uses', () => {
    const pdf = buildPdf([
      {
        xref: 'classic',
        objects: [
          { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
          { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1/MediaBox[0 0 100 100]/Resources<</ExtGState<</Own<</ca 0.5>>>>>>>>' },
          { number: 3, body: '<</Type/Page/Parent 2 0 R>>' },
        ],
        trailer: '/Root 1 0 R',
      },
    ]);
    const document = loadDocument(pdf.bytes);
    document.page(0).appendContent(builder => {
      builder.graphicsState({ fillAlpha: 0.5 });
    });
    expect([object(document, 3), content(document, 4)]).toStrictEqual(['<</Type/Page/Parent 2 0 R/Contents 4 0 R>>', 'q\n/Own gs\nQ\n']);
  });

  it('writes a group drawn by two appends once and reuses its name', () => {
    const document = load(page('/Resources<<>>'));
    const group = document.group({ bbox: rect(pt(0), pt(0), pt(1), pt(1)) }, builder => {
      builder.path(path => path.rect(0, 0, 1, 1));
      builder.fill('nonzero');
    });
    for (let round = 0; round < 2; round++) {
      document.page(0).appendContent(builder => {
        builder.group(group, [1, 0, 0, 1, 0, 0]);
      });
    }
    expect(object(document, 3)).toBe('<</Type/Page/Parent 2 0 R/Resources<</XObject<</Fm1 5 0 R>>>>/Contents[6 0 R 7 0 R]>>');
    expect([content(document, 6), content(document, 7)]).toStrictEqual(['q\nq\n1 0 0 1 0 0 cm\n/Fm1 Do\nQ\nQ\n', 'q\nq\n1 0 0 1 0 0 cm\n/Fm1 Do\nQ\nQ\n']);
  });

  it('writes a nested group before the group that draws it, each once', () => {
    const document = load(page('/Resources<<>>'));
    const box = rect(pt(0), pt(0), pt(1), pt(1));
    const inner = document.group({ bbox: box }, builder => {
      builder.path(path => path.rect(0, 0, 1, 1));
      builder.fill('nonzero');
    });
    const outer = document.group({ bbox: box }, builder => {
      builder.group(inner, [1, 0, 0, 1, 0, 0]);
    });
    document.page(0).appendContent(builder => {
      builder.group(outer, [1, 0, 0, 1, 0, 0]);
      builder.group(inner, [1, 0, 0, 1, 0, 0]);
    });
    expect([object(document, 3), objectText(entry(document, entry(document, document.get(pdfReference(6, 0)), 'Resources'), 'XObject'))]).toStrictEqual([
      '<</Type/Page/Parent 2 0 R/Resources<</XObject<</Fm1 6 0 R/Fm2 5 0 R>>>>/Contents 7 0 R>>',
      '<</Fm1 5 0 R>>',
    ]);
  });

  // Table 145: a soft mask is an image of its own, so images whose masks are alike can name one object.
  it('writes one soft mask for images whose masks are alike, in one append or across several', () => {
    const document = load(page('/Resources<<>>'));
    const first = maskedImage(document, 1, { width: 2, height: 1 });
    const second = maskedImage(document, 2, { width: 2, height: 1 });
    // The same samples in another layout are another mask.
    const tall = maskedImage(document, 3, { width: 1, height: 2 });
    const third = maskedImage(document, 4, { width: 2, height: 1 });
    drawImages(document, [first, second, tall]);
    drawImages(document, [third]);
    const [one, two, other, four] = masksNamed(document);
    expect([two === one, other === one, four === one]).toStrictEqual([true, false, true]);
  });

  it.each<[string, (document: LoadedDocument, mask: PdfReference) => void]>([
    [
      'edited',
      (document, mask) => {
        document.set(mask, document.get(mask));
      },
    ],
    [
      'deleted',
      (document, mask) => {
        document.delete(mask);
      },
    ],
  ])('writes a soft mask again once the one it would share was %s', (_, change) => {
    const document = load(page('/Resources<<>>'));
    const size = { width: 2, height: 1 };
    drawImages(document, [maskedImage(document, 1, size)]);
    const [written = 0] = masksNamed(document);
    change(document, pdfReference(written, 0));
    drawImages(document, [maskedImage(document, 2, size)]);
    drawImages(document, [maskedImage(document, 3, size)]);
    const [, again, shared] = masksNamed(document);
    expect([again === written, shared === again]).toStrictEqual([false, true]);
  });

  it('walks the names a page gives as often for an append naming twenty resources as for one naming two', () => {
    expect(crowdWalks(20)).toBe(crowdWalks(2));
  });

  it('passes the names a page already uses once, and not once for each new name', () => {
    const { document, groups } = crowdedPage(20);
    using has = vi.spyOn(Set.prototype, 'has');
    drawGroups(document, groups);
    const probes = has.mock.contexts.filter(context => atLeastCrowd(context)).length;
    expect(probes).toBeLessThanOrEqual(CROWD + 2 * groups.length);
    expect(keys(resolved(document, document.page(0).resources().get(pdfName('XObject').bytes))).slice(CROWD, CROWD + 2)).toStrictEqual(['Fm51', 'Fm52']);
  });
});

// A grey image of one `level` with a two-sample soft mask of the given size.
const maskedImage = (document: LoadedDocument, level: number, size: { width: number; height: number }): PdfImage =>
  document.image({
    width: 1,
    height: 1,
    colorSpace: 'DeviceGray',
    bitsPerComponent: 8,
    samples: Uint8Array.of(level),
    softMask: { ...size, samples: Uint8Array.of(10, 200) },
  });

const drawImages = (document: LoadedDocument, images: ReadonlyArray<PdfImage>): void => {
  document.page(0).appendContent(builder => {
    for (const image of images) {
      builder.image(image, [1, 0, 0, 1, 0, 0]);
    }
  });
};

// The object number of the soft mask of each image the first page names, in the order of the page's names.
const masksNamed = (document: LoadedDocument): Array<number> => {
  const images = resolved(document, document.page(0).resources().get(pdfName('XObject').bytes));
  return keys(images).map(name => {
    const image = entry(document, images, name);
    const mask = image.kind === 'stream' ? image.dictionary.get(pdfName('SMask').bytes) : undefined;
    return mask?.kind === 'reference' ? mask.objectNumber : 0;
  });
};

const CROWD = 50;

const atLeastCrowd = (collection: unknown): boolean =>
  typeof collection === 'object' && collection !== null && 'size' in collection && typeof collection.size === 'number' && collection.size >= CROWD;

// A page whose XObject resources already use the names Fm1 to Fm50, and `count` groups of its document.
const crowdedPage = (count: number): { document: LoadedDocument; groups: Array<PdfGroup> } => {
  const names = Array.from({ length: CROWD }, (_, index) => `/Fm${String(index + 1)} 4 0 R`).join('');
  const document = load(page(`/Resources<</XObject<<${names}>>>>`));
  const groups = Array.from({ length: count }, () =>
    document.group({ bbox: rect(pt(0), pt(0), pt(1), pt(1)) }, builder => {
      builder.path(path => path.rect(0, 0, 1, 1));
      builder.fill('nonzero');
    }),
  );
  return { document, groups };
};

const drawGroups = (document: LoadedDocument, groups: ReadonlyArray<PdfGroup>): void => {
  document.page(0).appendContent(builder => {
    for (const group of groups) {
      builder.group(group, [1, 0, 0, 1, 0, 0]);
    }
  });
};

// How many times a redraw of `count` groups a page already names walks a dictionary as large as its XObject category.
const crowdWalks = (count: number): number => {
  const { document, groups } = crowdedPage(count);
  drawGroups(document, groups);
  using entries = vi.spyOn(PdfDictionaryEntries.prototype, 'entries');
  drawGroups(document, groups);
  return entries.mock.contexts.filter(context => atLeastCrowd(context)).length;
};

// A page of 20 by 20 points with one content stream for each of `streams`, before anything is appended.
const pageWith = (...streams: ReadonlyArray<string>): LoadedDocument =>
  load([
    { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1/MediaBox[0 0 20 20]>>' },
    { number: 3, body: `<</Type/Page/Parent 2 0 R/Resources<<>>/Contents[${streams.map((_, index) => `${String(4 + index)} 0 R`).join(' ')}]>>` },
    ...streams.map((stream, index) => ({ number: 4 + index, body: streamBody('', stream) })),
  ]);

// An inline image of four samples in the space /Z, whose 12 bytes hold an EI after the fourth, where one component a sample ends them.
const namedImage = (samples: string): string => `BI /W 4 /H 1 /BPC 8 /CS /Z ID ${samples}\nEI`;

// A page with the content given, whose resources name `space` /Z.
const pageInSpace = (space: string, content: string): LoadedDocument =>
  load([
    { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1/MediaBox[0 0 20 20]>>' },
    { number: 3, body: '<</Type/Page/Parent 2 0 R/Resources<</ColorSpace<</Z 5 0 R>>>>/Contents 4 0 R>>' },
    { number: 4, body: streamBody('', content) },
    { number: 5, body: space },
  ]);

// The reason an append that draws nothing is refused on a page with these streams, or the page's content after it.
const contentAfter = (...existing: ReadonlyArray<string>): string => {
  const document = pageWith(...existing);
  const outcome = builtOutcome(document, () => undefined);
  return outcome === 'accepted' ? pageContent(document, 0) : outcome;
};

// Whether a byte of a 20 by 20 render lies in the square 10 10 5 5: rows 5 to 9 from the top and columns 10 to 14.
const inSquare = (index: number): boolean => {
  const [column, row] = [Math.floor(index / 4) % 20, Math.floor(index / 80)];
  return column >= 10 && column < 15 && row >= 5 && row < 10;
};

describe('isolating the page’s own content', () => {
  // ISO 32000-1:2008, 8.4.2: q and Q occur in balanced pairs; a path is outside the graphics state (8.4.1), a text object ends with ET (9.4.1), and a marked-content sequence begun in a text object ends in it (14.6.1).
  it.each([
    ['balanced content', 'q 1 w Q', 'q\n', 'Q\n'],
    ['a save left open after a transform', '.5 0 0 .5 0 0 cm q', 'q\n', 'Q\nQ\n'],
    ['one restore too many before a transform', 'Q .5 0 0 .5 0 0 cm', 'q\nq\n', 'Q\n'],
    ['restores too many and a save left open', 'q Q Q Q q', 'q\nq\nq\n', 'Q\nQ\n'],
    ['a path not painted', '0 0 20 20 re', 'q\n', 'n\nQ\n'],
    ['a text object left open', 'BT 1 0 0 1 5 5 Tm', 'q\n', 'ET\nQ\n'],
    ['marked content left open outside and inside a text object', '/A BMC /B BMC BT /C BMC', 'q\n', 'EMC\nET\nEMC\nEMC\nQ\n'],
    ['ends of nothing it began', 'EMC ET', 'q\n', 'Q\n'],
    ['an operator in a string and in a comment', '(q) pop % q', 'q\n', 'Q\n'],
  ])('ends what %s leaves open', (_, existing, before, after) => {
    expect(contentAfter(existing)).toBe(`${before}${existing}\n${after}q\nQ\n`);
  });

  // ISO 32000-1:2008, 8.9.7: BI and ID bracket an image's parameters, and its data lies between ID and EI, so what follows an image without one of them is read as part of it.
  it.each([
    ['an inline image', ['BI /W 1 /H 1 /BPC 8 /CS /G ID a EI q'], 'q\nBI /W 1 /H 1 /BPC 8 /CS /G ID a EI q\nQ\nQ\nq\nQ\n'],
    ['an inline image with no EI', ['BI /W 1 /H 1 /BPC 8 /CS /G ID a'], 'ValidationError page-content-unchecked'],
    ['an inline image with no EI before another stream', ['BI /W 1 /H 1 /BPC 8 /CS /G ID a', ' q Q'], 'ValidationError page-content-unchecked'],
    [
      'an inline image whose EI is in a later stream',
      ['BI /W 3 /H 1 /BPC 8 /CS /G ID a', ' q', ' EI q'],
      'q\nBI /W 3 /H 1 /BPC 8 /CS /G ID a q EI q\nQ\nQ\nq\nQ\n',
    ],
    ['an inline image with no ID', ['BI /W 1'], 'ValidationError page-content-unchecked'],
    ['an inline image with an operator before any ID', ['BI /W 1 1 w EI'], 'ValidationError page-content-unchecked'],
  ])('isolates content with %s or refuses it', (_, streams, expected) => {
    expect(contentAfter(...streams)).toBe(expected);
  });

  describe('with inline images whose space the page’s resources name', () => {
    const misread = namedImage('abcd EI<ggg>');

    // ISO 32000-1:2008, 8.9.7: the image's CS names a space of the page's ColorSpace resources, whose components measure its data.
    it('reads content and raw appended content by the components of the space', () => {
      const calibrated = pageInSpace('[/CalRGB<</WhitePoint[0.9505 1 1.089]>>]', misread);
      expect(builtOutcome(calibrated, () => undefined)).toBe('accepted');
      expect(pageContent(calibrated, 0)).toBe(`q\n${misread}\nQ\nq\nQ\n`);
      expect(rawAppend(pageInSpace('/DeviceRGB', 'n'), `q ${misread} Q`, true)).toBe('accepted');
      // A q among the samples is no save, and one after them is.
      const save = namedImage('abcd EI q xx');
      expect(['/DeviceRGB', '/DeviceGray'].map(space => rawAppend(pageInSpace(space, 'n'), save, true))).toStrictEqual([
        'accepted',
        'ValidationError raw-content-unchecked',
      ]);
    });

    it('reads content it isolated again once an edit gives the space another number of components', () => {
      const content = namedImage('abcd EI q xx');
      const after = (space: string): string => {
        const document = pageInSpace('/DeviceRGB', content);
        document.page(0).appendContent(drawn(2));
        document.set(pdfReference(5, 0), pdfName(space));
        document.page(0).appendContent(drawn(3));
        return pageContent(document, 0);
      };
      const [isolated, two, three] = [`q\n${content}\nQ\n`, 'q\n2 w\nQ\n', 'q\n3 w\nQ\n'];
      // Of one component, the content leaves the q after its image open.
      expect(['CalRGB', 'DeviceGray'].map(space => after(space))).toStrictEqual([`${isolated}${two}${three}`, `q\n${isolated}${two}\nQ\nQ\n${three}`]);
    });

    // Of one component, the content appended first selects a graphics state after its image, whose overprint settings a paint after it would inherit.
    it('takes raw content to leave the overprint settings alone only while the space has the number of components it was read with', () => {
      const outcomes = ['CalRGB', 'DeviceGray'].map(space => {
        const document = pageInSpace('/DeviceRGB', 'n');
        const first = rawAppend(document, `BI /W 8 /H 1 /BPC 8 /CS /Z ID abcdefgh EI /G gs xxxxxx\nEI`, true);
        document.set(pdfReference(5, 0), pdfName(space));
        return [first, rawAppend(document, '0 0 5 5 re f', false)];
      });
      expect(outcomes).toStrictEqual([
        ['accepted', 'accepted'],
        ['accepted', 'ValidationError raw-content-unchecked'],
      ]);
    });
  });

  it('follows the content across the streams of the page', () => {
    const document = pageWith('q 2 0 0 2 0 0 cm', '\nQ q', '\n0 0 5 5 re');
    document.page(0).appendContent(latin1Bytes('n'));
    expect(pageContent(document, 0)).toBe('q\nq 2 0 0 2 0 0 cm\nQ q\n0 0 5 5 re\nn\nQ\nQ\nn');
  });

  // ISO 32000-1:2008, Annex C, Table C.1: at most 28 levels of q.
  it('wraps the page’s own content once however often content is appended', () => {
    const document = pageWith('1 w');
    for (let width = 2; width <= 41; width++) {
      document.page(0).appendContent(drawn(width));
    }
    const appended = Array.from({ length: 40 }, (_, index) => `q\n${String(index + 2)} w\nQ\n`);
    expect(pageContent(document, 0)).toBe(`q\n1 w\nQ\n${appended.join('')}`);
  });

  // Raw content is written as given, so the next append isolates it, alone.
  it('wraps raw content once each and drawn content never', () => {
    const document = pageWith('1 w');
    const add = document.page(0);
    add.appendContent(latin1Bytes('2 w'));
    add.appendContent(latin1Bytes('3 w'), { isolate: false });
    add.appendContent(drawn(4), { isolate: false });
    add.appendContent(latin1Bytes('5 w'));
    add.appendContent(drawn(6));
    add.appendContent(drawn(7), { isolate: false });
    add.appendContent(drawn(8));
    expect(pageContent(document, 0)).toBe('q\n1 w\nQ\nq\n2 w\n3 w\nq\n4 w\nQ\n\nQ\nq\n5 w\nQ\nq\n6 w\nQ\n\nq\n7 w\nQ\nq\n8 w\nQ\n');
  });

  it.each<[string, (document: LoadedDocument) => void, string]>([
    [
      'a stream it isolated is replaced',
      document => {
        document.replaceStreamData(pdfReference(4, 0), latin1Bytes('9 w q'), { filter: 'FlateDecode' });
      },
      'q\nq\n9 w q\nQ\nq\n2 w\nQ\n\nQ\nQ\nq\n3 w\nQ\n',
    ],
    [
      'its Contents is cut short',
      document => {
        const value = document.get(pdfReference(3, 0));
        if (value.kind === 'dictionary') {
          value.entries.set(pdfName('Contents').bytes, pdfReference(4, 0));
          document.set(pdfReference(3, 0), value);
        }
      },
      'q\n1 w\nQ\nq\n3 w\nQ\n',
    ],
    [
      'an unrelated object is added',
      document => {
        document.object(pdfName('Other'));
      },
      'q\n1 w\nQ\nq\n2 w\nQ\nq\n3 w\nQ\n',
    ],
  ])('reads the page’s content again only when an edit changed it, as when %s', (_, edit, expected) => {
    const document = pageWith('1 w');
    document.page(0).appendContent(drawn(2));
    edit(document);
    document.page(0).appendContent(drawn(3));
    expect(pageContent(document, 0)).toBe(expected);
  });

  // ISO 32000-1:2008, Annex C, Table C.1: 28 levels, one of them the q every isolation writes.
  it.each([
    ['27 restores too many', 'Q '.repeat(27), `${'q\n'.repeat(28)}${'Q '.repeat(27)}\nQ\nq\nQ\n`],
    ['28 restores too many', 'Q '.repeat(28), 'ValidationError page-content-unchecked'],
    ['a string that does not end', '1 w (abc', 'ValidationError page-content-unchecked'],
  ])('isolates content with %s or refuses it', (_, existing, expected) => {
    expect(contentAfter(existing)).toBe(expected);
  });

  // The default maxNesting is 256, an operator takes at most 16,384 operands, an array holds at most 16,384 values with itself counted, and a token at most 65,536 bytes.
  it.each([
    ['nested arrays', (count: number): string => `${'['.repeat(count)}${']'.repeat(count)} TJ`, 256],
    ['operands', (count: number): string => `${'0 '.repeat(count)}w`, 16_384],
    ['values in an array', (count: number): string => `[${'0 '.repeat(count - 1)}] TJ`, 16_384],
    ['bytes in a token', (count: number): string => `/${'a'.repeat(count - 1)} gs`, 65_536],
  ])('isolates content at the limit on %s and refuses content past it', (_, existing, limit) => {
    expect([limit, limit + 1].map(count => contentAfter(existing(count)))).toStrictEqual([
      `q\n${existing(limit)}\nQ\nq\nQ\n`,
      'ValidationError page-content-unchecked',
    ]);
  });

  it('decodes no more of the page’s content than maxDecodedBytes', () => {
    const source = pageWith('1 w', '\n2 w').save().toBytes();
    const append = (maxDecodedBytes: number): void => {
      loadDocument(source, { maxDecodedBytes }).page(0).appendContent(latin1Bytes('n'));
    };
    expect(() => {
      append(7);
    }).not.toThrow();
    expect(() => {
      append(6);
    }).toThrow(ResourceLimitError);
    expect(() => {
      append(6);
    }).toThrow(expect.objectContaining({ reason: 'max-decoded-bytes' }));
  });

  it('refuses a page with a stream it cannot decode, leaving the page as it was, unless asked not to isolate', () => {
    const document = load([...page('/Contents 9 0 R/Resources<<>>'), { number: 9, body: streamBody('/Filter/Unknown', 'abc') }]);
    const before = object(document, 3);
    expect([rawAppend(document, 'n', true), object(document, 3), rawAppend(document, 'n', false), object(document, 3)]).toStrictEqual([
      'ValidationError page-content-unchecked',
      before,
      'accepted',
      '<</Type/Page/Parent 2 0 R/Contents[9 0 R 10 0 R]/Resources<<>>>>',
    ]);
  });

  it('compresses the operators that end very many saves', () => {
    const document = pageWith('q '.repeat(10_000));
    document.page(0).appendContent(latin1Bytes('n'));
    expect([pageContent(document, 0), document.save().toBytes().length < 25_000]).toStrictEqual([`q\n${'q '.repeat(10_000)}\n${'Q\n'.repeat(10_001)}n`, true]);
  });

  describe('properties', () => {
    it('draws appended content in the initial state over whatever the page draws', async () => {
      const operators = ['q', 'Q', '.5 0 0 .5 3 3 cm', '0 0 8 8 re W n', 'BT', 'ET', '/A BMC', 'EMC', '0 0 12 6 re', 'f', '1 0 0 rg'];
      await fc.assert(
        fc.property(fc.array(fc.constantFrom(...operators), { maxLength: 14 }), fc.integer({ min: 0, max: 14 }), (existing, cut) => {
          const document = pageWith(existing.slice(0, cut).join(' '), `\n${existing.slice(cut).join(' ')}`);
          const before = renderPage(document, 0, { size: { kind: 'resolution', pixelsPerInch: 72 } }).rgba;
          document.page(0).appendContent(latin1Bytes('0 0 1 rg 10 10 5 5 re f'));
          const after = renderPage(document, 0, { size: { kind: 'resolution', pixelsPerInch: 72 } }).rgba;
          // An unmatched Q restores the page's first state once a q stands before the content, where a reader ignored it before, so only the square is told then.
          let depth = 0;
          const unmatched = existing.some(operator => {
            depth += operator === 'q' ? 1 : operator === 'Q' ? -1 : 0;
            return depth < 0;
          });
          const blue = [0, 0, 255, 255];
          const expected = Array.from(before, (value, index) => (inSquare(index) ? blue[index % 4] : value));
          const shown = Array.from(after, (value, index) => (unmatched && !inSquare(index) ? expected[index] : value));
          expect(shown).toStrictEqual(expected);
        }),
      );
    });
  });
});

describe('appending to malformed pages', () => {
  it.each([
    ['a direct dictionary', '/Contents<<>>'],
    ['an integer', '/Contents 5'],
  ])('refuses a page whose Contents is %s, naming the page', (_, contents) => {
    const document = load(page(`${contents}/Resources<<>>`));
    expect(() => {
      document.page(0).appendContent(latin1Bytes('n'));
    }).toThrow(ParseError);
    expect(() => {
      document.page(0).appendContent(latin1Bytes('n'));
    }).toThrow(/page 3 0 R/u);
  });

  it('refuses a page object replaced by a non-dictionary', () => {
    const document = load(page('/Resources<<>>'));
    const view = document.page(0);
    document.set(pdfReference(3, 0), pdfName('Page'));
    expect(() => {
      view.appendContent(latin1Bytes('n'));
    }).toThrow(ParseError);
  });

  // Content that needs no resources is still appended, and the Resources the page names is left as it was.
  it.each([
    ['does not parse', '<</A [ 1 2'],
    ['is not a dictionary', '[1 2]'],
  ])('appends content that needs no resources to a page whose Resources %s', (_, body) => {
    const bytes = buildPdf([
      {
        xref: 'classic',
        objects: [{ number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' }, ...page('/Contents 4 0 R/Resources 9 0 R'), { number: 9, body }],
        trailer: '/Root 1 0 R',
      },
    ]).bytes;
    const document = loadDocument(bytes);
    document.page(0).appendContent(latin1Bytes('0 0 m 5 5 l S'));
    document.page(0).appendContent(builder => {
      builder.fillColor(cmyk(0, 0, 0, 1));
      builder.path(path => path.rect(0, 0, 10, 10));
      builder.fill('nonzero');
    });
    const saved = loadDocument(document.save().toBytes());
    expect([
      pageContent(saved, 0),
      objectText(saved.get(pdfReference(3, 0))),
      outcome(() => object(saved, 9)),
      outcome(() => objectText({ kind: 'dictionary', entries: saved.page(0).resources() })),
    ]).toStrictEqual([
      'q\n0 0 m 10 10 l S\nQ\nq\n0 0 m 5 5 l S\nQ\nq\n0 0 0 1 k\n0 0 10 10 re\nf\nQ\n',
      expect.stringMatching(/\/Resources 9 0 R>>$/u),
      outcome(() => object(loadDocument(bytes), 9)),
      'ParseError',
    ]);
  });

  it('writes a single stream, with no q and Q wrapper, after an empty Contents array', () => {
    const document = load(page('/Contents[]/Resources<<>>'));
    document.page(0).appendContent(latin1Bytes('n'));
    expect([object(document, 3), content(document, 5)]).toStrictEqual(['<</Type/Page/Parent 2 0 R/Contents 5 0 R/Resources<<>>>>', 'n']);
  });
});

describe('properties', () => {
  // How the page holds its existing streams: object 4 alone, or object 4 followed by object 10, whose operators differ.
  const second = { number: 10, body: streamBody('', '\n2 w') };
  const shapes = {
    absent: { extra: '', objects: [] },
    stream: { extra: '/Contents 4 0 R', objects: [] },
    array: { extra: '/Contents[4 0 R 10 0 R]', objects: [second] },
    indirect: { extra: '/Contents 9 0 R', objects: [{ number: 9, body: '[4 0 R 10 0 R]' }, second] },
  } as const;
  const original = { absent: '', stream: '0 0 m 10 10 l S', array: '0 0 m 10 10 l S\n2 w', indirect: '0 0 m 10 10 l S\n2 w' } as const;

  it('adds content after the existing streams, leaving them and an indirect Contents array unchanged', async () => {
    await fc.assert(
      fc.property(
        fc.constantFrom('absent', 'stream', 'array', 'indirect'),
        fc.boolean(),
        fc.constantFrom('n', '1 w', '0 0 1 1 re W n'),
        (shape, isolate, raw) => {
          const { extra, objects } = shapes[shape];
          const document = load([...page(`${extra}/Resources<<>>`), ...objects]);
          const written = (): Array<string> =>
            [4, ...objects.map(item => item.number)].flatMap(number => [object(document, number), content(document, number)]);
          const before = written();
          document.page(0).appendContent(latin1Bytes(raw), { isolate });
          const contents = entry(document, document.get(pdfReference(3, 0)), 'Contents');
          const streams = contents.kind === 'array' ? contents.items : [contents];
          const decoded = streams.map(stream => latin1Text(streamBytes(resolved(document, stream)))).join('');
          const existing = original[shape];
          const expected = existing === '' ? raw : isolate ? `q\n${existing}\nQ\n${raw}` : `${existing}\n${raw}`;
          const depth = [...decoded.matchAll(/\b[qQ]\b/gu)].reduce((level, [operator]) => level + (operator === 'q' ? 1 : -1), 0);
          expect([decoded, depth, written()]).toStrictEqual([expected, 0, before]);
        },
      ),
    );
  });
});

describe('appending content when the budget runs out', () => {
  // A page whose dictionary holds a 64 KiB comment, so that every parse of it is expensive and, with the cache off, every read of it parses it again, and whose indirect Contents array, which only appending reads, holds a 256 KiB comment.
  const padding = `%${'x'.repeat(64 * 1024)}\n`;
  const longPadding = `%${'x'.repeat(256 * 1024)}\n`;
  const pages = buildPdf([
    {
      xref: 'classic',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
        { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
        { number: 3, body: `<</Type/Page/Parent 2 0 R${padding}/MediaBox[0 0 612 792]/Resources<<>>/Contents 5 0 R>>` },
        { number: 4, body: streamBody('', '0 0 1 1 re f') },
        { number: 5, body: `[${longPadding}4 0 R]` },
      ],
      trailer: '/Root 1 0 R',
    },
  ]).bytes;

  // What one budget gives: loading refused, the content appended, or the call refused with the edits and objects that remain afterwards.
  const attempt = (budget: number, content: Uint8Array | ((builder: ContentBuilder) => void)): string => {
    let document: LoadedDocument;
    try {
      document = loadDocument(pages, { maxProcessedBytes: budget, parsedObjectCacheBytes: 0 });
    } catch (error: unknown) {
      return `load refused: ${error instanceof ResourceLimitError ? error.reason : String(error)}`;
    }
    const objects = internalsOf(document)?.objects;
    const before = objects?.size;
    try {
      document.page(0).appendContent(content);
      return 'appended';
    } catch (error: unknown) {
      return `refused: ${error instanceof ResourceLimitError ? error.reason : String(error)}, ${String(objects?.changes.size)} edits, ${String((objects?.size ?? 0) - (before ?? 0))} objects added`;
    }
  };

  it.each([
    { kind: 'raw content', content: latin1Bytes('0 0 1 1 re f') },
    {
      kind: 'drawn content',
      content: (builder: ContentBuilder): void => {
        builder.path(path => path.rect(0, 0, 1, 1));
        builder.fill('nonzero');
      },
    },
  ])('leaves no object or edit behind when the budget runs out part way through $kind', ({ content }) => {
    // Budgets from less than loading needs to well past what the call needs, in steps of a quarter of a page parse.
    const budgets = Array.from({ length: 64 }, (_, step) => (64 + 16 * step) * 1024);
    expect(new Set(budgets.map(budget => attempt(budget, content)))).toStrictEqual(
      new Set(['load refused: max-processed-bytes', 'refused: max-processed-bytes, 0 edits, 0 objects added', 'appended']),
    );
  });
});
