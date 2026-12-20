import type { CannotDrawReason } from './fontOutlines.ts';

/**
 * Why a font's own program cannot be drawn, as `MissingFont.reason` gives it to `fontProvider`:
 * - `not-embedded` — The font descriptor holds no font program, as for the standard 14 fonts.
 * - `type1` — The program is a Type 1 program (FontFile), which is not read.
 * - `cff2` — The program has CFF2 outlines, which are not read.
 * - `unsupported-program` — The program is of another kind, or uses a feature that is not read.
 * - `damaged` — The program, or the object or stream that holds it, cannot be read.
 */
export type MissingFontReason = Exclude<CannotDrawReason, 'cid-unknown'>;

/**
 * A font whose program cannot be drawn, as renderPage asks `fontProvider` for a program to draw it from:
 * - `name`: the font's BaseFont, undefined when absent;
 * - `subtype`: the font dictionary's Subtype, such as `Type1`, `TrueType` or `Type0`;
 * - `reason`: why its own program cannot be drawn: `not-embedded` (no program), `type1` (a Type 1 program, which is not read), `cff2` (CFF2 outlines, which are not read), `unsupported-program` (another kind of program, or a feature of one that is not read), or `damaged` (the program as a whole cannot be read);
 * - `flags`: the font descriptor's Flags (ISO 32000-1:2008, 9.8.2), undefined without a descriptor or Flags entry;
 * - `ordering`: for a Type 0 font, the Ordering of its descendant's CIDSystemInfo (9.7.3), such as `Japan1`.
 */
export interface MissingFont {
  readonly name: string | undefined;
  readonly subtype: string | undefined;
  readonly reason: MissingFontReason;
  readonly flags: number | undefined;
  readonly ordering: string | undefined;
}

/** Called with each font whose program cannot be drawn, once per font key and request in a page or a call, and so again for a font only when an edit made during the call changed what it is asked with, returning a font program to draw it from, or undefined for none. */
export type FontProvider = (font: MissingFont) => Uint8Array | undefined;

/** Carries what a fontProvider threw out of the interpretation, so that no reader on the way treats it as damaged content or a skipped object; renderPage throws the error it carries. */
export class FontProviderError extends Error {
  readonly error: unknown;

  constructor(error: unknown) {
    super('the font provider threw');
    this.name = 'FontProviderError';
    this.error = error;
  }
}
