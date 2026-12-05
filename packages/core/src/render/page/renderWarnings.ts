/**
 * What a render warning reports:
 * - `icc-profile-unusable`, `calibrated-space-unusable`, `default-space-unusable`, `output-intent-unusable`, `indexed-lookup-short`, `tint-transform-failed`, `colour-space-unreadable`: a colour space or profile that could not be used as written, and what was drawn instead;
 * - `font-not-drawn`: a font whose glyphs, or some of them, are drawn as grey boxes, since neither its program nor one from `fontProvider` gives their outlines, or a font, or a part of one, that could not be read, or whose predefined Encoding CMap is not available, so that its text is drawn from what could be read or not drawn, its subject being the font's key whichever of the renderer and the content interpreter found it;
 * - `image-not-drawn`: an image drawn as a grey placeholder, since images are not decoded;
 * - `transparency-approximated`: a transparency group drawn directly at its folded alpha, a paint under a soft mask drawn unmasked, or a blend mode drawn as Normal;
 * - `shading-approximated`: a shading or shading pattern drawn in one flat colour;
 * - `pattern-approximated`: a tiling pattern drawn in one flat colour;
 * - `paint-not-drawn`: one object skipped, or glyphs of a text paint skipped alone, one warning for each reason (subject the paint's sequence and the position of the first glyph skipped for that reason, the count of them in the detail), or one glyph drawn as a box past a glyph outline limit (subject the font's key and the glyph's index in its program), with `reason` naming the limit or error that skipped it;
 * - `content-unreadable`: content the interpreter could not read and did not draw: a content stream that cannot be decoded, an object or nested stream that cannot be read, which alone is skipped, or content it cannot parse, which ends the content being read: the rest of the page's content streams, which are read as one (ISO 32000-1:2008, 7.8.2), or the rest of the form, pattern cell, glyph procedure or appearance it is in; a resource the content names that its resource dictionary does not define, or defines as something other than the object the operator needs, whose operator then draws or sets nothing; a text-showing operator with no font set; an operator whose operands are wrong, which is skipped whole and leaves what it would draw out; and a form or pattern that is already being drawn, which is not drawn again; a missing resource is reported once for each category and name, text with no font set once, and a skipped operator once for each operator;
 * - `warnings-truncated`: the warnings past the first 256 were dropped, with their count in the detail.
 */
export type RenderWarningKind =
  | 'icc-profile-unusable'
  | 'calibrated-space-unusable'
  | 'default-space-unusable'
  | 'output-intent-unusable'
  | 'indexed-lookup-short'
  | 'tint-transform-failed'
  | 'colour-space-unreadable'
  | 'font-not-drawn'
  | 'image-not-drawn'
  | 'transparency-approximated'
  | 'shading-approximated'
  | 'pattern-approximated'
  | 'paint-not-drawn'
  | 'content-unreadable'
  | 'warnings-truncated';

/** Something renderPage drew otherwise than the page describes, or did not draw: its kind, a detail for a person, and for a colour warning the reason of the error behind it, or for `paint-not-drawn` the limit or error reason that skipped the object. */
export interface RenderWarning {
  readonly kind: RenderWarningKind;
  readonly detail: string;
  readonly reason?: string;
}

/** The most warnings a page keeps before the rest are counted in one `warnings-truncated` warning. */
export const MAX_RENDER_WARNINGS = 256;

// The most code points a kept warning's subject and detail hold.
const MAX_WARNING_CHARACTERS = 256;

// The first MAX_WARNING_CHARACTERS code points of `text`, rebuilt from them, since a slice of a string can keep the whole string alive.
const cut = (text: string): string =>
  text.length <= MAX_WARNING_CHARACTERS
    ? text
    : Array.from(text.slice(0, 2 * MAX_WARNING_CHARACTERS))
        .slice(0, MAX_WARNING_CHARACTERS)
        .join('');

/**
 * The warnings of one page: one per kind and subject (a font's key, an image's reference, a paint's sequence, a colour warning's detail), the first kept, each subject and detail cut to its first 256 code points, so that subjects alike in those are one subject.
 * It keeps at most 256 warnings and their keys, and past that counts every warning whose key is not a kept one, repeats included, so its memory does not grow with the warnings a page produces; it is dropped when the call returns.
 */
export class RenderWarnings {
  private readonly kept: Array<RenderWarning> = [];
  private readonly keys = new Set<string>();
  private dropped = 0;

  add(kind: RenderWarningKind, subject: string, detail: string, reason?: string): void {
    const key = `${kind}\u0000${cut(subject)}`;
    if (this.keys.has(key)) {
      return;
    }
    if (this.kept.length === MAX_RENDER_WARNINGS) {
      this.dropped++;
      return;
    }
    this.keys.add(key);
    const kept = cut(detail);
    this.kept.push(reason === undefined ? { kind, detail: kept } : { kind, detail: kept, reason });
  }

  /** The kept warnings in the order they were first added, then a `warnings-truncated` warning when any were dropped. */
  list(): ReadonlyArray<RenderWarning> {
    return this.dropped === 0
      ? [...this.kept]
      : [
          ...this.kept,
          { kind: 'warnings-truncated', detail: `${String(this.dropped)} further warnings were not kept past the first ${String(MAX_RENDER_WARNINGS)}` },
        ];
  }
}
