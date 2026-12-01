import type { TrueTypeFont } from '../fontFile/parseTrueTypeFont.ts';
import type { TrueTypeInternals } from '../fontFile/trueTypeInternals.ts';

import { isVariationSelector, trueTypeInternalsOf } from '../fontFile/trueTypeInternals.ts';

/** One unit of text: a code point, or a code point and the variation selector after it, with the glyph that shows it, 0 when the font maps nothing to it. */
export interface TextUnit {
  readonly text: string;
  readonly codePoint: number;
  readonly glyph: number;
  /** The UTF-16 offset of the code point in the text. */
  readonly index: number;
}

const isSurrogate = (codePoint: number): boolean => codePoint >= 0xd8_00 && codePoint <= 0xdf_ff;

/** The glyph of a character alone: what the Unicode subtable maps it to, and 0 for an unpaired surrogate, which is never a character. */
export const baseGlyph = (font: TrueTypeFont, codePoint: number): number => (isSurrogate(codePoint) ? 0 : font.glyphId(codePoint));

/**
 * The glyph of a character and the variation selector after it, when the font's format 14 subtable lists the sequence (OpenType 1.9.1, cmap, format 14): the variant of a non-default entry, or the character's own glyph for a default one; undefined when the sequence is not listed or the character is an unpaired surrogate.
 * A variant outside the font is ignored, as `textWidth` ignores it.
 */
export const sequenceGlyph = (font: TrueTypeFont, internals: TrueTypeInternals, codePoint: number, selector: number): number | undefined => {
  if (isSurrogate(codePoint)) {
    return undefined;
  }
  const variant = internals.cmap.variant(codePoint, selector);
  if (variant === undefined) {
    return undefined;
  }
  return typeof variant === 'number' && variant > 0 && variant < font.glyphCount ? variant : font.glyphId(codePoint);
};

/**
 * The units of a string, segmented as `textWidth` measures it: a variation selector joins the code point before it, and its glyph is the variant the font's format 14 subtable maps the sequence to, if any, else the code point's own; a selector with no code point before it, or after another selector, is dropped.
 * An unpaired surrogate is never a character, so its glyph is 0 whatever the font maps.
 */
export const textUnits = (text: string, font: TrueTypeFont): Array<TextUnit> => {
  const internals = trueTypeInternalsOf(font);
  const units: Array<TextUnit> = [];
  // Whether the last unit can still take a selector.
  let open = false;
  let index = 0;
  for (const character of text) {
    const codePoint = character.codePointAt(0) ?? 0;
    const at = index;
    index += character.length;
    if (isVariationSelector(codePoint)) {
      const base = units.at(-1);
      if (open && base !== undefined) {
        const glyph = (internals === undefined ? undefined : sequenceGlyph(font, internals, base.codePoint, codePoint)) ?? base.glyph;
        units[units.length - 1] = { ...base, text: base.text + character, glyph };
      }
      open = false;
      continue;
    }
    units.push({ text: character, codePoint, glyph: baseGlyph(font, codePoint), index: at });
    open = true;
  }
  return units;
};
