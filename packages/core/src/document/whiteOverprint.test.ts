import type { ContentBuilder } from './contentBuilder.ts';
import type { PageOptions, PdfDocument } from './pdfDocument.ts';

import { describe, expect, it } from 'vitest';

import { ValidationError } from '../error/validationError.ts';
import { pt } from '../length/length.ts';
import { latin1Text } from '../testing/pdfBuilder.ts';

import { cmyk, gray } from './color.ts';
import { createContentBuilder } from './contentBuilder.ts';
import { createDocument } from './pdfDocument.ts';
import { rect } from './rect.ts';
import { contentHooks } from './testing/contentFixture.ts';
import { pageContent, reload } from './testing/inspectSaved.ts';

const IDENTITY = [1, 0, 0, 1, 0, 0] as const satisfies [number, number, number, number, number, number];
const BOX = rect(pt(0), pt(0), pt(20), pt(20));

const fillBox = (content: ContentBuilder): void => {
  content.path(path => path.rect(0, 0, 20, 20));
  content.fill('nonzero');
};

const whiteBox = (content: ContentBuilder): void => {
  content.fillColor(cmyk(0, 0, 0, 0));
  fillBox(content);
};

const overprintPage = (document: PdfDocument, group?: PageOptions['group']): ((draw: (content: ContentBuilder) => void) => void) => {
  const page = document.addPage(group === undefined ? { mediaBox: BOX } : { mediaBox: BOX, group });
  return draw => {
    page.draw(content => {
      content.graphicsState({ overprintFill: true, overprintMode: 1 });
      draw(content);
    });
  };
};

const overprintBox = (content: ContentBuilder): void => {
  content.graphicsState({ overprintFill: true, overprintStroke: true, overprintMode: 1 });
  content.path(path => path.rect(0, 0, 20, 20));
};

describe('white overprint guard', () => {
  it('rejects direct zero DeviceCMYK fill under OPM 1 unless acknowledged', () => {
    const { content } = createContentBuilder(5, contentHooks());
    content.fillColor(cmyk(0, 0, 0, 0));
    content.graphicsState({ overprintFill: true, overprintMode: 1 });
    expect(() => {
      content.fill('nonzero');
    }).toThrow(expect.objectContaining({ constructor: ValidationError, reason: 'invisible-overprint' }));
    expect(() => {
      content.fill('nonzero', { acknowledgeInvisibleOverprint: true });
    }).not.toThrow();
  });

  // ISO 32000-1:2008, 8.6.7: under OPM 1 a DeviceCMYK component of 0 leaves the plate below unchanged, so only a colour with every component 0 paints nothing.
  it.each([
    { color: 'cyan only', c: 0.5, m: 0, y: 0, k: 0 },
    { color: 'magenta only', c: 0, m: 0.5, y: 0, k: 0 },
    { color: 'yellow only', c: 0, m: 0, y: 0.5, k: 0 },
    { color: 'black only', c: 0, m: 0, y: 0, k: 0.5 },
  ])('accepts a fill under OPM 1 with $color ink', ({ c, m, y, k }) => {
    const { content } = createContentBuilder(5, contentHooks());
    content.fillColor(cmyk(c, m, y, k));
    content.graphicsState({ overprintFill: true, overprintMode: 1 });
    expect(() => {
      content.fill('nonzero');
    }).not.toThrow();
  });

  // The operand written decides, so a tint that rounds to 0 at the fraction digits is white, and one that rounds to the last digit is ink.
  it.each([
    { fractionDigits: 5, tint: 0.000004, operand: '0', white: true },
    { fractionDigits: 5, tint: 0.000006, operand: '0.00001', white: false },
    { fractionDigits: 1, tint: 0.04, operand: '0', white: true },
    { fractionDigits: 1, tint: 0.06, operand: '0.1', white: false },
  ])('judges a tint of $tint written with $fractionDigits fraction digits as $operand', ({ fractionDigits, tint, operand, white }) => {
    const { content, finish } = createContentBuilder(fractionDigits, contentHooks());
    content.fillColor(cmyk(0, 0, 0, tint));
    content.graphicsState({ overprintFill: true, overprintMode: 1 });
    let refused = false;
    try {
      content.fill('nonzero');
    } catch (error: unknown) {
      refused = error instanceof ValidationError && error.reason === 'invisible-overprint';
    }
    expect([refused, latin1Text(finish().data)]).toStrictEqual([white, `0 0 0 ${operand} k\n/GS1 gs\n${white ? '' : 'f\n'}`]);
  });

  it('checks the painting operation flag and restores state across q/Q', () => {
    const { content } = createContentBuilder(5, contentHooks());
    content.strokeColor(cmyk(0, 0, 0, 0));
    content.graphicsState({ overprintFill: true, overprintMode: 1 });
    expect(() => {
      content.stroke();
    }).not.toThrow();
    content.save();
    content.graphicsState({ overprintStroke: true });
    expect(() => {
      content.stroke();
    }).toThrow(ValidationError);
    content.restore();
    expect(() => {
      content.stroke();
    }).not.toThrow();
  });

  it('allows OPM 0, nonzero colour, and non-CMYK colours', () => {
    const { content } = createContentBuilder(5, contentHooks());
    content.fillColor(cmyk(0, 0, 0, 0));
    content.graphicsState({ overprintFill: true, overprintMode: 0 });
    expect(() => {
      content.fill('nonzero');
    }).not.toThrow();
    content.graphicsState({ overprintMode: 1 });
    content.fillColor(cmyk(0, 0, 0, 0.01));
    expect(() => {
      content.fill('nonzero');
    }).not.toThrow();
    content.fillColor(gray(1));
    expect(() => {
      content.fill('nonzero');
    }).not.toThrow();
  });

  it('allows zero DeviceCMYK in an RGB page group', () => {
    const { content } = createContentBuilder(5, contentHooks({ blendingSpace: 'DeviceRGB' }));
    content.fillColor(cmyk(0, 0, 0, 0));
    content.graphicsState({ overprintFill: true, overprintMode: 1 });
    expect(() => {
      content.fill('nonzero');
    }).not.toThrow();
  });

  it('checks fill and stroke separately for a combined paint', () => {
    const { content } = createContentBuilder(5, contentHooks());
    content.fillColor(cmyk(0, 0, 0, 0));
    content.strokeColor(cmyk(0, 0, 0, 1));
    content.graphicsState({ overprintFill: true, overprintMode: 1 });
    expect(() => {
      content.fillAndStroke('evenodd');
    }).toThrow(ValidationError);
    content.graphicsState({ overprintFill: false, overprintStroke: true });
    expect(() => {
      content.fillAndStroke('evenodd');
    }).not.toThrow();
  });

  // ISO 32000-1:2008, 8.9.6.2: a stencil marks the page "with the current colour", so a white stencil under OPM 1 prints on no plate, as a white fill does.
  it('lets a stencil image acknowledge white overprint for that paint only', () => {
    const document = createDocument();
    const stencil = document.image({ width: 1, height: 1, colorSpace: 'ImageMask', bitsPerComponent: 1, samples: Uint8Array.of(0x80) });
    overprintPage(document)(content => {
      content.fillColor(cmyk(0, 0, 0, 0));
      expect(() => {
        content.image(stencil, [20, 0, 0, 20, 0, 0]);
      }).toThrow(expect.objectContaining({ constructor: ValidationError, reason: 'invisible-overprint' }));
      content.image(stencil, [20, 0, 0, 20, 0, 0], { acknowledgeInvisibleOverprint: true });
      expect(() => {
        content.image(stencil, [20, 0, 0, 20, 0, 0]);
      }).toThrow(expect.objectContaining({ constructor: ValidationError, reason: 'invisible-overprint' }));
      expect(() => {
        content.image(stencil, [20, 0, 0, 20, 0, 0], {});
      }).toThrow(expect.objectContaining({ constructor: ValidationError, reason: 'invisible-overprint' }));
      expect(() => {
        content.image(stencil, [20, 0, 0, 20, 0, 0], { acknowledgeInvisibleOverprint: false });
      }).toThrow(expect.objectContaining({ constructor: ValidationError, reason: 'invisible-overprint' }));
    });
    // A rejected paint writes nothing, so the stream holds only the acknowledged one.
    expect(pageContent(reload(document.save()), 0)).toBe('q\n/GS1 gs\n0 0 0 0 k\nq\n20 0 0 20 0 0 cm\n/Im1 Do\nQ\nQ\n');
  });

  it('still refuses a white fill after an acknowledged stencil', () => {
    const document = createDocument();
    const stencil = document.image({ width: 1, height: 1, colorSpace: 'ImageMask', bitsPerComponent: 1, samples: Uint8Array.of(0x80) });
    overprintPage(document)(content => {
      content.fillColor(cmyk(0, 0, 0, 0));
      content.image(stencil, [20, 0, 0, 20, 0, 0], { acknowledgeInvisibleOverprint: true });
      expect(() => {
        fillBox(content);
      }).toThrow(expect.objectContaining({ constructor: ValidationError, reason: 'invisible-overprint' }));
      content.clip('nonzero');
    });
  });

  it('leaves no requirement from an acknowledged stencil inside a group', () => {
    const document = createDocument();
    const stencil = document.image({ width: 1, height: 1, colorSpace: 'ImageMask', bitsPerComponent: 1, samples: Uint8Array.of(0x80) });
    const acknowledged = document.group({ bbox: BOX }, content => {
      content.fillColor(cmyk(0, 0, 0, 0));
      content.image(stencil, [20, 0, 0, 20, 0, 0], { acknowledgeInvisibleOverprint: true });
    });
    const unacknowledged = document.group({ bbox: BOX }, content => {
      content.fillColor(cmyk(0, 0, 0, 0));
      content.image(stencil, [20, 0, 0, 20, 0, 0]);
    });
    overprintPage(document)(content => {
      content.group(acknowledged, IDENTITY);
      expect(() => {
        content.group(unacknowledged, IDENTITY);
      }).toThrow(expect.objectContaining({ constructor: ValidationError, reason: 'invisible-overprint' }));
    });
  });
});

describe('white overprint through groups', () => {
  it('treats each overprint key a group leaves unset as inherited, even after an unrelated ExtGState', () => {
    const document = createDocument();
    const alphaOnly = document.group({ bbox: BOX }, content => {
      content.graphicsState({ fillAlpha: 0.3 });
      whiteBox(content);
    });
    const fillFlagOnly = document.group({ bbox: BOX }, content => {
      content.graphicsState({ overprintFill: true });
      whiteBox(content);
    });
    const modeZero = document.group({ bbox: BOX }, content => {
      content.graphicsState({ overprintMode: 0 });
      whiteBox(content);
    });
    const page = document.addPage({ mediaBox: BOX });
    page.draw(content => {
      content.graphicsState({ overprintMode: 1 });
      content.group(alphaOnly, IDENTITY);
      expect(() => {
        content.group(fillFlagOnly, IDENTITY);
      }).toThrow(ValidationError);
      content.graphicsState({ overprintFill: true });
      expect(() => {
        content.group(alphaOnly, IDENTITY);
      }).toThrow(ValidationError);
      content.group(modeZero, IDENTITY);
    });
  });

  it('evaluates a group paint that sets no colour against the colour current at placement', () => {
    const document = createDocument();
    const inheritsColour = document.group({ bbox: BOX }, fillBox);
    overprintPage(document)(content => {
      content.fillColor(cmyk(0, 0, 0, 1));
      content.group(inheritsColour, IDENTITY);
      content.fillColor(cmyk(0, 0, 0, 0));
      expect(() => {
        content.group(inheritsColour, IDENTITY);
      }).toThrow(ValidationError);
      content.group(inheritsColour, IDENTITY, { acknowledgeInvisibleOverprint: true });
    });
  });

  // The inherited fill colour alone would make a white fill invisible, but the refused stroke leaves neither paint in the group.
  it('keeps no requirement of the fill when the stroke of the same fillAndStroke is refused', () => {
    const document = createDocument();
    const refused = document.group({ bbox: BOX, isolated: true, colorSpace: 'DeviceCMYK' }, content => {
      content.strokeColor(cmyk(0, 0, 0, 0));
      overprintBox(content);
      expect(() => {
        content.fillAndStroke('nonzero');
      }).toThrow(expect.objectContaining({ constructor: ValidationError, reason: 'invisible-overprint' }));
      content.clip('nonzero');
    });
    const painted = document.group({ bbox: BOX, isolated: true, colorSpace: 'DeviceCMYK' }, content => {
      content.strokeColor(cmyk(0, 0, 0, 1));
      overprintBox(content);
      content.fillAndStroke('nonzero');
    });
    document.addPage({ mediaBox: BOX }).draw(content => {
      content.fillColor(cmyk(0, 0, 0, 0));
      content.group(refused, IDENTITY);
      expect(() => {
        content.group(painted, IDENTITY);
      }).toThrow(expect.objectContaining({ constructor: ValidationError, reason: 'invisible-overprint' }));
    });
    expect(pageContent(reload(document.save()), 0)).toBe('q\n0 0 0 0 k\nq\n1 0 0 1 0 0 cm\n/Fm1 Do\nQ\nQ\n');
  });

  it('passes a nested group requirement to the group that places it', () => {
    const document = createDocument();
    const inner = document.group({ bbox: BOX }, whiteBox);
    const outer = document.group({ bbox: BOX }, content => {
      content.group(inner, IDENTITY);
    });
    const shielded = document.group({ bbox: BOX }, content => {
      content.graphicsState({ overprintFill: false });
      content.group(inner, IDENTITY);
    });
    overprintPage(document)(content => {
      expect(() => {
        content.group(outer, IDENTITY);
      }).toThrow(ValidationError);
      content.group(shielded, IDENTITY);
    });
  });

  it('resolves the blending colour space through non-isolated groups to the page group', () => {
    const document = createDocument();
    const explicit = (content: ContentBuilder): void => {
      content.graphicsState({ overprintFill: true, overprintMode: 1 });
      whiteBox(content);
    };
    const nonIsolated = document.group({ bbox: BOX }, explicit);
    const isolatedRgb = document.group({ bbox: BOX, isolated: true, colorSpace: 'DeviceRGB' }, explicit);
    const isolatedCmyk = document.group({ bbox: BOX, isolated: true, colorSpace: 'DeviceCMYK' }, whiteBox);
    expect(() => document.group({ bbox: BOX, isolated: true, colorSpace: 'DeviceCMYK' }, explicit)).toThrow(ValidationError);
    overprintPage(document, { colorSpace: 'DeviceRGB' })(content => {
      content.group(nonIsolated, IDENTITY);
      content.group(isolatedRgb, IDENTITY);
      expect(() => {
        content.group(isolatedCmyk, IDENTITY);
      }).toThrow(ValidationError);
    });
    for (const group of [undefined, { colorSpace: 'DeviceCMYK' } as const]) {
      overprintPage(
        document,
        group,
      )(content => {
        content.graphicsState({ overprintFill: false });
        expect(() => {
          content.group(nonIsolated, IDENTITY);
        }).toThrow(ValidationError);
        content.group(isolatedRgb, IDENTITY);
      });
    }
  });
});
