import type { TrueTypeFont } from '../fontFile/parseTrueTypeFont.ts';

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

/**
 * The units of a string, segmented as `textWidth` measures it: a variation selector joins the code point before it, and its glyph is the variant the font's format 14 subtable maps the sequence to, if any, else the code point's own; a selector with no code point before it, or after another selector, is dropped.
 * An unpaired surrogate is never a character, so its glyph is 0 whatever the font maps.
 */
export const textUnits = (text: string, font: TrueTypeFont): Array<TextUnit> => {
  const cmap = trueTypeInternalsOf(font)?.cmap;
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
        // OpenType 1.9.1, cmap, format 14: a non-default UVS entry maps the sequence of a base character and this selector to a glyph of its own.
        const variant = cmap?.variant(base.codePoint, codePoint);
        const glyph = typeof variant === 'number' && variant > 0 && variant < font.glyphCount ? variant : base.glyph;
        units[units.length - 1] = { ...base, text: base.text + character, glyph };
      }
      open = false;
      continue;
    }
    units.push({ text: character, codePoint, glyph: isSurrogate(codePoint) ? 0 : font.glyphId(codePoint), index: at });
    open = true;
  }
  return units;
};
