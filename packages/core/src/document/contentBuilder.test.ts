import type { ContentBuilder, GraphicsStateOptions, PathBuilder } from './contentBuilder.ts';

import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { ValidationError } from '../error/validationError.ts';
import { inflateZlib } from '../flate/inflate.ts';
import { mm, pt } from '../length/length.ts';
import { pdfName } from '../object/pdfObject.ts';
import { heldContiguousBytes } from '../object/streamBytes.ts';

import { cmyk, gray, rgb } from './color.ts';
import { createContentBuilder } from './contentBuilder.ts';
import { createDocument } from './pdfDocument.ts';
import { rect } from './rect.ts';
import { contentHandles, contentHooks } from './testing/contentFixture.ts';
import { entry, objectText, pageContent, pageResource, reload } from './testing/inspectSaved.ts';

const ascii = (bytes: Uint8Array): string => new TextDecoder('latin1').decode(bytes);

const DRAWING_OPERATIONS = [
  'clip',
  'dash',
  'fill',
  'fillAndStroke',
  'fillColor',
  'form',
  'graphicsState',
  'group',
  'image',
  'lineCap',
  'lineJoin',
  'lineWidth',
  'miterLimit',
  'optionalContent',
  'path',
  'restore',
  'save',
  'shading',
  'stroke',
  'strokeColor',
  'text',
  'transform',
];

// The content one call writes into a fresh builder, or the class of the error it throws.
const outcome = (draw: (content: ContentBuilder) => void, fractionDigits = 5): string => {
  const { content, finish } = createContentBuilder(fractionDigits, contentHooks({ handles }));
  try {
    draw(content);
  } catch (error: unknown) {
    return error instanceof ValidationError ? 'ValidationError' : String(error);
  }
  return ascii(finish().data);
};

// ISO 32000-1:2008, 11.3.5.2 and 11.3.5.3, Tables 136 and 137, in their order.
const BLEND_MODES = [
  'Normal',
  'Multiply',
  'Screen',
  'Overlay',
  'Darken',
  'Lighten',
  'ColorDodge',
  'ColorBurn',
  'HardLight',
  'SoftLight',
  'Difference',
  'Exclusion',
  'Hue',
  'Saturation',
  'Color',
  'Luminosity',
] as const satisfies Array<GraphicsStateOptions['blendMode']>;

// The document whose handles the content built here names.
const handles = contentHandles();
const spot = handles.separation({ name: 'Spot', alternate: cmyk(0, 0.5, 0, 0) });
const image = handles.image({ width: 1, height: 1, colorSpace: 'DeviceGray', bitsPerComponent: 8, samples: Uint8Array.of(0) });

const saves = (content: ContentBuilder, count: number): void => {
  for (let index = 0; index < count; index++) {
    content.save();
  }
};

const restores = (content: ContentBuilder, count: number): void => {
  for (let index = 0; index < count; index++) {
    content.restore();
  }
};

describe('content builder', () => {
  it('rejects all-zero dash arrays and allows an empty solid pattern', () => {
    const { content: builder } = createContentBuilder(5, contentHooks({ handles }));
    expect(() => {
      builder.dash([0, 0], 0);
    }).toThrow(ValidationError);
    expect(() => {
      builder.dash([], 0);
    }).not.toThrow();
  });

  it('rejects a miter limit below one', () => {
    const { content: builder } = createContentBuilder(5, contentHooks({ handles }));
    for (const limit of [0, 0.5, 0.999994]) {
      expect(() => {
        builder.miterLimit(limit);
      }).toThrow(ValidationError);
    }
    expect(() => {
      builder.miterLimit(1);
    }).not.toThrow();
  });

  it('formats path, graphics, and clipping operators exactly', () => {
    const { content: builder, finish } = createContentBuilder(5, contentHooks({ handles }));
    builder.save();
    builder.transform(1, 0, 0, 1, pt(2), pt(3));
    builder.lineWidth(0);
    builder.lineJoin('round');
    builder.lineCap('square');
    builder.miterLimit(4);
    builder.dash([pt(2), 1], 0);
    builder.path(p => p.moveTo(0, 0).lineTo(pt(10), 0).curveTo(10, 1, 9, 2, 8, 3).rect(1, 2, 3, 4).close());
    builder.clip('evenodd');
    builder.path(p => p.rect(0, 0, 5, 5));
    builder.fill('nonzero');
    builder.path(p => p.rect(0, 0, 5, 5));
    builder.fillAndStroke('evenodd');
    builder.restore();
    expect(ascii(finish().data)).toBe(
      'q\n1 0 0 1 2 3 cm\n0 w\n1 j\n2 J\n4 M\n[2 1] 0 d\n0 0 m\n10 0 l\n10 1 9 2 8 3 c\n1 2 3 4 re\nh\nW*\nn\n0 0 5 5 re\nf\n0 0 5 5 re\nB*\nQ\n',
    );
  });

  it('rejects unbalanced graphics state and nesting deeper than 28', () => {
    const { content: builder, finish } = createContentBuilder(5, contentHooks({ handles }));
    expect(() => {
      builder.restore();
    }).toThrow(ValidationError);
    builder.save();
    expect(() => finish()).toThrow(ValidationError);
    for (let index = 1; index < 28; index++) {
      builder.save();
    }
    expect(() => {
      builder.save();
    }).toThrow(ValidationError);
    for (let index = 0; index < 28; index++) {
      builder.restore();
    }
    expect(() => finish()).not.toThrow();
  });

  it('writes a Flate-compressed page content stream', () => {
    const document = createDocument();
    const page = document.addPage({ mediaBox: rect(pt(0), pt(0), pt(100), pt(100)) });
    page.draw(c => {
      c.path(p => p.rect(0, 0, 10, 10));
      c.fill('nonzero');
    });
    const saved = reload(document.save());
    const contents = entry(saved, saved.get(saved.page(0).reference), 'Contents');
    // ISO 32000-1:2008, 7.4.4: FlateDecode data inflates with zlib.
    expect([
      entry(saved, contents, 'Filter'),
      contents.kind === 'stream' ? ascii(inflateZlib(heldContiguousBytes(contents.data)).data) : contents.kind,
    ]).toStrictEqual([pdfName('FlateDecode'), 'q\n0 0 10 10 re\nf\nQ\n']);
  });

  it('hands draw callbacks only drawing operations and refuses use after the callback', () => {
    const document = createDocument();
    const page = document.addPage({ mediaBox: rect(pt(0), pt(0), pt(10), pt(10)) });
    const retained: Array<ContentBuilder> = [];
    page.draw(content => {
      retained.push(content);
      expect([Object.keys(content).toSorted(), Object.isFrozen(content)]).toStrictEqual([DRAWING_OPERATIONS, true]);
    });
    expect(() => {
      retained[0]?.path(path => path.rect(0, 0, 1, 1));
    }).toThrow(ValidationError);
  });

  it('does not mutate a finished builder before rejecting a command', () => {
    let registrations = 0;
    const { content, finish } = createContentBuilder(5, {
      ...contentHooks({ handles }),
      registerGraphicsState: () => {
        registrations++;
        return 'GS1';
      },
    });
    finish();
    expect(() => {
      content.graphicsState({ fillAlpha: 0.5 });
    }).toThrow(ValidationError);
    expect(() => {
      content.save();
    }).toThrow(ValidationError);
    expect(() => {
      finish();
    }).not.toThrow();
    let pathCalled = false;
    expect(() => {
      content.path(path => {
        pathCalled = true;
        return path;
      });
    }).toThrow(ValidationError);
    expect([registrations, pathCalled]).toStrictEqual([0, false]);
  });

  it.each([
    ['without a tint', undefined, 'ValidationError'],
    ['with tint NaN', Number.NaN, 'ValidationError'],
    ['with tint -0.01', -0.01, 'ValidationError'],
    ['with tint 1.01', 1.01, 'ValidationError'],
    ['with tint 0', 0, '/CS1 cs\n0 scn\n'],
    ['with tint 1', 1, '/CS1 cs\n1 scn\n'],
  ])('fills with a separation %s', (_, tint, expected) => {
    expect(
      outcome(content => {
        content.fillColor(spot, tint);
      }),
    ).toBe(expected);
  });

  it('refuses a tint for a device colour and writes each device operator for fill and stroke', () => {
    expect([
      outcome(content => {
        content.fillColor(cmyk(0, 0, 0, 1), 0.5);
      }),
      outcome(content => {
        content.strokeColor(rgb(0, 0, 1), 1);
      }),
      outcome(content => {
        content.fillColor(rgb(0.25, 0.5, 1));
        content.strokeColor(gray(0.5));
      }),
    ]).toStrictEqual(['ValidationError', 'ValidationError', '0.25 0.5 1 rg\n0.5 G\n']);
  });

  // ISO 32000-1:2008, 8.6.8, Table 74: each colour kind the builder writes has its own operator for stroking and nonstroking paint.
  it('writes the operator of each colour kind for fill and stroke', () => {
    expect(
      outcome(content => {
        content.fillColor(cmyk(0.1, 0.2, 0.3, 0.4));
        content.strokeColor(cmyk(0.4, 0.3, 0.2, 0.1));
        content.fillColor(rgb(0.1, 0.2, 0.3));
        content.strokeColor(rgb(0.3, 0.2, 0.1));
        content.fillColor(gray(0.1));
        content.strokeColor(gray(0.2));
        content.fillColor(spot, 0.25);
        content.strokeColor(spot, 0.75);
      }),
    ).toBe('0.1 0.2 0.3 0.4 k\n0.4 0.3 0.2 0.1 K\n0.1 0.2 0.3 rg\n0.3 0.2 0.1 RG\n0.1 g\n0.2 G\n/CS1 cs\n0.25 scn\n/CS1 CS\n0.75 SCN\n');
  });

  // A kind inherited from Object.prototype, such as toString, is not one the builder writes either.
  it.each([
    ['Lab', 'fillColor', undefined],
    ['Lab', 'strokeColor', undefined],
    ['Lab', 'fillColor', 1],
    ['toString', 'fillColor', undefined],
    ['constructor', 'strokeColor', undefined],
  ] as const)('refuses colour kind %s in %s with tint %s and keeps the content written so far', (kind, operation, tint) => {
    const { content, finish } = createContentBuilder(5, contentHooks({ handles }));
    content.fillColor(gray(0.5));
    const paint = (): void => {
      // @ts-expect-error -- a caller without type checking can pass a colour of any kind.
      content[operation]({ kind, components: [0.1, 0.2, 0.3, 0.4] }, tint);
    };
    expect(paint).toThrow(InvalidArgumentError);
    expect(paint).toThrow(expect.objectContaining({ reason: 'color-kind', argument: 'color' }));
    expect(ascii(finish().data)).toBe('0.5 g\n');
  });

  // ISO 32000-1:2008, 8.6.8, Table 74: k takes four operands, rg three and g one, each from 0.0 to 1.0, and the refused colour does not become the current one, so the white check still sees the zero DeviceCMYK set before it (8.6.7).
  it.each([
    ['percentages', { kind: 'DeviceCMYK', components: [1, 50, 3, 0] }],
    ['a negative component', { kind: 'DeviceCMYK', components: [1, 0.5, -0.3, 0] }],
    ['a component that is not a number', { kind: 'DeviceGray', components: ['0.5'] }],
    ['too few DeviceCMYK components', { kind: 'DeviceCMYK', components: [1, 0] }],
    ['too many DeviceRGB components', { kind: 'DeviceRGB', components: [1, 0, 0, 0] }],
    ['two DeviceGray components', { kind: 'DeviceGray', components: [1, 0] }],
    ['no components', { kind: 'DeviceGray' }],
  ])('refuses a hand-built colour with %s, writing nothing', (_, color) => {
    const { content, finish } = createContentBuilder(5, contentHooks({ handles }));
    content.fillColor(cmyk(0, 0, 0, 0));
    content.strokeColor(cmyk(0, 0, 0, 0));
    content.graphicsState({ overprintFill: true, overprintStroke: true, overprintMode: 1 });
    for (const operation of ['fillColor', 'strokeColor'] as const) {
      expect(() => {
        // @ts-expect-error -- a caller without type checking can give a colour any components.
        content[operation](color);
      }).toThrow(expect.objectContaining({ constructor: ValidationError, reason: 'color-components' }));
    }
    for (const paint of ['fill', 'stroke'] as const) {
      expect(() => {
        content[paint]('nonzero');
      }).toThrow(expect.objectContaining({ constructor: ValidationError, reason: 'invisible-overprint' }));
    }
    expect(ascii(finish().data)).toBe('0 0 0 0 k\n0 0 0 0 K\n/GS1 gs\n');
  });

  it('keeps the colour set when the caller changes the components given', () => {
    const components: [number, number, number, number] = [0, 0, 0, 0];
    const { content, finish } = createContentBuilder(5, contentHooks({ handles }));
    content.fillColor({ kind: 'DeviceCMYK', components });
    components[3] = 1;
    content.graphicsState({ overprintFill: true, overprintMode: 1 });
    expect(() => {
      content.fill('nonzero');
    }).toThrow(expect.objectContaining({ constructor: ValidationError, reason: 'invisible-overprint' }));
    expect(ascii(finish().data)).toBe('0 0 0 0 k\n/GS1 gs\n');
  });

  // The refused colour does not become the current colour, so the white check still sees the zero DeviceCMYK set before it (ISO 32000-1:2008, 8.6.7).
  it.each([
    [
      'fillColor',
      { overprintFill: true, overprintMode: 1 },
      (content: ContentBuilder): void => {
        content.fill('nonzero');
      },
    ],
    [
      'strokeColor',
      { overprintStroke: true, overprintMode: 1 },
      (content: ContentBuilder): void => {
        content.stroke();
      },
    ],
  ] as const)('keeps the current colour in the graphics state when %s refuses a colour kind', (operation, overprint, paint) => {
    const { content } = createContentBuilder(5, contentHooks({ handles }));
    content[operation](cmyk(0, 0, 0, 0));
    content.graphicsState(overprint);
    expect(() => {
      // @ts-expect-error -- a caller without type checking can pass a colour of any kind.
      content[operation]({ kind: 'Lab', components: [0.1, 0.2, 0.3, 0.4] });
    }).toThrow(expect.objectContaining({ constructor: InvalidArgumentError, reason: 'color-kind' }));
    content.path(path => path.rect(0, 0, 5, 5));
    expect(() => {
      paint(content);
    }).toThrow(expect.objectContaining({ constructor: ValidationError, reason: 'invisible-overprint' }));
  });

  // ISO 32000-1:2008, 8.2, Figure 9: a path object holds path construction operators, then clipping and painting ones, and no other operator.
  it.each<[string, (content: ContentBuilder) => void]>([
    [
      'save',
      content => {
        content.save();
      },
    ],
    [
      'restore',
      content => {
        content.restore();
      },
    ],
    [
      'transform',
      content => {
        content.transform(1, 0, 0, 1, 5, 5);
      },
    ],
    [
      'lineWidth',
      content => {
        content.lineWidth(2);
      },
    ],
    [
      'lineJoin',
      content => {
        content.lineJoin('round');
      },
    ],
    [
      'lineCap',
      content => {
        content.lineCap('round');
      },
    ],
    [
      'miterLimit',
      content => {
        content.miterLimit(4);
      },
    ],
    [
      'dash',
      content => {
        content.dash([1], 0);
      },
    ],
    [
      'fillColor',
      content => {
        content.fillColor(gray(0.5));
      },
    ],
    [
      'strokeColor',
      content => {
        content.strokeColor(gray(0.5));
      },
    ],
    [
      'graphicsState',
      content => {
        content.graphicsState({ fillAlpha: 0.5 });
      },
    ],
  ])('refuses %s while a path is being constructed, writing nothing', (_, operation) => {
    const { content, finish } = createContentBuilder(5, contentHooks({ handles }));
    content.save();
    content.path(path => path.rect(0, 0, 5, 5));
    const refused = (): void => {
      operation(content);
    };
    expect(refused).toThrow(expect.objectContaining({ constructor: ValidationError, reason: 'text-object' }));
    content.fill('nonzero');
    content.restore();
    expect(ascii(finish().data)).toBe('q\n0 0 5 5 re\nf\nQ\n');
  });

  // ISO 32000-1:2008, 8.4.3.2 allows width 0; the check runs on the value as written, so a width that rounds to zero is accepted.
  it.each([
    [-1, 'ValidationError'],
    [-0.000001, '0 w\n'],
    [0.000001, '0 w\n'],
    [pt(-0.01), 'ValidationError'],
  ])('checks line width %s as written', (width, expected) => {
    expect(
      outcome(content => {
        content.lineWidth(width);
      }),
    ).toBe(expected);
  });

  // ISO 32000-1:2008, 8.4.3.6: dash lengths and phase are non-negative, and a nonempty array is not all zero.
  it.each([
    [[-1, 2], 0, 'ValidationError'],
    [[1, 2], -1, 'ValidationError'],
    [[0.000001], 0, 'ValidationError'],
    [[0, 1], 0, '[0 1] 0 d\n'],
    [[3], pt(1.5), '[3] 1.5 d\n'],
  ])('checks dash array %j with phase %s', (array, phase, expected) => {
    expect(
      outcome(content => {
        content.dash(array, phase);
      }),
    ).toBe(expected);
  });

  it('checks a miter limit given as a length', () => {
    expect([
      outcome(content => {
        content.miterLimit(pt(0.5));
      }),
      outcome(content => {
        content.miterLimit(pt(1));
      }),
    ]).toStrictEqual(['ValidationError', '1 M\n']);
  });

  it.each([
    ['fillAlpha', -0.1, 'ValidationError'],
    ['fillAlpha', 1.01, 'ValidationError'],
    ['fillAlpha', Number.NaN, 'ValidationError'],
    ['fillAlpha', 0, '/GS1 gs\n'],
    ['fillAlpha', 1, '/GS1 gs\n'],
    ['strokeAlpha', -0.1, 'ValidationError'],
    ['strokeAlpha', 1.01, 'ValidationError'],
    ['strokeAlpha', Number.NaN, 'ValidationError'],
    ['strokeAlpha', 0, '/GS1 gs\n'],
    ['strokeAlpha', 1, '/GS1 gs\n'],
  ] as const)('checks %s %d', (key, value, expected) => {
    expect(
      outcome(content => {
        content.graphicsState({ [key]: value });
      }),
    ).toBe(expected);
  });

  // ISO 32000-1:2008, 11.3.5, Tables 136 and 137: the separable and non-separable blend modes, each written as the BM name it is given (8.4.5, Table 58).
  it('writes each of the 16 standard blend modes as its own BM name', () => {
    const document = createDocument();
    document.addPage({ mediaBox: rect(pt(0), pt(0), pt(10), pt(10)) }).draw(content => {
      for (const blendMode of BLEND_MODES) {
        content.graphicsState({ blendMode });
      }
    });
    const saved = reload(document.save());
    expect(BLEND_MODES.map((_, index) => objectText(pageResource(saved, 0, 'ExtGState', `GS${String(index + 1)}`)))).toStrictEqual([
      '<</BM/Normal>>',
      '<</BM/Multiply>>',
      '<</BM/Screen>>',
      '<</BM/Overlay>>',
      '<</BM/Darken>>',
      '<</BM/Lighten>>',
      '<</BM/ColorDodge>>',
      '<</BM/ColorBurn>>',
      '<</BM/HardLight>>',
      '<</BM/SoftLight>>',
      '<</BM/Difference>>',
      '<</BM/Exclusion>>',
      '<</BM/Hue>>',
      '<</BM/Saturation>>',
      '<</BM/Color>>',
      '<</BM/Luminosity>>',
    ]);
  });

  // A name is case-sensitive (ISO 32000-1:2008, 7.3.5), Compatible is outside Tables 136 and 137 (11.7.4.2), constructor is inherited from Object.prototype, and a non-string must not pass by converting to a mode's name.
  it.each([
    ['the name Foo', 'Foo'],
    ['the name multiply', 'multiply'],
    ['the name Compatible', 'Compatible'],
    ['the name constructor', 'constructor'],
    ['the empty name', ''],
    ['the number 42', 42],
    ['an object whose string is Multiply', { toString: (): string => 'Multiply' }],
  ])('refuses %s as a blend mode and keeps the content written so far', (_, blendMode) => {
    const { content, finish } = createContentBuilder(5, contentHooks({ handles }));
    content.fillColor(gray(0.5));
    const set = (): void => {
      // @ts-expect-error -- a caller without type checking can pass any value.
      content.graphicsState({ blendMode });
    };
    expect(set).toThrow(InvalidArgumentError);
    expect(set).toThrow(expect.objectContaining({ reason: 'graphics-state-options', argument: 'options.blendMode' }));
    expect(ascii(finish().data)).toBe('0.5 g\n');
  });

  // The refused call does not set the overprint state it also names, so painting the zero DeviceCMYK fill stays allowed (ISO 32000-1:2008, 8.6.7).
  it('keeps the overprint state when graphicsState refuses a blend mode', () => {
    const { content } = createContentBuilder(5, contentHooks({ handles }));
    content.fillColor(cmyk(0, 0, 0, 0));
    expect(() => {
      // @ts-expect-error -- a caller without type checking can pass any blend mode.
      content.graphicsState({ overprintFill: true, overprintMode: 1, blendMode: 'Foo' });
    }).toThrow(expect.objectContaining({ constructor: InvalidArgumentError, reason: 'graphics-state-options' }));
    content.path(path => path.rect(0, 0, 5, 5));
    expect(() => {
      content.fill('nonzero');
    }).not.toThrow();
  });

  // ISO 32000-1:2008, 8.4.5, Table 58 gives OPM the values 0 and 1, and OP and op booleans.
  it.each([
    ['overprintMode', 7],
    ['overprintMode', 0.5],
    ['overprintMode', true],
    ['overprintMode', null],
    ['overprintFill', 1],
    ['overprintStroke', 'false'],
    ['overprintStroke', null],
  ])('refuses %s %j and keeps the content written and the state set so far', (option, value) => {
    const { content, finish } = createContentBuilder(5, contentHooks({ handles }));
    content.fillColor(cmyk(0, 0, 0, 0));
    content.graphicsState({ overprintFill: true, overprintMode: 1 });
    const set = (): void => {
      content.graphicsState({ overprintFill: false, [option]: value });
    };
    expect(set).toThrow(InvalidArgumentError);
    expect(set).toThrow(expect.objectContaining({ reason: 'graphics-state-options', argument: `options.${option}` }));
    content.path(path => path.rect(0, 0, 5, 5));
    expect(() => {
      content.fill('nonzero');
    }).toThrow(expect.objectContaining({ constructor: ValidationError, reason: 'invisible-overprint' }));
    content.clip('nonzero');
    expect(ascii(finish().data)).toBe('0 0 0 0 k\n/GS1 gs\n0 0 5 5 re\nW\nn\n');
  });

  // ISO 32000-1:2008, 8.4.5, Table 58: OP alone sets both overprint flags, so on a page each flag set alone is written beside the other's current value.
  it.each([
    [{ overprintStroke: true }, '<</OP true/op false>>'],
    [{ overprintFill: true }, '<</OP false/op true>>'],
  ] as const)('writes both overprint keys on a page for %j', (options, expected) => {
    const document = createDocument();
    document.addPage({ mediaBox: rect(pt(0), pt(0), pt(10), pt(10)) }).draw(content => {
      content.graphicsState(options);
    });
    expect(objectText(pageResource(reload(document.save()), 0, 'ExtGState', 'GS1'))).toBe(expected);
  });

  // ISO 32000-1:2008, Annex C, Table C.1 allows 28 levels, and painting an image adds the q around its Do.
  it.each([
    [27, `${'q\n'.repeat(27)}q\n1 0 0 1 0 0 cm\n/Im1 Do\nQ\n${'Q\n'.repeat(27)}`],
    [28, 'ValidationError'],
  ])('paints an image after %i saves', (depth, expected) => {
    expect(
      outcome(content => {
        saves(content, depth);
        content.image(image, [1, 0, 0, 1, 0, 0]);
        restores(content, depth);
      }),
    ).toBe(expected);
  });

  // ISO 32000-1:2008, 8.4.1, Tables 52 and 53: the path is no part of the graphics state, so no Q after the content drops it, and the next paint on the page would draw it too.
  it.each<[string, (path: PathBuilder) => PathBuilder]>([
    ['a rectangle', path => path.rect(10, 10, 20, 20)],
    ['a move alone', path => path.moveTo(1, 1)],
    ['a circle', path => path.circle(5, 5, 5)],
  ])('refuses a page draw, a group and appended content that leave %s neither painted nor clipped', (_, draw) => {
    const document = createDocument();
    const page = document.addPage({ mediaBox: rect(pt(0), pt(0), pt(100), pt(100)) });
    const leave = (content: ContentBuilder): void => {
      content.path(draw);
    };
    const refused: unknown = expect.objectContaining({ constructor: ValidationError, reason: 'text-object' });
    expect(() => {
      page.draw(leave);
    }).toThrow(refused);
    expect(() => document.group({ bbox: rect(pt(0), pt(0), pt(9), pt(9)) }, leave)).toThrow(refused);
    page.draw(content => {
      content.path(path => path.rect(60, 60, 20, 20));
      content.fill('nonzero');
    });
    const loaded = reload(document.save());
    expect(() => {
      loaded.page(0).appendContent(leave);
    }).toThrow(refused);
    expect(pageContent(reload(loaded.save()), 0)).toBe('q\n60 60 20 20 re\nf\nQ\n');
  });

  it.each(['fill', 'stroke', 'fillAndStroke', 'clip'] as const)('ends a path with %s', operation => {
    expect(
      outcome(content => {
        content.path(path => path.rect(0, 0, 5, 5));
        content[operation]('nonzero');
      }),
    ).toBe(`0 0 5 5 re\n${{ fill: 'f\n', stroke: 'S\n', fillAndStroke: 'B\n', clip: 'W\nn\n' }[operation]}`);
  });

  it('refuses a retained path builder after finish', () => {
    const { content, finish } = createContentBuilder(5, contentHooks({ handles }));
    let retained: PathBuilder | undefined;
    content.path(path => {
      retained = path;
      return path.moveTo(0, 0);
    });
    content.stroke();
    expect(ascii(finish().data)).toBe('0 0 m\nS\n');
    expect(() => retained?.moveTo(1, 1)).toThrow(ValidationError);
  });

  it('writes numbers with the fraction digits it was created with', () => {
    expect([
      outcome(content => {
        content.lineWidth(0.125);
      }, 2),
      outcome(content => {
        content.lineWidth(0.125);
      }, 5),
    ]).toStrictEqual(['0.12 w\n', '0.125 w\n']);
  });
});

// The overprint flags a page graphics state writes: ISO 32000-1:2008, 8.4.5, Table 58 sets both when either is given, taking the other from the current state.
const modelKey = (options: GraphicsStateOptions, state: { fill: boolean; stroke: boolean }): string => {
  const given = options.overprintFill !== undefined || options.overprintStroke !== undefined;
  const fill = given ? (options.overprintFill ?? state.fill) : undefined;
  const stroke = given ? (options.overprintStroke ?? state.stroke) : undefined;
  state.fill = fill ?? state.fill;
  state.stroke = stroke ?? state.stroke;
  return JSON.stringify([options.fillAlpha, options.strokeAlpha, options.blendMode, stroke, fill, options.overprintMode, options.softMask]);
};

// The same options with their keys inserted in the opposite order.
const reordered = (options: GraphicsStateOptions): GraphicsStateOptions => {
  const copy: GraphicsStateOptions = {};
  if (options.softMask !== undefined) {
    copy.softMask = options.softMask;
  }
  if (options.overprintMode !== undefined) {
    copy.overprintMode = options.overprintMode;
  }
  if (options.overprintStroke !== undefined) {
    copy.overprintStroke = options.overprintStroke;
  }
  if (options.overprintFill !== undefined) {
    copy.overprintFill = options.overprintFill;
  }
  if (options.blendMode !== undefined) {
    copy.blendMode = options.blendMode;
  }
  if (options.strokeAlpha !== undefined) {
    copy.strokeAlpha = options.strokeAlpha;
  }
  if (options.fillAlpha !== undefined) {
    copy.fillAlpha = options.fillAlpha;
  }
  return copy;
};

// What a sequence of saves (true) and restores (false) writes and how deep it goes, or the error class when it leaves 0 to 28 levels or ends unbalanced.
type Nesting = 'ValidationError' | readonly [string, number];

const modelNesting = (operations: ReadonlyArray<boolean>): Nesting => {
  let depth = 0;
  let deepest = 0;
  for (const save of operations) {
    depth += save ? 1 : -1;
    deepest = Math.max(deepest, depth);
    if (depth < 0 || depth > 28) {
      return 'ValidationError';
    }
  }
  return depth === 0 ? [operations.map(save => (save ? 'q\n' : 'Q\n')).join(''), deepest] : 'ValidationError';
};

const nesting = (operations: ReadonlyArray<boolean>): Nesting => {
  const { content, finish } = createContentBuilder(5, contentHooks({ handles }));
  try {
    for (const save of operations) {
      if (save) {
        content.save();
      } else {
        content.restore();
      }
    }
    const finished = finish();
    return [ascii(finished.data), finished.summary.depth];
  } catch (error: unknown) {
    if (error instanceof ValidationError) {
      return 'ValidationError';
    }
    throw error;
  }
};

const OPTION_KEYS = ['fillAlpha', 'strokeAlpha', 'blendMode', 'overprintFill', 'overprintStroke', 'overprintMode', 'softMask'] as const;

// The options with one key taken from the donor, or removed when the donor lacks it.
const swapped = (first: GraphicsStateOptions, donor: GraphicsStateOptions, key: keyof GraphicsStateOptions): GraphicsStateOptions => {
  const copy = { ...first };
  const value = donor[key];
  if (value === undefined) {
    Reflect.deleteProperty(copy, key);
  } else {
    Reflect.set(copy, key, value);
  }
  return copy;
};

// Climbs or descends to each target depth in turn and then back to 0, so the sequence never restores below 0 and passes 28 only when a target does.
const balanced = fc.array(fc.oneof(fc.integer({ min: 0, max: 5 }), fc.constantFrom(27, 28, 29)), { maxLength: 8 }).map(targets => {
  const operations: Array<boolean> = [];
  let depth = 0;
  for (const target of [...targets, 0]) {
    for (; depth < target; depth++) {
      operations.push(true);
    }
    for (; depth > target; depth--) {
      operations.push(false);
    }
  }
  return operations;
});

describe('properties', () => {
  // Balanced sequences reach the valid branch and the 28-level limit; unconstrained ones mostly underflow or end unbalanced.
  const sequence = fc.oneof(balanced, fc.array(fc.boolean(), { maxLength: 40 }));

  it('accepts a save and restore sequence exactly when it stays within 0 to 28 levels and ends balanced', async () => {
    await fc.assert(
      fc.property(sequence, operations => {
        expect(nesting(operations)).toStrictEqual(modelNesting(operations));
      }),
    );
  });

  const options = fc.record(
    {
      fillAlpha: fc.constantFrom(0, 0.5, 1),
      strokeAlpha: fc.constantFrom(0, 1),
      blendMode: fc.constantFrom(...BLEND_MODES),
      overprintFill: fc.boolean(),
      overprintStroke: fc.boolean(),
      overprintMode: fc.constantFrom(0, 1),
      softMask: fc.constant('None'),
    },
    { requiredKeys: [] },
  );

  it('gives two graphics states one name exactly when they set the same parameters, whatever their key order', async () => {
    await fc.assert(
      fc.property(options, options, (first, donor) => {
        // The reordered copy and each one-key change are the near misses of equality, which two independent records rarely are.
        for (const second of [reordered(first), donor, ...OPTION_KEYS.map(key => swapped(first, donor, key))]) {
          const state = { fill: false, stroke: false };
          const same = modelKey(first, state) === modelKey(second, state);
          const written = outcome(content => {
            content.graphicsState(first);
            content.graphicsState(second);
          });
          expect(written).toBe(`/GS1 gs\n/GS${same ? '1' : '2'} gs\n`);
        }
      }),
    );
  });
});

// The path operators one draw writes into a fresh builder.
const written = (draw: (path: PathBuilder) => PathBuilder, fractionDigits = 5): string => {
  const { content, finish } = createContentBuilder(fractionDigits, contentHooks({ handles }));
  content.path(draw);
  content.fill('nonzero');
  return ascii(finish().data).replace(/f\n$/u, '');
};

// The error a draw throws, and what the builder holds after it.
const refusal = (draw: (path: PathBuilder) => PathBuilder): { error: unknown; data: string } => {
  const { content, finish } = createContentBuilder(5, contentHooks({ handles }));
  let error: unknown;
  try {
    content.path(draw);
    content.fill('nonzero');
  } catch (error_: unknown) {
    error = error_;
  }
  return { error, data: ascii(finish().data) };
};

describe('path shapes', () => {
  const FULL_TURN =
    '10 0 m\n10 5.52285 5.52285 10 0 10 c\n-5.52285 10 -10 5.52285 -10 0 c\n-10 -5.52285 -5.52285 -10 0 -10 c\n5.52285 -10 10 -5.52285 10 0 c\n';
  const FULL_TURN_CLOCKWISE =
    '10 0 m\n10 -5.52285 5.52285 -10 0 -10 c\n-5.52285 -10 -10 -5.52285 -10 0 c\n-10 5.52285 -5.52285 10 0 10 c\n5.52285 10 10 5.52285 10 0 c\n';

  it('writes a circle as a closed subpath of four curves from the positive x axis counter-clockwise', () => {
    expect(written(p => p.circle(pt(50), pt(50), mm(10)))).toBe(
      '78.34646 50 m\n78.34646 65.65532 65.65532 78.34646 50 78.34646 c\n34.34468 78.34646 21.65354 65.65532 21.65354 50 c\n21.65354 34.34468 34.34468 21.65354 50 21.65354 c\n65.65532 21.65354 78.34646 34.34468 78.34646 50 c\nh\n',
    );
  });

  it('writes an ellipse with its x radius along x and its y radius along y', () => {
    expect(written(p => p.ellipse(10, 20, 30, 15))).toBe(
      '40 20 m\n40 28.28427 26.56854 35 10 35 c\n-6.56854 35 -20 28.28427 -20 20 c\n-20 11.71573 -6.56854 5 10 5 c\n26.56854 5 40 11.71573 40 20 c\nh\n',
    );
  });

  it('writes arcs from the start angle, counter-clockwise for a positive sweep, in pieces of at most 90 degrees', () => {
    expect([
      written(p => p.arc(5, 7, 10, 30, 90)),
      written(p => p.arc(0, 0, 10, 0, 360)),
      written(p => p.arc(5, 7, 10, 60, -45)),
      written(p => p.arc(5, 7, 10, 30, 200)),
      written(p => p.arc(0, 0, 10, 0, 90.01)),
    ]).toStrictEqual([
      '13.66025 12 m\n10.89883 16.78293 4.78293 18.42168 0 15.66025 c\n',
      FULL_TURN,
      '10 15.66025 m\n12.29684 14.33417 13.97283 12.14999 14.65926 9.58819 c\n',
      '13.66025 12 m\n11.66439 15.45695 7.80382 17.3958 3.83907 16.93238 c\n-0.12568 16.46897 -3.43505 13.69208 -4.5799 9.86803 c\n-5.72474 6.04399 -4.48572 1.9054 -1.42788 -0.66044 c\n',
      '10 0 m\n10 2.65247 8.94619 5.19627 7.07045 7.07168 c\n5.19471 8.9471 2.65072 10.00046 -0.00175 10 c\n',
    ]);
  });

  it('turns a sweep beyond one full turn into exactly one full turn', () => {
    expect([written(p => p.arc(0, 0, 10, 0, 361)), written(p => p.arc(0, 0, 10, 0, -360)), written(p => p.arc(0, 0, 10, 0, -361))]).toStrictEqual([
      FULL_TURN,
      FULL_TURN_CLOCKWISE,
      FULL_TURN_CLOCKWISE,
    ]);
  });

  it('places piece ends at multiples of 90 degrees exactly on the axes', () => {
    // At this radius and precision, the sine and cosine kernels' residues at 90, 180 and 270 degrees (about 1e-16) would show in the tenth digit.
    const ends = written(p => p.arc(0, 0, 1e9, 90, 180), 10)
      .trim()
      .split('\n')
      .map(line => line.split(' ').slice(-3, -1).join(' '));
    expect(ends).toStrictEqual(['0 1000000000', '-1000000000 0', '0 -1000000000']);
  });

  it('ends the last piece at the start plus the sweep, not at the sweep divided and multiplied back', () => {
    // Here (sweep * 3) / 3 differs from the sweep by about 3e-14 degrees, which would move the end off the axis.
    expect(
      written(p => p.arc(0, 0, 1e9, 242.6539975756137, -242.6539975756137), 10)
        .trim()
        .split('\n')
        .at(-1),
    ).toBe('643350523.8181624562 909565412.9700650442 1000000000 491130468.3773029 1000000000 0 c');
  });

  it('reduces the start angle to one turn before adding the sweep to it', () => {
    expect([written(p => p.arc(0, 0, 10, 1e20, 90)), written(p => p.arc(0, 0, 10, 1e17, 90))]).toStrictEqual([
      '1.73648 -9.84808 m\n7.17542 -8.88905 10.80711 -3.70246 9.84808 1.73648 c\n',
      '1.73648 -9.84808 m\n7.17542 -8.88905 10.80711 -3.70246 9.84808 1.73648 c\n',
    ]);
  });

  it('starts an arc with a move on an empty path and with a line from the current point otherwise', () => {
    expect([
      written(p => p.arc(0, 0, 10, 0, 0)),
      written(p => p.moveTo(1, 2).arc(0, 0, 10, 0, 0)),
      written(p => p.moveTo(1, 2).arc(0, 0, 10, 0, 90)),
    ]).toStrictEqual(['10 0 m\n', '1 2 m\n10 0 l\n', '1 2 m\n10 0 l\n10 5.52285 5.52285 10 0 10 c\n']);
  });

  it.each([
    ['a circle centre', (p: PathBuilder) => p.circle(Number.NaN, 0, 1)],
    ['an ellipse radius', (p: PathBuilder) => p.ellipse(0, 0, 1, Number.POSITIVE_INFINITY)],
    ['an arc centre', (p: PathBuilder) => p.arc(0, Number.NaN, 1, 0, 90)],
    ['an arc start angle', (p: PathBuilder) => p.arc(0, 0, 1, Number.POSITIVE_INFINITY, 90)],
    ['an arc sweep', (p: PathBuilder) => p.arc(0, 0, 1, 0, Number.NaN)],
    ['an infinite arc sweep', (p: PathBuilder) => p.arc(0, 0, 1, 0, Number.NEGATIVE_INFINITY)],
  ])('refuses a non-finite number for %s as moveTo does, writing nothing', (_name, draw) => {
    const moveTo = refusal(p => p.moveTo(Number.NaN, 0));
    const shape = refusal(draw);
    expect(shape.error).toBeInstanceOf(InvalidArgumentError);
    expect(moveTo.error).toBeInstanceOf(InvalidArgumentError);
    expect(shape.error).toStrictEqual(expect.objectContaining({ reason: undefined }));
    expect(moveTo.error).toStrictEqual(expect.objectContaining({ reason: undefined }));
    expect(shape.data).toBe('');
  });

  it('writes nothing of a shape whose move is in range when a later point is beyond the largest real', () => {
    // ISO 32000-1:2008, Annex C, Table C.1: the move is at y = 3e38 and the top of the ellipse at 4e38.
    const moveTo = refusal(p => p.moveTo(0, 4e38));
    const shape = refusal(p => p.ellipse(0, 3e38, 1, 1e38));
    expect([shape.error instanceof InvalidArgumentError, moveTo.error instanceof InvalidArgumentError, shape.data]).toStrictEqual([true, true, '']);
  });

  it.each([
    ['circle radius', (r: number) => (p: PathBuilder) => p.circle(0, 0, r)],
    ['ellipse x radius', (r: number) => (p: PathBuilder) => p.ellipse(0, 0, r, 1)],
    ['ellipse y radius', (r: number) => (p: PathBuilder) => p.ellipse(0, 0, 1, r)],
    ['arc radius', (r: number) => (p: PathBuilder) => p.arc(0, 0, r, 0, 90)],
  ])('refuses a negative %s at the written precision and accepts one that rounds to zero', (_name, shape) => {
    const below = refusal(shape(-0.00001));
    const rounded = refusal(shape(-0.000004));
    expect([below.error instanceof ValidationError, below.data, rounded.error]).toStrictEqual([true, '', undefined]);
  });
});
