import type { DocumentInternals } from '../../document/documentInternals.ts';
import type { FontProvider } from '../../font/glyph/fontProvider.ts';
import type { TestObject } from '../../testing/pdfBuilder.ts';
import type { GlyphShape } from './drawText.ts';

import { describe, expect, it } from 'vitest';

import { drawFont } from '../../font/drawFont.ts';
import { FontCache } from '../../font/fontCache.ts';
import { fontDocument } from '../../font/testing/fontDocument.ts';
import { pdfReference } from '../../object/pdfObject.ts';
import { inOperation } from '../../testing/inOperation.ts';
import { latin1Bytes, latin1Text, streamBody } from '../../testing/pdfBuilder.ts';
import { syntheticTrueType } from '../../testing/syntheticTrueType.ts';

import { TextDrawer } from './drawText.ts';

// A TrueType program whose glyph for A is a box of 500 by 700 units.
const data = syntheticTrueType({
  name: 'Bound',
  glyphs: [{ advance: 500 }, { advance: 500, box: [0, 0, 500, 700] }],
  characters: [[0x41, 1]],
});

// What the program is counted for when kept, 1,024 bytes and its data, and with its (3, 1) cmap subtable lookups, 72 bytes for each of its 2 segments, which selecting A reads.
const KEPT = 1024 + data.length;
const WITH_LOOKUPS = KEPT + 2 * 72;

// A simple TrueType font, object 10, whose descriptor 11 embeds the program as FontFile2 in object 12, or embeds none; Widths gives A 600, so a box stands apart from the outline's 500.
const fontObjects = (embedded: boolean): ReadonlyArray<TestObject> => [
  { number: 10, body: '<</Type/Font/Subtype/TrueType/BaseFont/Bound/Encoding/WinAnsiEncoding/FirstChar 65/LastChar 65/Widths[600]/FontDescriptor 11 0 R>>' },
  { number: 11, body: `<</Type/FontDescriptor/FontName/Bound/Flags 32/Ascent 800/Descent -200${embedded ? '/FontFile2 12 0 R' : ''}>>` },
  ...(embedded ? [{ number: 12, body: streamBody('', latin1Text(data)) }] : []),
];

// A box as wide as Widths gives A, from the baseline to the height of capitals taken for a font without a CapHeight.
const BOX: GlyphShape = { kind: 'box', box: [0, 0, 600, 650] };

// What drawing A gives, and the warnings it raises.
interface Drawn {
  readonly shape: 'outline' | GlyphShape;
  readonly warnings: ReadonlyArray<readonly [string, string, string, string | undefined]>;
}

const draw = (source: DocumentInternals, maxProgramBytes: number, provider?: FontProvider): Drawn =>
  inOperation(() => {
    const warnings: Array<readonly [string, string, string, string | undefined]> = [];
    const drawer = new TextDrawer(source, provider, (kind, subject, detail, reason) => warnings.push([kind, subject, detail, reason]), maxProgramBytes);
    const font = new FontCache(source, undefined, 'least-recently-used').font(pdfReference(10, 0), '10.0');
    const split = font.glyphs(latin1Bytes('A'), Number.POSITIVE_INFINITY, { checks: 0 });
    const [glyph] = split.kind === 'glyphs' ? split.glyphs : [];
    if (glyph === undefined) {
      throw new Error('A does not split');
    }
    const shape = drawer.shape({ font: drawFont(font), glyph, matrix: [1, 0, 0, 1, 0, 0], positionKnown: true });
    return { shape: shape.kind === 'outline' ? 'outline' : shape, warnings };
  });

const notDrawn = (detail: string): Drawn => ({ shape: BOX, warnings: [['font-not-drawn', '10.0', detail, undefined]] });

const doesNotFit = (what: string, bytes: number, maxBytes: number): string =>
  `${what} counts ${String(bytes)} bytes, which does not fit the ${String(maxBytes)} bytes held for font programs`;

describe('a font program past the bytes held for font programs', () => {
  it('draws an embedded program that fits with its lookups, and draws as boxes with font-not-drawn one that alone counts more than the bound', () => {
    const source = fontDocument(fontObjects(true));
    expect(draw(source, WITH_LOOKUPS)).toStrictEqual({ shape: 'outline', warnings: [] });
    // At KEPT the program fits but its lookups do not; a byte less and the program itself does not.
    expect(draw(source, KEPT)).toStrictEqual(notDrawn(`Bound: ${doesNotFit('the font program with its cmap subtable lookups', WITH_LOOKUPS, KEPT)}`));
    expect(draw(source, KEPT - 1)).toStrictEqual(notDrawn(`Bound: ${doesNotFit('the font program', KEPT, KEPT - 1)}`));
  });

  it('draws as boxes with font-not-drawn an embedded program whose decoded data passes the bound', () => {
    const source = fontDocument(fontObjects(true));
    // At the data's length the decode fits and the count does not; a byte less and the decode itself passes the bound.
    expect(draw(source, data.length)).toStrictEqual(notDrawn(`Bound: ${doesNotFit('the font program', KEPT, data.length)}`));
    expect(draw(source, data.length - 1)).toStrictEqual(
      notDrawn(`Bound: the decoded font program passes the ${String(data.length - 1)} bytes held for font programs`),
    );
  });

  it('does not ask fontProvider for a font whose own program does not fit', () => {
    const asked: Array<string | undefined> = [];
    const drawn = draw(fontDocument(fontObjects(true)), KEPT - 1, font => {
      asked.push(font.name);
      return data;
    });
    expect(drawn).toStrictEqual(notDrawn(`Bound: ${doesNotFit('the font program', KEPT, KEPT - 1)}`));
    expect(asked).toStrictEqual([]);
  });

  it('draws from a fontProvider program that fits with its lookups, and draws as boxes with font-not-drawn one that alone counts more than the bound', () => {
    const source = fontDocument(fontObjects(false));
    expect(draw(source, WITH_LOOKUPS, () => data)).toStrictEqual({ shape: 'outline', warnings: [] });
    expect(draw(source, KEPT - 1, () => data)).toStrictEqual(
      notDrawn(
        `Bound: not-embedded: the font embeds no program; the program fontProvider gave is not kept: ${doesNotFit('the program fontProvider gave', KEPT, KEPT - 1)}`,
      ),
    );
  });
});
