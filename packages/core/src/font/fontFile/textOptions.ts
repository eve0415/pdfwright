import { InvalidArgumentError } from '../../error/invalidArgumentError.ts';

/** Options shared by text drawing, measurement and font selection. */
export interface TextOptions {
  /** Places remaining attached marks over their base with zero advance by default. Use 'leave' to draw them after the base at their nominal advances. Both modes use covered canonical compositions. */
  readonly marks?: 'place' | 'leave';
}

export const shouldPlaceMarks = (marks: unknown): boolean => {
  if (marks === undefined || marks === 'place') {
    return true;
  }
  if (marks === 'leave') {
    return false;
  }
  throw new InvalidArgumentError("marks must be 'place' or 'leave'", 'text-marks');
};

/** Options for `font.textGlyphs`: the mark placement `show` takes, and what it does with a character the font maps to no glyph. */
export interface TextGlyphsOptions extends TextOptions {
  /** As `show`'s option of that name: `throw`, the default, throws MissingGlyphError for a character the font maps to no glyph, and `notdef` gives glyph 0 (.notdef) for it, or no entry for an unmapped character with the Default_Ignorable_Code_Point property. Any other value throws InvalidArgumentError with reason `text-missing-glyph`. */
  readonly missingGlyph?: 'throw' | 'notdef';
}
