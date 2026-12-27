import type { PdfReference } from '../object/pdfObject.ts';
import type { ContentBuilder } from './contentBuilder.ts';
import type { IccBased, IccColor } from './iccBased.ts';
import type { LoadedDocument } from './loadDocument.ts';
import type { PdfDocument } from './pdfDocument.ts';

import { describe, expect, it } from 'vitest';

import { pdfDate } from '../date/pdfDate.ts';
import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { InvalidProfileError } from '../error/invalidProfileError.ts';
import { ValidationError } from '../error/validationError.ts';
import { parseIccProfile } from '../icc/iccProfile.ts';
import { walkPaints } from '../inspect/paints/walkPaints.ts';
import { pt } from '../length/length.ts';
import { dictionaryOf } from '../object/objectValues.ts';
import { pdfName, pdfReference } from '../object/pdfObject.ts';
import { checkPdfX4 } from '../pdfx/checkPdfX4.ts';
import { preparePdfX4Pages } from '../pdfx/preparePages.ts';
import { writePdfX4Metadata } from '../pdfx/writeMetadata.ts';
import { writeGtsPdfxOutputIntent } from '../pdfx/writeOutputIntent.ts';
import { gammaCurveTag, iccProfileBytes, lut16Tag, matrixLutTag, withMalformedCopyright, xyzTag } from '../testing/iccProfileBytes.ts';

import { cmyk } from './color.ts';
import { createContentBuilder } from './contentBuilder.ts';
import { objectText, pageContent, pageResource, reload, resolved, streamBytes } from './inspectSaved.ts';
import { loadDocument } from './loadDocument.ts';
import { createDocument } from './pdfDocument.ts';
import { rect } from './rect.ts';

// A CMYK profile of class `profileClass`, an output profile by default, whose corners differ from one another, with every rendering intent of both directions, or with the tags `omit` names left out.
const cmykProfile = (omit: ReadonlyArray<string> = [], profileClass = 'prtr'): Uint8Array => {
  const toLab = lut16Tag(
    4,
    3,
    Array.from({ length: 16 }, (_, index) => [
      (index & 1) === 0 ? 61_000 : 8000,
      (index & 4) === 0 ? 28_000 : 47_000,
      (index & 2) === 0 ? 26_000 : 42_000,
    ]).flat(),
  );
  const toCmyk = lut16Tag(
    3,
    4,
    Array.from({ length: 8 }, (_, index) => [
      (index & 2) === 0 ? 2000 : 45_000,
      (index & 1) === 0 ? 5000 : 38_000,
      20_000,
      (index & 4) === 0 ? 50_000 : 3000,
    ]).flat(),
  );
  const tags: ReadonlyArray<readonly [string, Uint8Array]> = [
    ['A2B0', toLab],
    ['A2B1', toLab],
    ['A2B2', toLab],
    ['B2A0', toCmyk],
    ['B2A1', toCmyk],
    ['B2A2', toCmyk],
  ];
  return iccProfileBytes({ profileClass, colorSpace: 'CMYK', pcs: 'Lab ', tags: tags.filter(([name]) => !omit.includes(name)) });
};

const rgbTags: ReadonlyArray<readonly [string, Uint8Array]> = [
  ['rXYZ', xyzTag([0.4361, 0.2225, 0.0139])],
  ['gXYZ', xyzTag([0.3851, 0.7169, 0.0971])],
  ['bXYZ', xyzTag([0.1431, 0.0606, 0.7141])],
  ['rTRC', gammaCurveTag(2.2)],
  ['gTRC', gammaCurveTag(1.8)],
  ['bTRC', gammaCurveTag(2.4)],
];

const rgbProfile = (): Uint8Array => iccProfileBytes({ profileClass: 'mntr', colorSpace: 'RGB ', pcs: 'XYZ ', tags: rgbTags });

const grayProfile = (): Uint8Array => iccProfileBytes({ profileClass: 'mntr', colorSpace: 'GRAY', pcs: 'XYZ ', tags: [['kTRC', gammaCurveTag(2.2)]] });

const PAGE = { mediaBox: rect(pt(0), pt(0), pt(100), pt(100)) };

const ascii = (bytes: Uint8Array): string => new TextDecoder('latin1').decode(bytes);

// A one-page document that draws once with the space `make` creates, saved and read back.
const drawn = (make: (document: PdfDocument) => IccBased, draw: (content: ContentBuilder, space: IccBased) => void): LoadedDocument => {
  const document = createDocument();
  const space = make(document);
  document.addPage(PAGE).draw(content => {
    draw(content, space);
  });
  return reload(document.save());
};

// Every stream of the file whose dictionary has an N entry, which only the profile streams here carry.
const profileStreams = (document: LoadedDocument): Array<number> => {
  const size = document.structure.trailer.get(pdfName('Size').bytes);
  if (size?.kind !== 'integer') {
    throw new Error('the trailer has no Size');
  }
  const numbers: Array<number> = [];
  for (let number = 1; number < size.value; number++) {
    const value = document.read(pdfReference(number, 0), { streamData: 'omit' });
    if (value.kind === 'stream' && value.dictionary.get(pdfName('N').bytes) !== undefined) {
      numbers.push(number);
    }
  }
  return numbers;
};

const contentOf = (draw: (content: ContentBuilder) => void): string => {
  const document = createDocument();
  const page = document.addPage(PAGE);
  page.draw(draw);
  return pageContent(reload(document.save()), 0);
};

describe('iccBased', () => {
  it.each([
    ['Gray', grayProfile, 1, '/DeviceGray'],
    ['RGB', rgbProfile, 3, '/DeviceRGB'],
    ['CMYK', () => cmykProfile(), 4, '/DeviceCMYK'],
  ] as const)('writes a %s profile with its N and Alternate and the profile Flate-compressed', (_, profile, components, alternate) => {
    const bytes = profile();
    let count = 0;
    const document = drawn(
      created => created.iccBased({ profile: bytes }),
      (content, space) => {
        count = space.components;
        content.fillColor(space.color(...Array.from({ length: space.components }, () => 0.5)));
      },
    );
    const space = pageResource(document, 0, 'ColorSpace', 'CS1');
    if (space.kind !== 'array') {
      throw new Error('the colour space is not an array');
    }
    expect([space.items.length, objectText(space.items[0] ?? { kind: 'null' }), count]).toStrictEqual([2, '/ICCBased', components]);
    const profileStream = resolved(document, space.items[1]);
    expect(objectText(profileStream).replace(/\/Length \d+/u, '')).toBe(`<</N ${String(components)}/Alternate${alternate}/Filter/FlateDecode>>`);
    expect(streamBytes(profileStream)).toStrictEqual(bytes);
  });

  it('writes the space when nothing draws with it', () => {
    const document = createDocument();
    document.iccBased({ profile: cmykProfile() });
    expect(profileStreams(reload(document.save()))).toHaveLength(1);
  });

  it('returns the first space for identical bytes and a second stream for bytes that differ only in the rendering intent', () => {
    const document = createDocument();
    const profile = cmykProfile();
    const first = document.iccBased({ profile });
    // A fresh array of the same bytes, so that a lookup by array identity would miss.
    const same = document.iccBased({ profile: profile.slice() });
    // ICC.1:2022, 7.2.15: the rendering intent is the uint32 at byte 64, and ICC.1:2022, 7.2.18 leaves it out of the profile ID, so the two profiles share an identity.
    const intent = profile.slice();
    intent[67] = 0;
    expect(parseIccProfile(intent).identity).toStrictEqual(parseIccProfile(profile).identity);
    const other = document.iccBased({ profile: intent });
    expect([same === first, other === first]).toStrictEqual([true, false]);
    document.addPage(PAGE).draw(content => {
      content.fillColor(first.color(0.1, 0.2, 0.3, 0.4));
      content.strokeColor(same.color(0.4, 0.3, 0.2, 0.1));
      content.fillColor(other.color(0.5, 0.5, 0.5, 0.5));
    });
    const loaded = reload(document.save());
    expect(profileStreams(loaded)).toHaveLength(2);
    expect(pageContent(loaded, 0)).toBe('q\n/CS1 cs\n0.1 0.2 0.3 0.4 scn\n/CS1 CS\n0.4 0.3 0.2 0.1 SCN\n/CS2 cs\n0.5 0.5 0.5 0.5 scn\nQ\n');
  });

  it('draws in a loaded document with one stream for both appends, and forgets a space created by content that throws', () => {
    const created = createDocument();
    created.addPage(PAGE);
    const document = reload(created.save());
    const page = document.page(0);
    const lost: Array<IccBased> = [];
    expect(() => {
      page.appendContent(() => {
        lost.push(document.iccBased({ profile: rgbProfile() }));
        throw new RangeError('stop');
      });
    }).toThrow(RangeError);
    const drawLost = (): void => {
      page.appendContent(content => {
        for (const space of lost) {
          content.fillColor(space.color(0, 0, 0));
        }
      });
    };
    expect(drawLost).toThrow(expect.objectContaining({ reason: 'foreign-color-space' }));
    const spaces = [document.iccBased({ profile: rgbProfile() }), document.iccBased({ profile: rgbProfile() })] as const;
    expect(spaces[0]).toBe(spaces[1]);
    for (const [index, space] of spaces.entries()) {
      page.appendContent(content => {
        content.fillColor(space.color(index, 0.25, 0.5));
        content.path(path => path.rect(0, 0, 10, 10));
        content.fill('nonzero');
      });
    }
    const saved = reload(document.save());
    expect(profileStreams(saved)).toHaveLength(1);
    expect(dictionaryOf(saved.page(0).resources().get(pdfName('ColorSpace').bytes))?.size).toBe(1);
  });

  it.each(['the page', 'a group'])('raises the version of a loaded document older than ICCBased spaces when %s draws in one', place => {
    const created = createDocument();
    created.addPage(PAGE);
    const bytes = created.save().toBytes();
    // The header declares PDF 1.2; ISO 32000-1:2008, 8.6.5.5: ICCBased is PDF 1.3.
    bytes[7] = 0x32;
    const document = loadDocument(bytes);
    const space = document.iccBased({ profile: rgbProfile() });
    const paint = (content: ContentBuilder): void => {
      content.fillColor(space.color(0, 0.25, 0.5));
    };
    const group = document.group({ bbox: PAGE.mediaBox }, paint);
    document.page(0).appendContent(content => {
      if (place === 'the page') {
        paint(content);
      } else {
        content.group(group, [1, 0, 0, 1, 0, 0]);
      }
    });
    const saved = document.save();
    expect(reload(saved).catalog().get(pdfName('Version').bytes)).toStrictEqual(pdfName('1.4'));
    expect(saved.warnings.map(warning => warning.code)).toStrictEqual(['version-raised']);
  });

  describe('refuses a profile', () => {
    it.each([
      [
        'a device link',
        iccProfileBytes({
          profileClass: 'link',
          colorSpace: 'CMYK',
          pcs: 'Lab ',
          tags: [
            [
              'A2B0',
              lut16Tag(
                4,
                3,
                Array.from({ length: 48 }, () => 30_000),
              ),
            ],
          ],
        }),
      ],
      ['an abstract profile', iccProfileBytes({ profileClass: 'abst', colorSpace: 'Lab ', pcs: 'Lab ', tags: [] })],
      ['a named colour profile', iccProfileBytes({ profileClass: 'nmcl', colorSpace: 'RGB ', pcs: 'XYZ ', tags: rgbTags })],
      ['a Lab colour space profile', iccProfileBytes({ profileClass: 'spac', colorSpace: 'Lab ', pcs: 'XYZ ', tags: [] })],
      ['an XYZ colour space profile', iccProfileBytes({ profileClass: 'spac', colorSpace: 'XYZ ', pcs: 'Lab ', tags: [] })],
      ['a two-colour output profile', iccProfileBytes({ profileClass: 'prtr', colorSpace: '2CLR', pcs: 'Lab ', tags: [] })],
      ['a CMY output profile', iccProfileBytes({ profileClass: 'prtr', colorSpace: 'CMY ', pcs: 'Lab ', tags: [] })],
      ['a CMYK profile with AToB1 and AToB2 but no AToB0', cmykProfile(['A2B0'])],
      [
        'an RGB profile with only BToA0',
        iccProfileBytes({
          profileClass: 'mntr',
          colorSpace: 'RGB ',
          pcs: 'XYZ ',
          tags: [['B2A0', matrixLutTag('mBA ', [1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0])]],
        }),
      ],
      ['an RGB profile with TRC tags but no colorants', iccProfileBytes({ profileClass: 'mntr', colorSpace: 'RGB ', pcs: 'XYZ ', tags: rgbTags.slice(3) })],
      ['an RGB profile with only grayTRC', iccProfileBytes({ profileClass: 'mntr', colorSpace: 'RGB ', pcs: 'XYZ ', tags: [['kTRC', gammaCurveTag(2.2)]] })],
      ['a Gray profile with only colorant and TRC tags', iccProfileBytes({ profileClass: 'mntr', colorSpace: 'GRAY', pcs: 'XYZ ', tags: rgbTags })],
    ])('%s with color-space', (_, profile) => {
      // The profile parses, so the refusal is the class, space or transform check's and not the parser's.
      expect(() => parseIccProfile(profile)).not.toThrow();
      const document = createDocument();
      expect(() => document.iccBased({ profile })).toThrow(expect.objectContaining({ constructor: ValidationError, reason: 'color-space' }));
      expect(profileStreams(reload(document.save()))).toStrictEqual([]);
    });

    it('that is malformed with InvalidProfileError', () => {
      expect(() => createDocument().iccBased({ profile: cmykProfile().subarray(0, 100) })).toThrow(
        expect.objectContaining({ constructor: InvalidProfileError, reason: 'truncated' }),
      );
    });

    it('whose copyright tag is malformed with InvalidProfileError, writing nothing', () => {
      const profile = withMalformedCopyright(cmykProfile());
      // The profile parses, so a colour transform could read it and the refusal is this check's.
      expect(() => parseIccProfile(profile)).not.toThrow();
      const document = createDocument();
      expect(() => document.iccBased({ profile })).toThrow(expect.objectContaining({ constructor: InvalidProfileError, reason: 'bad-tag-data', tag: 'cprt' }));
      expect(profileStreams(reload(document.save()))).toStrictEqual([]);
    });
  });

  it.each([
    ['a Gray profile with only grayTRC', grayProfile()],
    ['an RGB profile with colorant and TRC tags', rgbProfile()],
    [
      'an RGB profile with only AToB0',
      iccProfileBytes({ profileClass: 'scnr', colorSpace: 'RGB ', pcs: 'XYZ ', tags: [['A2B0', matrixLutTag('mAB ', [1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0])]] }),
    ],
    ['a CMYK colour space profile with only AToB0', cmykProfile(['A2B1', 'A2B2', 'B2A0', 'B2A1', 'B2A2'], 'spac')],
  ])('accepts %s', (_, profile) => {
    expect(() => createDocument().iccBased({ profile })).not.toThrow();
  });

  it('accepts a Gray profile with RGB TRC tags beside its grayTRC as one component with DeviceGray', () => {
    // ICC.1:2022, 8.4 requires grayTRC of a monochrome display profile and forbids no other tag.
    const profile = iccProfileBytes({ profileClass: 'mntr', colorSpace: 'GRAY', pcs: 'XYZ ', tags: [['kTRC', gammaCurveTag(2.2)], ...rgbTags.slice(3)] });
    const document = createDocument();
    const space = document.iccBased({ profile });
    const loaded = reload(document.save());
    const [number] = profileStreams(loaded);
    const stream = resolved(loaded, number === undefined ? undefined : pdfReference(number, 0));
    expect([space.components, objectText(stream).replace(/\/Length \d+/u, '')]).toStrictEqual([1, '<</N 1/Alternate/DeviceGray/Filter/FlateDecode>>']);
  });
});

const space = (): IccBased => createDocument().iccBased({ profile: cmykProfile() });

const paintWhite = (profile: Uint8Array, components: ReadonlyArray<number>, acknowledge?: boolean): void => {
  const document = createDocument();
  const iccSpace = document.iccBased({ profile });
  document.addPage(PAGE).draw(content => {
    content.fillColor(iccSpace.color(...components));
    content.graphicsState({ overprintFill: true, overprintMode: 1 });
    content.path(path => path.rect(0, 0, 10, 10));
    content.fill('nonzero', acknowledge === undefined ? undefined : { acknowledgeInvisibleOverprint: acknowledge });
  });
};

describe('ICCBased colours', () => {
  it.each([[[0.1, 0.2, 0.3, 0.4]], [[0, 1, 0, 1]]])('takes components %j', components => {
    expect(space().color(...components).components).toStrictEqual(components);
  });

  it.each([[[0.1, 0.2, 0.3]], [[0.1, 0.2, 0.3, 0.4, 0.5]], [[-Number.MIN_VALUE, 0, 0, 0]], [[0, 0, 0, 1 + Number.EPSILON]], [[0, Number.NaN, 0, 0]]])(
    'refuses components %j with color-components',
    components => {
      const create = (): IccColor => space().color(...components);
      expect(create).toThrow(expect.objectContaining({ constructor: ValidationError, reason: 'color-components' }));
    },
  );

  it('gives a frozen colour that keeps no reference to the caller array', () => {
    const values = [0.1, 0.2, 0.3, 0.4];
    const color = space().color(...values);
    values[0] = 0.9;
    expect([Object.isFrozen(color), Object.isFrozen(color.components), color.components]).toStrictEqual([true, true, [0.1, 0.2, 0.3, 0.4]]);
  });

  it('writes components 0 and 1 in fill and stroke', () => {
    const document = createDocument();
    const cmykSpace = document.iccBased({ profile: cmykProfile() });
    document.addPage(PAGE).draw(content => {
      content.fillColor(cmykSpace.color(0, 1, 0, 1));
      content.strokeColor(cmykSpace.color(1, 0, 1, 0));
    });
    expect(pageContent(reload(document.save()), 0)).toBe('q\n/CS1 cs\n0 1 0 1 scn\n/CS1 CS\n1 0 1 0 SCN\nQ\n');
  });

  describe('fillColor and strokeColor refuse', () => {
    it.each(['fillColor', 'strokeColor'] as const)('in %s a hand-built colour with one component too few, writing nothing', operation => {
      const document = createDocument();
      const cmykSpace = document.iccBased({ profile: cmykProfile() });
      document.addPage(PAGE).draw(content => {
        content.fillColor(cmyk(0.5, 0, 0, 0));
        expect(() => {
          content[operation]({ kind: 'ICCBased', space: cmykSpace, components: [0.1, 0.2, 0.3] });
        }).toThrow(expect.objectContaining({ constructor: ValidationError, reason: 'color-components' }));
      });
      expect(pageContent(reload(document.save()), 0)).toBe('q\n0.5 0 0 0 k\nQ\n');
    });

    it.each([50, -0.1, Number.NaN])('a hand-built colour with a component of %d', component => {
      const document = createDocument();
      const cmykSpace = document.iccBased({ profile: cmykProfile() });
      document.addPage(PAGE).draw(content => {
        expect(() => {
          content.fillColor({ kind: 'ICCBased', space: cmykSpace, components: [0.1, component, 0.2, 0.3] });
        }).toThrow(expect.objectContaining({ constructor: ValidationError, reason: 'color-components' }));
      });
      expect(pageContent(reload(document.save()), 0)).toBe('q\nQ\n');
    });

    it('the space passed in place of a colour', () => {
      const document = createDocument();
      const cmykSpace = document.iccBased({ profile: cmykProfile() });
      document.addPage(PAGE).draw(content => {
        expect(() => {
          // @ts-expect-error -- a caller without type checking can pass the space itself.
          content.fillColor(cmykSpace);
        }).toThrow(expect.objectContaining({ constructor: ValidationError, reason: 'color-components' }));
      });
      expect(pageContent(reload(document.save()), 0)).toBe('q\nQ\n');
    });

    it('a tint', () => {
      const document = createDocument();
      const cmykSpace = document.iccBased({ profile: cmykProfile() });
      document.addPage(PAGE).draw(content => {
        expect(() => {
          content.fillColor(cmykSpace.color(0.1, 0.2, 0.3, 0.4), 0.5);
        }).toThrow(ValidationError);
      });
      expect(pageContent(reload(document.save()), 0)).toBe('q\nQ\n');
    });

    it('a colour whose space another document created', () => {
      const other = space().color(0.1, 0.2, 0.3, 0.4);
      expect(() =>
        contentOf(content => {
          content.fillColor(other);
        }),
      ).toThrow(expect.objectContaining({ constructor: ValidationError, reason: 'foreign-color-space' }));
    });

    it('a colour drawn on a loaded page', () => {
      const created = createDocument();
      created.addPage(PAGE);
      const loaded = loadDocument(created.save().toBytes());
      const color = space().color(0.1, 0.2, 0.3, 0.4);
      expect(() => {
        loaded.page(0).appendContent(content => {
          content.fillColor(color);
        });
      }).toThrow(expect.objectContaining({ constructor: ValidationError, reason: 'foreign-color-space' }));
    });

    it('a colour drawn by content with no document to name its space', () => {
      const { content, finish } = createContentBuilder(5);
      expect(() => {
        content.fillColor(space().color(0.1, 0.2, 0.3, 0.4));
      }).toThrow(expect.objectContaining({ constructor: ValidationError, reason: 'foreign-color-space' }));
      expect(ascii(finish().data)).toBe('');
    });
  });

  it('accepts no other colour kind for the space', () => {
    const document = createDocument();
    const cmykSpace = document.iccBased({ profile: cmykProfile() });
    document.addPage(PAGE).draw(content => {
      expect(() => {
        // @ts-expect-error -- a caller without type checking can pass a colour of any kind.
        content.fillColor({ kind: 'CalRGB', space: cmykSpace, components: [0.1, 0.2, 0.3] });
      }).toThrow(expect.objectContaining({ constructor: InvalidArgumentError, reason: 'color-kind' }));
    });
    expect(pageContent(reload(document.save()), 0)).toBe('q\nQ\n');
  });

  // Either kind first, so that a sequence of its own for either kind would give both CS1.
  it.each([
    ['ICCBased', 'q\n/CS1 cs\n0.1 0.2 0.3 0.4 scn\n/CS2 CS\n0.5 SCN\nQ\n', ['ICCBased', 'Separation']],
    ['Separation', 'q\n/CS1 CS\n0.5 SCN\n/CS2 cs\n0.1 0.2 0.3 0.4 scn\nQ\n', ['Separation', 'ICCBased']],
  ] as const)('names an ICCBased space and a Separation on one page apart when the %s is used first', (first, content, order) => {
    const document = createDocument();
    const iccSpace = document.iccBased({ profile: cmykProfile() });
    const spot = document.separation({ name: 'Gold', alternate: cmyk(0, 0.2, 0.8, 0.1) });
    document.addPage(PAGE).draw(builder => {
      const steps = [
        (): void => {
          builder.fillColor(iccSpace.color(0.1, 0.2, 0.3, 0.4));
        },
        (): void => {
          builder.strokeColor(spot, 0.5);
        },
      ];
      for (const step of first === 'ICCBased' ? steps : steps.toReversed()) {
        step();
      }
    });
    const loaded = reload(document.save());
    const [profile] = profileStreams(loaded);
    const written = { ICCBased: `[/ICCBased ${String(profile)} 0 R]`, Separation: '[/Separation /Gold /DeviceCMYK' };
    expect([pageContent(loaded, 0), ...['CS1', 'CS2'].map(name => objectText(pageResource(loaded, 0, 'ColorSpace', name)).slice(0, 30))]).toStrictEqual([
      content,
      ...order.map(kind => written[kind].slice(0, 30)),
    ]);
  });

  describe('white overprint', () => {
    it('refuses an all-zero colour in a four-component space under overprint mode 1', () => {
      expect(() => {
        paintWhite(cmykProfile(), [0, 0, 0, 0]);
      }).toThrow(expect.objectContaining({ constructor: ValidationError, reason: 'invisible-overprint' }));
    });

    it.each([
      ['acknowledged', cmykProfile(), [0, 0, 0, 0], true],
      ['with one nonzero component', cmykProfile(), [0, 0, 0, 0.1], undefined],
      ['in a three-component space', rgbProfile(), [0, 0, 0], undefined],
    ] as const)('accepts an all-zero colour %s', (_, profile, components, acknowledge) => {
      expect(() => {
        paintWhite(profile, components, acknowledge);
      }).not.toThrow();
    });

    it('settles a group requirement against an ICCBased colour where the group is drawn', () => {
      const document = createDocument();
      const iccSpace = document.iccBased({ profile: cmykProfile() });
      const group = document.group({ bbox: rect(pt(0), pt(0), pt(10), pt(10)) }, content => {
        content.path(path => path.rect(0, 0, 10, 10));
        content.fill('nonzero');
      });
      document.addPage(PAGE).draw(content => {
        content.fillColor(iccSpace.color(0, 0, 0, 0));
        content.graphicsState({ overprintFill: true, overprintMode: 1 });
        expect(() => {
          content.group(group, [1, 0, 0, 1, 0, 0]);
        }).toThrow(expect.objectContaining({ constructor: ValidationError, reason: 'invisible-overprint' }));
      });
    });
  });
});

describe('ICCBased colours across a document', () => {
  // Three pages and a group drawing with one space, each with its own values.
  const document = createDocument({ fractionDigits: 3 });
  const profile = cmykProfile();
  const iccSpace = document.iccBased({ profile });
  const values = [
    [0.1, 0.2, 0.3, 0.4],
    [0.4, 0.3, 0.2, 0.1],
    [0.9, 0, 0.5, 0.25],
  ];
  const groupValues = [0.6, 0.7, 0, 0.05];
  const group = document.group({ bbox: rect(pt(0), pt(0), pt(10), pt(10)) }, content => {
    content.fillColor(iccSpace.color(...groupValues));
    content.path(path => path.rect(0, 0, 10, 10));
    content.fill('nonzero');
  });
  for (const [index, components] of values.entries()) {
    document.addPage({ ...PAGE, trimBox: PAGE.mediaBox }).draw(content => {
      content.fillColor(document.iccBased({ profile: profile.slice() }).color(...components));
      content.path(path => path.rect(10, 10, 50, 50));
      content.fill('nonzero');
      if (index === 0) {
        content.group(group, [1, 0, 0, 1, 70, 70]);
      }
    });
  }
  const saved = document.save().toBytes();

  it('holds one profile stream', () => {
    const loaded = loadDocument(saved);
    const streams = profileStreams(loaded);
    const references = [0, 1, 2].map(index => {
      const space = pageResource(loaded, index, 'ColorSpace', 'CS1');
      return space.kind === 'array' ? space.items[1] : undefined;
    });
    const [stream] = streams;
    expect(streams).toHaveLength(1);
    expect(references).toStrictEqual(Array.from({ length: 3 }, (): PdfReference | undefined => (stream === undefined ? undefined : pdfReference(stream, 0))));
  });

  it('reports each page’s ICCBased colours to walkPaints', () => {
    const loaded = loadDocument(saved);
    const colours = [0, 1, 2].map(index => {
      const seen: Array<unknown> = [];
      walkPaints(loaded, index, paint => {
        seen.push(paint.mark === 'colour' ? { space: paint.colour.space, components: paint.colour.components } : paint.mark);
        return undefined;
      });
      return seen;
    });
    const space = { family: 'ICCBased', components: 4 };
    expect(colours).toStrictEqual([
      [
        { space, components: values[0] },
        { space, components: groupValues },
      ],
      [{ space, components: values[1] }],
      [{ space, components: values[2] }],
    ]);
  });

  it('leaves the other PDF/X-4 rules satisfied after an output intent with the same profile', () => {
    // checkPdfX4 reads no page ICCBased space, so this guards only against the space disturbing the rules it does check.
    const loaded = loadDocument(saved);
    writeGtsPdfxOutputIntent(loaded, { outputProfile: profile, outputConditionIdentifier: 'Proof press', info: 'Synthetic CMYK' });
    writePdfX4Metadata(loaded, { metadataDate: pdfDate({ year: 2026, month: 12, day: 18, hour: 0, minute: 0, second: 0, offset: 'Z' }), trapped: 'False' });
    preparePdfX4Pages(loaded);
    const report = checkPdfX4(loadDocument(loaded.save().toBytes()));
    expect([report.summary, report.findings.filter(finding => finding.status === 'violation')]).toStrictEqual(['no-violation-found-by-these-rules', []]);
  });
});
