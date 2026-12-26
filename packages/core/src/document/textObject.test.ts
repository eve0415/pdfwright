import type { OpenTypeFont } from '../font/fontFile/parseOpenTypeFont.ts';
import type { ContentBuilder, PathBuilder } from './contentBuilder.ts';
import type { PdfFont } from './fontRecord.ts';
import type { TextBuilder } from './textObject.ts';

import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { MissingGlyphError, ValidationError } from '../error/validationError.ts';
import { inflateZlib } from '../flate/inflate.ts';
import { embedFont } from '../font/embed/embedFont.ts';
import { parseOpenTypeFont } from '../font/fontFile/parseOpenTypeFont.ts';
import { md5 } from '../hash/md5.ts';
import { extractText } from '../inspect/text/extractText.ts';
import { matchText } from '../inspect/text/matchText.ts';
import { pt } from '../length/length.ts';
import { contiguousStreamBytes } from '../object/streamBytes.ts';
import { buildPdf, latin1Text } from '../testing/pdfBuilder.ts';
import { syntheticTrueType } from '../testing/syntheticTrueType.ts';

import { cmyk, gray } from './color.ts';
import { loadDocument } from './loadDocument.ts';
import { createDocument } from './pdfDocument.ts';
import { rect } from './rect.ts';
import { entry, objectText, pageContent, pageResource, resolved, streamBytes } from './testing/inspectSaved.ts';

// 2048 units to the em, so widths in text space are fractions. U+0020 and U+00A0 share glyph 3; U+20BB7 is astral; U+00AD (soft hyphen) and U+200B are mapped, U+200D (zero width joiner) is not.
const FONT = parseOpenTypeFont(
  syntheticTrueType({
    name: 'TextTest-Regular',
    unitsPerEm: 2048,
    glyphs: [
      { advance: 1024, box: [100, 0, 900, 1400] },
      { advance: 1229, box: [20, 0, 1200, 1434] },
      { advance: 1100, box: [100, 0, 950, 1434] },
      { advance: 512 },
      { advance: 2048, box: [50, -200, 2000, 1800] },
      { advance: 683, box: [60, 500, 600, 600] },
      { advance: 0 },
      { advance: 1900, box: [60, -100, 1800, 1700] },
    ],
    characters: [
      [0x41, 1],
      [0x42, 2],
      [0x20, 3],
      [0xa0, 3],
      [0x2_0b_b7, 4],
      [0xad, 5],
      [0x20_0b, 6],
      [0x84_5b, 7],
    ],
    variations: [{ selector: 0xe_01_00, defaults: [0x84_5b], glyphs: [] }],
  }),
);

const digest = (bytes: Uint8Array): string => [...md5(bytes)].map(byte => byte.toString(16).padStart(2, '0')).join('');

const PAGE = { mediaBox: rect(pt(0), pt(0), pt(400), pt(300)) };

// The content a created page holds after `render`, as its saved file gives it back.
const drawn = (render: (content: ContentBuilder, font: PdfFont) => void, font: OpenTypeFont = FONT): string => {
  const document = createDocument();
  const handle = embedFont(document, font);
  document.addPage(PAGE).draw(content => {
    render(content, handle);
  });
  return pageContent(loadDocument(document.save().toBytes()), 0);
};

// A saved document whose page drew nothing, after a draw that showed text and then threw when `fail` is set; a draw that did not throw would leave its content in the file.
const failedDrawSave = (fail: boolean): Uint8Array => {
  const document = createDocument({ fileIdentifier: [Uint8Array.of(1), Uint8Array.of(2)] });
  const font = embedFont(document, FONT);
  const page = document.addPage(PAGE);
  if (fail) {
    try {
      page.draw(content => {
        content.text(text => {
          text.font(font, 9);
          text.show('A');
        });
        throw new RangeError('stop');
      });
    } catch {
      // The draw fails by design.
    }
  }
  return document.save().toBytes();
};

const refusedText = (content: ContentBuilder): void => {
  expect(() => {
    content.text(() => undefined);
  }).toThrow(expect.objectContaining({ name: 'ValidationError', reason: 'text-object' }));
};

// A saved document whose page `render` drew in one text object, read back.
const savedText = (render: (text: TextBuilder, font: PdfFont) => void, font: OpenTypeFont = FONT) => {
  const document = createDocument();
  const handle = embedFont(document, font);
  document.addPage(PAGE).draw(content => {
    content.text(text => {
      render(text, handle);
    });
  });
  return loadDocument(document.save().toBytes());
};

const glyphTexts = (document: ReturnType<typeof loadDocument>) =>
  extractText(document, 0).glyphs.map(glyph => [glyph.gid, glyph.text, glyph.notdef, glyph.reason ?? null] as const);

// The font's objects as a reader finds them through the page's F1: the dictionaries, the widths, the ToUnicode CMap, the CIDToGIDMap and the program.
const fontObjects = (document: ReturnType<typeof loadDocument>) => {
  const type0 = pageResource(document, 0, 'Font', 'F1');
  const descendants = entry(document, type0, 'DescendantFonts');
  const cidFont = resolved(document, descendants.kind === 'array' ? descendants.items[0] : undefined);
  const descriptor = entry(document, cidFont, 'FontDescriptor');
  return [
    objectText(type0),
    objectText(cidFont),
    objectText(entry(document, cidFont, 'W')),
    latin1Text(streamBytes(entry(document, type0, 'ToUnicode'))),
    [...streamBytes(entry(document, cidFont, 'CIDToGIDMap'))],
    [...streamBytes(entry(document, descriptor, 'FontFile2'))],
  ];
};

describe('content.text', () => {
  it('preserves the PDF bytes and per-glyph Unicode of text with only spacing marks', () => {
    const face = parseOpenTypeFont(
      syntheticTrueType({
        name: 'Spacing-Mark',
        glyphs: [{ advance: 500 }, { advance: 720 }, { advance: 290 }, { advance: 490 }],
        characters: [
          [0x9_15, 1],
          [0x9_3f, 2],
          [0x61, 3],
        ],
      }),
    );
    const document = createDocument({ fileIdentifier: [Uint8Array.of(1), Uint8Array.of(2)] });
    const font = embedFont(document, face);
    document.addPage(PAGE).draw(content => {
      content.text(text => {
        text.font(font, 20);
        text.show('किa');
      });
    });
    const bytes = document.save().toBytes();
    expect(digest(bytes)).toBe('fe5494d5f49549549383a92181726c0e');
    const page = extractText(loadDocument(bytes), 0);
    expect(page.actualText).toStrictEqual([]);
    expect(page.glyphs.map(glyph => [glyph.gid, glyph.toUnicode])).toStrictEqual([
      [1, 'क'],
      [2, 'ि'],
      [3, 'a'],
    ]);
  });

  it('keeps a spacing mark separate even when the font covers the composed glyph', () => {
    const face = parseOpenTypeFont(
      syntheticTrueType({
        name: 'Spacing-NFC',
        glyphs: [{ advance: 500 }, { advance: 600 }, { advance: 250 }, { advance: 920 }, { advance: 490 }],
        characters: [
          [0xb_92, 1],
          [0xb_d7, 2],
          [0xb_94, 3],
          [0x61, 4],
        ],
      }),
    );
    const input = '\u0b92\u0bd7a';
    const document = createDocument({ fileIdentifier: [Uint8Array.of(1), Uint8Array.of(2)] });
    const font = embedFont(document, face);
    document.addPage(PAGE).draw(content => {
      content.text(text => {
        text.font(font, 20);
        text.show(input);
      });
    });
    const bytes = document.save().toBytes();
    expect(digest(bytes)).toBe('c18834886eeb15de5b3ec2a70075c655');
    const page = extractText(loadDocument(bytes), 0);
    expect(page.actualText).toStrictEqual([]);
    expect(page.glyphs.map(glyph => [glyph.gid, glyph.toUnicode])).toStrictEqual([
      [1, '\u0b92'],
      [2, '\u0bd7'],
      [4, 'a'],
    ]);
    expect(face.textWidth(input, 1000)).toBe(1340);
  });

  it('writes the same content and font program for text without combining marks', () => {
    const document = createDocument({ fileIdentifier: [Uint8Array.of(1), Uint8Array.of(2)] });
    const font = embedFont(document, FONT);
    document.addPage(PAGE).draw(content => {
      content.text(text => {
        text.font(font, 11.5);
        text.matrix(1, 0.2, 0, 1, 10, 80);
        text.characterSpacing(1.25);
        text.horizontalScaling(85);
        for (const line of ['AB A', 'A\u{A0}B\u{20BB7}', '\u{845B}\u{E0100}A\u{AD}B\u{200B}']) {
          text.show(line);
          text.move(0, -12);
        }
      });
    });
    const saved = loadDocument(document.save().toBytes());
    const page = saved.get(saved.page(0).reference);
    const type0 = pageResource(saved, 0, 'Font', 'F1');
    const descendants = entry(saved, type0, 'DescendantFonts');
    if (descendants.kind !== 'array') {
      throw new Error('the embedded font has no CIDFont');
    }
    const descriptor = entry(saved, resolved(saved, descendants.items[0]), 'FontDescriptor');
    expect([digest(streamBytes(entry(saved, page, 'Contents'))), digest(streamBytes(entry(saved, descriptor, 'FontFile2')))]).toStrictEqual([
      'b92d911965ed7e99ee8e5b4e078b008d',
      'ebc86e410caad218d035508098275b3c',
    ]);
  });

  it('writes BT, Tf, Tm, Tj with two-byte codes, Td, Tc, Tz, Ts and ET, one operator to a line', () => {
    const content = drawn((page, font) => {
      page.text(text => {
        text.font(font, 9);
        text.matrix(1, 0, 0, 1, 72, 250.5);
        text.show('AB A');
        text.move(0, -12);
        text.characterSpacing(0.25);
        text.horizontalScaling(90);
        text.rise(-2);
        text.show('B');
      });
    });
    expect(content).toBe(
      ['q', 'BT', '/F1 9 Tf', '1 0 0 1 72 250.5 Tm', '<0001000200030001> Tj', '0 -12 Td', '0.25 Tc', '90 Tz', '-2 Ts', '<0002> Tj', 'ET', 'Q', ''].join('\n'),
    );
  });

  it('writes lengths as the document writes every number', () => {
    const content = drawn((page, font) => {
      page.text(text => {
        text.font(font, pt(12));
        text.move(pt(10), pt(-4 / 3));
        text.show('A');
      });
    });
    expect(content).toBe(['q', 'BT', '/F1 12 Tf', '10 -1.33333 Td', '<0001> Tj', 'ET', 'Q', ''].join('\n'));
  });

  it('lets colour and graphics state operators into a text object and refuses every other operation, and text in text', () => {
    const content = drawn((page, font) => {
      page.text(text => {
        page.fillColor(cmyk(0, 0, 0, 1));
        page.strokeColor(gray(0.5));
        page.graphicsState({ fillAlpha: 0.5 });
        text.font(font, 9);
        text.show('A');
        for (const refused of [
          () => {
            page.save();
          },
          () => {
            page.restore();
          },
          () => {
            page.transform(1, 0, 0, 1, 0, 0);
          },
          () => {
            page.path(path => path.rect(0, 0, 1, 1));
          },
          () => {
            page.fill('nonzero');
          },
          () => {
            page.stroke();
          },
          () => {
            page.clip('nonzero');
          },
          () => {
            page.lineWidth(1);
          },
          () => {
            page.text(() => undefined);
          },
        ]) {
          expect(refused).toThrow(ValidationError);
          expect(refused).toThrow(expect.objectContaining({ reason: 'text-object' }));
        }
      });
    });
    expect(content).toBe(['q', 'BT', '0 0 0 1 k', '0.5 G', '/GS1 gs', '/F1 9 Tf', '<0001> Tj', 'ET', 'Q', ''].join('\n'));
  });

  it('refuses show before font in each text object, and a text builder used after its text object ends', () => {
    const document = createDocument();
    const font = embedFont(document, FONT);
    document.addPage(PAGE).draw(content => {
      content.text(text => {
        expect(() => {
          text.show('A');
        }).toThrow(expect.objectContaining({ reason: 'text-object' }));
        text.font(font, 9);
        text.show('A');
      });
      let kept: Parameters<Parameters<ContentBuilder['text']>[0]>[0] | undefined;
      content.text(text => {
        kept = text;
        // The font set in the text object before does not carry over.
        expect(() => {
          text.show('A');
        }).toThrow(expect.objectContaining({ reason: 'text-object' }));
      });
      expect(() => {
        kept?.font(font, 9);
      }).toThrow(expect.objectContaining({ reason: 'text-object' }));
    });
  });

  it('ends the content when a text callback throws, since its text object was left open', () => {
    const document = createDocument();
    const font = embedFont(document, FONT);
    const page = document.addPage(PAGE);
    expect(() => {
      page.draw(content => {
        expect(() => {
          content.text(text => {
            text.font(font, 9);
            text.show('A');
            throw new RangeError('stop');
          });
        }).toThrow(RangeError);
        content.fillColor(gray(0));
      });
    }).toThrow(expect.objectContaining({ name: 'ValidationError', reason: 'text-object' }));
    // An error caught inside the callback leaves the text object whole.
    page.draw(content => {
      content.text(text => {
        text.font(font, 9);
        expect(() => {
          text.show('Z');
        }).toThrow(MissingGlyphError);
        text.show('B');
      });
    });
    expect(pageContent(loadDocument(document.save().toBytes()), 0)).toBe(['q', 'BT', '/F1 9 Tf', '<0001> Tj', 'ET', 'Q', ''].join('\n'));
  });

  it('refuses an unmapped code point with MissingGlyphError naming it and its UTF-16 offset, writing and recording nothing', () => {
    const document = createDocument();
    const font = embedFont(document, FONT);
    const page = document.addPage(PAGE);
    const missing = (shown: string): MissingGlyphError | undefined => {
      try {
        page.draw(content => {
          content.text(text => {
            text.font(font, 9);
            text.show(shown);
          });
        });
      } catch (error: unknown) {
        if (error instanceof MissingGlyphError) {
          return error;
        }
        throw error;
      }
      return undefined;
    };
    for (const [shown, codePoint, index] of [
      ['AZ', 0x5a, 1],
      ['A\u{20BB7}\u{1F600}', 0x1_f6_00, 3],
      ['B\u{D800}A', 0xd8_00, 1],
      ['AB\u{DC00}', 0xdc_00, 2],
      ['A\u{200D}B', 0x20_0d, 1],
    ] as const) {
      const error = missing(shown);
      expect(error).toBeInstanceOf(MissingGlyphError);
      expect(error).toBeInstanceOf(ValidationError);
      expect(error).toMatchObject({ reason: 'glyph-missing', codePoint, index });
    }
    page.draw(content => {
      content.text(text => {
        text.font(font, 9);
        text.show('B');
      });
    });
    // Every refused string wrote nothing, and B, recorded first, takes CID 1.
    expect(pageContent(loadDocument(document.save().toBytes()), 0)).toBe(['q', 'BT', '/F1 9 Tf', '<0001> Tj', 'ET', 'Q', ''].join('\n'));
  });

  it('draws default-ignorable code points the font maps with their glyphs, and drops a variation selector with nothing before it', () => {
    const content = drawn((page, font) => {
      page.text(text => {
        text.font(font, 9);
        text.show('\u{E0100}A\u{AD}\u{200B}\u{845B}\u{E0100}');
      });
    });
    expect(content).toContain('<0001000200030004> Tj');
  });

  it('records nothing on the font for a draw that fails after showing text', () => {
    const document = createDocument();
    const font = embedFont(document, FONT);
    const page = document.addPage(PAGE);
    expect(() => {
      page.draw(content => {
        content.text(text => {
          text.font(font, 9);
          text.show('A');
        });
        content.restore();
      });
    }).toThrow(ValidationError);
    page.draw(content => {
      content.text(text => {
        text.font(font, 9);
        text.show('B');
      });
    });
    expect(extractText(loadDocument(document.save().toBytes()), 0).glyphs.map(glyph => [glyph.text, glyph.cid])).toStrictEqual([['B', 1]]);
  });

  it('keeps the characters of content another draw committed while a draw around it failed', () => {
    const document = createDocument();
    const font = embedFont(document, FONT);
    const [outer, inner] = [document.addPage(PAGE), document.addPage(PAGE)];
    expect(() => {
      outer.draw(() => {
        inner.draw(content => {
          content.text(text => {
            text.font(font, 9);
            text.show('B');
          });
        });
        throw new RangeError('outer');
      });
    }).toThrow(RangeError);
    outer.draw(content => {
      content.text(text => {
        text.font(font, 9);
        text.show('A');
      });
    });
    const saved = loadDocument(document.save().toBytes());
    expect([0, 1].map(index => extractText(saved, index).glyphs.map(glyph => [glyph.text, glyph.cid]))).toStrictEqual([[['A', 2]], [['B', 1]]]);
  });

  // Content still being drawn can be drawn on inside the callback of other content, and goes on when that content fails. The failed content's U+20BB7, recorded first, keeps CID 1.
  it.each<[string, (text: TextBuilder) => void, (text: TextBuilder) => void, Array<[string, number]>]>([
    [
      'shows text',
      text => {
        text.show('A');
      },
      text => {
        text.show('B');
      },
      [
        ['A', 2],
        ['B', 3],
      ],
    ],
    // The font alone is named, and the characters shown later need that name.
    [
      'names its font',
      () => undefined,
      text => {
        text.show('B');
      },
      [['B', 2]],
    ],
  ])('keeps the font of content around content that fails when the outer content %s inside it', (_, during, after, expected) => {
    const failing = (inner: ContentBuilder, outer: TextBuilder, font: PdfFont): void => {
      inner.text(text => {
        text.font(font, 9);
        text.show('\u{20BB7}');
      });
      outer.font(font, 9);
      during(outer);
      throw new RangeError('inner');
    };
    const created = createDocument();
    const blank = createDocument();
    blank.addPage(PAGE);
    const loaded = loadDocument(blank.save().toBytes());
    const [createdFont, loadedFont] = [embedFont(created, FONT), embedFont(loaded, FONT)];
    const page = created.addPage(PAGE);
    page.draw(content => {
      content.text(text => {
        expect(() => {
          page.draw(inner => {
            failing(inner, text, createdFont);
          });
        }).toThrow(RangeError);
        after(text);
      });
    });
    loaded.page(0).appendContent(content => {
      content.text(text => {
        expect(() =>
          loaded.group({ bbox: PAGE.mediaBox }, inner => {
            failing(inner, text, loadedFont);
          }),
        ).toThrow(RangeError);
        after(text);
      });
    });
    const shown = [created, loaded].map(document => extractText(loadDocument(document.save().toBytes()), 0).glyphs.map(glyph => [glyph.text, glyph.cid]));
    expect(shown).toStrictEqual([expected, expected]);
  });

  it('leaves no font in the page or the file after a draw that fails', () => {
    expect(failedDrawSave(true)).toStrictEqual(failedDrawSave(false));
  });

  it('forgets the characters of a failed draw when what committed inside it showed no text', () => {
    const document = createDocument();
    const font = embedFont(document, FONT);
    const [outer, inner] = [document.addPage(PAGE), document.addPage(PAGE)];
    expect(() => {
      outer.draw(content => {
        content.text(text => {
          text.font(font, 9);
          text.show('A');
        });
        inner.draw(empty => {
          empty.path(path => path.rect(0, 0, 1, 1));
          empty.fill('nonzero');
        });
        throw new RangeError('outer');
      });
    }).toThrow(RangeError);
    outer.draw(content => {
      content.text(text => {
        text.font(font, 9);
        text.show('B');
      });
    });
    expect(extractText(loadDocument(document.save().toBytes()), 0).glyphs.map(glyph => [glyph.text, glyph.cid])).toStrictEqual([['B', 1]]);
  });

  it('forgets the characters of an append nested in a failed append, which the failure undoes too', () => {
    const source = buildPdf([
      {
        xref: 'classic',
        objects: [
          { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
          { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
          { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]/Resources<<>>>>' },
        ],
        trailer: '/Root 1 0 R',
      },
    ]).bytes;
    const document = loadDocument(source);
    const font = embedFont(document, FONT);
    const show =
      (text: string) =>
      (content: ContentBuilder): void => {
        content.text(builder => {
          builder.font(font, 9);
          builder.show(text);
        });
      };
    expect(() => {
      document.page(0).appendContent(content => {
        show('A')(content);
        document.page(0).appendContent(show('B'));
        throw new RangeError('outer');
      });
    }).toThrow(RangeError);
    document.page(0).appendContent(show('\u{20BB7}'));
    expect(extractText(loadDocument(document.save().toBytes()), 0).glyphs.map(glyph => [glyph.text, glyph.cid])).toStrictEqual([['\u{20BB7}', 1]]);
  });

  it('records nothing for a draw whose content fails to finish', () => {
    const document = createDocument();
    const font = embedFont(document, FONT);
    const page = document.addPage(PAGE);
    expect(() => {
      page.draw(content => {
        content.text(text => {
          text.font(font, 9);
          text.show('B');
        });
        content.save();
      });
    }).toThrow(ValidationError);
    page.draw(content => {
      content.text(text => {
        text.font(font, 9);
        text.show('A');
      });
    });
    expect(extractText(loadDocument(document.save().toBytes()), 0).glyphs.map(glyph => [glyph.text, glyph.cid])).toStrictEqual([['A', 1]]);
  });

  it('refuses path construction inside a text object, and a text object while a path is open until a paint or clip ends it', () => {
    const content = drawn((page, font) => {
      let captured: PathBuilder | undefined;
      page.path(path => {
        captured = path;
        // No path has started yet, so a text object may come first.
        page.text(text => {
          text.font(font, 9);
          text.show('A');
        });
        return path.rect(0, 0, 1, 1);
      });
      refusedText(page);
      // An empty path callback starts and ends nothing, so the open path stays open.
      page.path(path => path);
      refusedText(page);
      page.fill('nonzero');
      page.text(text => {
        text.font(font, 9);
        expect(() => captured?.rect(0, 0, 1, 1)).toThrow(expect.objectContaining({ name: 'ValidationError', reason: 'text-object' }));
      });
      page.path(path => path.moveTo(0, 0).lineTo(1, 1));
      page.stroke();
      page.path(path => path.rect(0, 0, 2, 2));
      page.clip('nonzero');
      page.text(text => {
        text.font(font, 9);
        text.show('B');
      });
    });
    expect(content).toBe(
      [
        'q',
        'BT',
        '/F1 9 Tf',
        '<0001> Tj',
        'ET',
        '0 0 1 1 re',
        'f',
        'BT',
        '/F1 9 Tf',
        'ET',
        '0 0 m',
        '1 1 l',
        'S',
        '0 0 2 2 re',
        'W',
        'n',
        'BT',
        '/F1 9 Tf',
        '<0002> Tj',
        'ET',
        'Q',
        '',
      ].join('\n'),
    );
  });

  it('checks only text that paints for invisible white', () => {
    const document = createDocument();
    const font = embedFont(document, FONT);
    const group = document.group({ bbox: rect(pt(0), pt(0), pt(100), pt(100)) }, content => {
      content.fillColor(cmyk(0, 0, 0, 0));
      content.text(text => {
        text.font(font, 9);
        text.show('');
        text.show('\u{E0100}');
        expect(() => {
          text.show('Z');
        }).toThrow(MissingGlyphError);
      });
      content.fillColor(cmyk(0, 0, 0, 1));
      content.text(text => {
        text.font(font, 9);
        text.show('A');
      });
    });
    document.addPage(PAGE).draw(content => {
      content.graphicsState({ overprintFill: true, overprintMode: 1 });
      content.group(group, [1, 0, 0, 1, 0, 0]);
      content.fillColor(cmyk(0, 0, 0, 0));
      content.text(text => {
        text.font(font, 9);
        text.show('');
      });
    });
    expect(extractText(loadDocument(document.save().toBytes()), 0).glyphs.map(glyph => glyph.text)).toStrictEqual(['A']);
  });

  it('checks text appended without isolation as fill is checked there, for a colour the content sets under the overprint state it can inherit', () => {
    // The page's own content leaves white with overprint mode 1 set, of which the check can tell neither and assumes the overprint state alone.
    const source = buildPdf([
      {
        xref: 'classic',
        objects: [
          { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
          { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
          { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]/Resources<</ExtGState<</GS0<</OP true/op true/OPM 1>>>>>>/Contents 4 0 R>>' },
          { number: 4, body: '<</Length 18>>stream\n/GS0 gs 0 0 0 0 k\nendstream' },
        ],
        trailer: '/Root 1 0 R',
      },
    ]).bytes;
    const append = (paint: 'text' | 'fill', white: boolean): string => {
      const document = loadDocument(source);
      const font = embedFont(document, FONT);
      try {
        document.page(0).appendContent(
          content => {
            if (white) {
              content.fillColor(cmyk(0, 0, 0, 0));
            }
            if (paint === 'fill') {
              content.path(path => path.rect(0, 0, 1, 1));
              content.fill('nonzero');
            } else {
              content.text(text => {
                text.font(font, 9);
                text.show('A');
              });
            }
          },
          { isolate: false },
        );
      } catch (error: unknown) {
        return error instanceof ValidationError ? `ValidationError ${String(error.reason)}` : String(error);
      }
      return 'accepted';
    };
    expect([append('text', false), append('fill', false), append('text', true), append('fill', true)]).toStrictEqual([
      'accepted',
      'accepted',
      'ValidationError invisible-overprint',
      'ValidationError invisible-overprint',
    ]);
  });

  it('refuses text white and overprinted in overprint mode 1 unless acknowledged, as fill does', () => {
    const document = createDocument();
    const font = embedFont(document, FONT);
    document.addPage(PAGE).draw(content => {
      content.fillColor(cmyk(0, 0, 0, 0));
      content.graphicsState({ overprintFill: true, overprintMode: 1 });
      content.text(text => {
        text.font(font, 9);
        expect(() => {
          text.show('A');
        }).toThrow(expect.objectContaining({ name: 'ValidationError', reason: 'invisible-overprint' }));
        text.show('A', { acknowledgeInvisibleOverprint: true });
      });
    });
    expect(extractText(loadDocument(document.save().toBytes()), 0).glyphs.map(glyph => [glyph.text, glyph.cid])).toStrictEqual([['A', 1]]);
  });

  it('accepts text white and overprinted in overprint mode 1 when missingGlyph notdef leaves it nothing to draw, and writes nothing for it', () => {
    // FONT does not map U+200D, a default-ignorable that missingGlyph notdef drops, while it maps A.
    const [shown, unshown] = [true, false].map(show =>
      drawn((content, font) => {
        content.fillColor(cmyk(0, 0, 0, 0));
        content.graphicsState({ overprintFill: true, overprintMode: 1 });
        content.text(text => {
          text.font(font, 9);
          if (show) {
            text.show('\u{200D}', { missingGlyph: 'notdef' });
          }
          const paint = (): void => {
            text.show('A', { missingGlyph: 'notdef' });
          };
          expect(paint).toThrow(ValidationError);
          expect(paint).toThrow(expect.objectContaining({ reason: 'invisible-overprint' }));
        });
      }),
    );
    expect(shown).toBe(unshown);
  });

  it.each([
    [16_383, [16_383]],
    [16_384, [16_383, 1]],
    [32_767, [16_383, 16_383, 1]],
  ])('shows %i codes in strings of at most 16,383 codes (Annex C), each string carrying on where the last stopped', (count, strings) => {
    // A, B and space cycle, so a string that restarted or skipped a code would show another sequence.
    const shown = Array.from({ length: count }, (_, index) => 'AB '[index % 3] ?? '').join('');
    const content = drawn((page, font) => {
      page.text(text => {
        text.font(font, 9);
        text.show(shown);
      });
    });
    const chunks = [...content.matchAll(/<([0-9A-F]*)> Tj/gu)].map(match => match[1] ?? '');
    expect(chunks.map(chunk => chunk.length / 4)).toStrictEqual(strings);
    const codes =
      chunks
        .join('')
        .match(/.{4}/gu)
        ?.map(code => Number.parseInt(code, 16)) ?? [];
    expect(codes).toStrictEqual(Array.from({ length: count }, (_, index) => (index % 3) + 1));
  });

  it('keeps character spacing, horizontal scaling and rise from one text object to the next', () => {
    const document = createDocument();
    const font = embedFont(document, FONT);
    document.addPage(PAGE).draw(content => {
      content.text(text => {
        text.font(font, 10);
        text.characterSpacing(1);
        text.horizontalScaling(50);
        text.rise(2);
        text.matrix(1, 0, 0, 1, 10, 100);
        text.show('A');
      });
      content.text(text => {
        text.font(font, 10);
        text.matrix(1, 0, 0, 1, 10, 50);
        text.show('BA');
      });
    });
    const loaded = loadDocument(document.save().toBytes());
    expect(pageContent(loaded, 0)).toBe(
      [
        'q',
        'BT',
        '/F1 10 Tf',
        '1 Tc',
        '50 Tz',
        '2 Ts',
        '1 0 0 1 10 100 Tm',
        '<0001> Tj',
        'ET',
        'BT',
        '/F1 10 Tf',
        '1 0 0 1 10 50 Tm',
        '<00020001> Tj',
        'ET',
        'Q',
        '',
      ].join('\n'),
    );
    // B advances by (1100 / 2048 × 10 + 1) × 0.5, and the rise of 2 lifts both glyphs.
    const origins = extractText(loaded, 0)
      .glyphs.slice(1)
      .map(glyph => glyph.origin);
    expect(origins).toStrictEqual([
      [10, expect.closeTo(52, 5)],
      [expect.closeTo(10 + ((1100 / 2048) * 10 + 1) * 0.5, 5), expect.closeTo(52, 5)],
    ]);
  });

  describe('missingGlyph', () => {
    // 1000 units to the em. U+FFFD has a glyph of its own, and U+0301 is an attached mark; U+200B, U+200D, U+2060 and U+FEFF are unmapped.
    const NOTDEF_FONT = parseOpenTypeFont(
      syntheticTrueType({
        name: 'Notdef-Test',
        unitsPerEm: 1000,
        glyphs: [
          { advance: 700, box: [50, 0, 650, 700] },
          { advance: 600, box: [20, 0, 580, 700] },
          { advance: 550, box: [40, 0, 510, 700] },
          { advance: 900, box: [60, 0, 840, 700] },
          { advance: 0, box: [-300, 750, -100, 850] },
        ],
        characters: [
          [0x41, 1],
          [0x42, 2],
          [0xff_fd, 3],
          [0x3_01, 4],
        ],
      }),
    );

    it('draws .notdef for an unmapped character, as drawGlyphs draws glyph 0 for it, with the pen where textWidth puts it', () => {
      const document = savedText((text, font) => {
        text.font(font, 9);
        text.show('A\u{1F600}B', { missingGlyph: 'notdef' });
        text.show('A');
      });
      expect(pageContent(document, 0)).toBe(['q', 'BT', '/F1 9 Tf', '<000100020003> Tj', '<0001> Tj', 'ET', 'Q', ''].join('\n'));
      expect(glyphTexts(document)).toStrictEqual([
        [1, 'A', false, null],
        [0, '\u{1F600}', true, 'notdef'],
        [2, 'B', false, null],
        [1, 'A', false, null],
      ]);
      expect(extractText(document, 0).glyphs.at(-1)?.origin).toStrictEqual([expect.closeTo(FONT.textWidth('A\u{1F600}B', 9), 5), 0]);
      // The library's own preflight reports the replaced character.
      expect(matchText(extractText(document, 0), 'A\u{1F600}BA').differences.filter(difference => difference.kind === 'missing-glyph')).toStrictEqual([
        { kind: 'missing-glyph', glyphs: [1], intendedIndex: 1 },
      ]);
      const position = (glyphId: number) => ({ glyphId, xAdvance: FONT.advanceWidth(glyphId), yAdvance: 0, xOffset: 0, yOffset: 0 });
      const drawnGlyphs = savedText((text, font) => {
        text.drawGlyphs(
          font,
          [
            { text: 'A', glyphs: [position(1)] },
            { text: '\u{1F600}', glyphs: [position(0)] },
            { text: 'B', glyphs: [position(2)] },
          ],
          { size: 9 },
        );
      });
      expect(fontObjects(document)).toStrictEqual(fontObjects(drawnGlyphs));
    });

    it('gives each unmapped character its own code wherever it stands, and a repeated one the same code', () => {
      const document = savedText((text, font) => {
        text.font(font, 9);
        text.show('\u{1F600}A\u{1F601}\u{1F600}', { missingGlyph: 'notdef' });
      });
      expect(pageContent(document, 0)).toBe(['q', 'BT', '/F1 9 Tf', '<0001000200030001> Tj', 'ET', 'Q', ''].join('\n'));
      expect(glyphTexts(document)).toStrictEqual([
        [0, '\u{1F600}', true, 'notdef'],
        [1, 'A', false, null],
        [0, '\u{1F601}', true, 'notdef'],
        [0, '\u{1F600}', true, 'notdef'],
      ]);
    });

    it('maps .notdef drawn for an unpaired surrogate to U+FFFD, apart from the glyph the font gives U+FFFD', () => {
      const document = savedText((text, font) => {
        text.font(font, 10);
        text.show('B\uD800A\uDC00️', { missingGlyph: 'notdef' });
        text.show('�\uDBFF', { missingGlyph: 'notdef' });
      }, NOTDEF_FONT);
      expect(pageContent(document, 0)).toBe(['q', 'BT', '/F1 10 Tf', '<0001000200030004> Tj', '<00050002> Tj', 'ET', 'Q', ''].join('\n'));
      expect(glyphTexts(document)).toStrictEqual([
        [2, 'B', false, null],
        [0, '�', true, 'notdef'],
        [1, 'A', false, null],
        [0, '�️', true, 'notdef'],
        [3, '�', false, null],
        [0, '�', true, 'notdef'],
      ]);
    });

    it('replaces an unpaired surrogate with U+FFFD in the ActualText of the cluster it starts', () => {
      const document = savedText((text, font) => {
        text.font(font, 10);
        text.show('\uD800\u0301', { missingGlyph: 'notdef' });
      }, NOTDEF_FONT);
      // The span's text is written as UTF-16BE, where an extraction would decode a surrogate left in it as U+FFFD too.
      expect(pageContent(document, 0)).toContain('/Span << /ActualText <FEFFFFFD0301> >> BDC\n');
      expect(extractText(document, 0).glyphs.map(glyph => [glyph.gid, glyph.notdef])).toStrictEqual([
        [4, false],
        [0, true],
      ]);
    });

    it('draws nothing for an unmapped default-ignorable character and keeps the pen where textWidth puts it', () => {
      expect(NOTDEF_FONT.textWidth('A​B', 10)).toBe(NOTDEF_FONT.textWidth('AB', 10));
      const shownText = 'A​B‍⁠﻿';
      const document = savedText((text, font) => {
        text.font(font, 10);
        text.show(shownText, { missingGlyph: 'notdef' });
        text.show('A');
      }, NOTDEF_FONT);
      expect(pageContent(document, 0)).toBe(['q', 'BT', '/F1 10 Tf', '<00010002> Tj', '<0001> Tj', 'ET', 'Q', ''].join('\n'));
      expect(extractText(document, 0).glyphs.map(glyph => [glyph.gid, glyph.text, glyph.origin[0]])).toStrictEqual([
        [1, 'A', 0],
        [2, 'B', 6],
        [1, 'A', expect.closeTo(NOTDEF_FONT.textWidth(shownText, 10), 5)],
      ]);
      // The font maps U+200B to glyph 6, which is drawn, while U+200D is dropped.
      expect(
        glyphTexts(
          savedText((text, font) => {
            text.font(font, 9);
            text.show('A​‍B', { missingGlyph: 'notdef' });
          }),
        ),
      ).toStrictEqual([
        [1, 'A', false, null],
        [6, '​', false, null],
        [2, 'B', false, null],
      ]);
    });

    it('draws nothing for an unmapped default-ignorable character inside or after a cluster with a mark', () => {
      const shownText = 'A​́‍B';
      const document = savedText((text, font) => {
        text.font(font, 10);
        text.show(shownText, { missingGlyph: 'notdef' });
        text.show('A');
      }, NOTDEF_FONT);
      const page = extractText(document, 0);
      // A positioned mark is written before its base, from the base's origin.
      expect(page.glyphs.map(glyph => glyph.gid)).toStrictEqual([4, 1, 2, 1]);
      expect(page.actualText.map(span => span.text)).toStrictEqual(['A​́']);
      expect(page.glyphs.at(-1)?.origin).toStrictEqual([expect.closeTo(NOTDEF_FONT.textWidth(shownText, 10), 5), 0]);
    });

    it.each([undefined, 'throw'] as const)('refuses an unmapped character with missingGlyph %s', missingGlyph => {
      const run = () =>
        savedText((text, font) => {
          text.font(font, 9);
          text.show('A\u{1F600}B', missingGlyph === undefined ? {} : { missingGlyph });
        });
      expect(run).toThrow(MissingGlyphError);
      expect(run).toThrow(expect.objectContaining({ name: 'MissingGlyphError', reason: 'glyph-missing', codePoint: 0x1_f6_00, index: 1 }));
    });

    it.each(['A', ''])('refuses an invalid missingGlyph value, showing %j', shownText => {
      const run = (): void => {
        savedText((text, font) => {
          text.font(font, 9);
          // @ts-expect-error -- a value a caller without type checking can pass
          text.show(shownText, { missingGlyph: 'box' });
        });
      };
      expect(run).toThrow(InvalidArgumentError);
      expect(run).toThrow(expect.objectContaining({ reason: 'text-missing-glyph' }));
    });
  });

  describe('text state the content inherits', () => {
    const RESETS = ['0 Tc', '100 Tz', '0 Ts', '0 Tr'];

    it('writes Tc, Tz, Ts and Tr before the first show of a group, except what the group set, and again once a restore brings back what it inherited', () => {
      const document = createDocument();
      const font = embedFont(document, FONT);
      const group = document.group({ bbox: rect(pt(0), pt(0), pt(100), pt(100)) }, content => {
        content.save();
        content.text(text => {
          text.font(font, 9);
          text.characterSpacing(1);
          text.show('A');
          text.show('B');
        });
        content.restore();
        content.text(text => {
          text.font(font, 9);
          text.horizontalScaling(80);
          text.show('A');
        });
      });
      document.addPage(PAGE).draw(content => {
        content.group(group, [1, 0, 0, 1, 0, 0]);
      });
      const loaded = loadDocument(document.save().toBytes());
      const form = loaded.get({ kind: 'reference', objectNumber: 5, generation: 0 });
      expect(form.kind === 'stream' ? new TextDecoder().decode(inflateZlib(contiguousStreamBytes(form.data)).data) : '').toBe(
        [
          'q',
          'BT',
          '/F1 9 Tf',
          '1 Tc',
          '100 Tz',
          '0 Ts',
          '0 Tr',
          '<0001> Tj',
          '<0002> Tj',
          'ET',
          'Q',
          'BT',
          '/F1 9 Tf',
          '80 Tz',
          '0 Tc',
          '0 Ts',
          '0 Tr',
          '<0001> Tj',
          'ET',
          '',
        ].join('\n'),
      );
    });

    it('writes them in content appended without isolation, and not in isolated content or on a created page', () => {
      const source = buildPdf([
        {
          xref: 'classic',
          objects: [
            { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
            { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
            { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]/Resources<<>>>>' },
          ],
          trailer: '/Root 1 0 R',
        },
      ]).bytes;
      const appended = (isolate: boolean): string => {
        const document = loadDocument(source);
        const font = embedFont(document, FONT);
        document.page(0).appendContent(
          content => {
            content.text(text => {
              text.font(font, 9);
              text.show('A');
            });
          },
          { isolate },
        );
        return pageContent(loadDocument(document.save().toBytes()), 0);
      };
      expect(appended(false)).toBe(['q', 'BT', '/F1 9 Tf', ...RESETS, '<0001> Tj', 'ET', 'Q', ''].join('\n'));
      expect(appended(true)).toBe(['q', 'BT', '/F1 9 Tf', '<0001> Tj', 'ET', 'Q', ''].join('\n'));
    });
  });

  describe('properties', () => {
    it('places each glyph where textWidth, Tc and Tz put it, with its text and glyph, and matchText finds it unverified only for the missing cmap', async () => {
      const characters = ['A', 'B', ' ', '\u{A0}', '\u{20BB7}', '\u{845B}', '\u{845B}\u{E0100}'];
      await fc.assert(
        fc.property(
          fc.array(fc.constantFrom(...characters), { minLength: 1, maxLength: 30 }),
          fc.integer({ min: 4, max: 40 }),
          fc.integer({ min: -20, max: 40 }).map(value => value / 10),
          fc.integer({ min: 50, max: 200 }),
          (units, size, spacing, scaling) => {
            const document = createDocument();
            const font = embedFont(document, FONT);
            document.addPage(PAGE).draw(content => {
              content.text(text => {
                text.font(font, size);
                text.matrix(1, 0, 0, 1, 10, 100);
                text.characterSpacing(spacing);
                text.horizontalScaling(scaling);
                text.show(units.join(''));
              });
            });
            const page = extractText(loadDocument(document.save().toBytes()), 0);
            expect(page.glyphs.map(glyph => glyph.text)).toStrictEqual(units);
            expect(page.glyphs.map(glyph => glyph.gid)).toStrictEqual(units.map(unit => FONT.glyphId(unit.codePointAt(0) ?? 0)));
            let x = 10;
            for (const [index, glyph] of page.glyphs.entries()) {
              // ISO 32000-1:2008, 9.4.4: tx = (w0 × Tfs + Tc) × Th, with w0 in text space as textWidth measures it.
              expect([index, glyph.origin[0]]).toStrictEqual([index, expect.closeTo(x, 5)]);
              x += (FONT.textWidth(units[index] ?? '', size) + spacing) * (scaling / 100);
            }
            // The subset has no cmap, so nothing in the program confirms a glyph's text.
            const match = matchText(page, units.join(''));
            expect([match.status, new Set(match.differences.map(difference => difference.kind))]).toStrictEqual(['unverified', new Set(['glyph-unchecked'])]);
          },
        ),
      );
    });
  });
});
