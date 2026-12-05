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
 * - `warnings-truncated`: warnings past the 256 kept were dropped, with their count in the detail; a warning the content interpreter reports (`content-unreadable`, and `font-not-drawn` for a font it could not read) is kept in place of a renderer warning, so the renderer's warnings are the ones dropped while any is kept.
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

// A kept warning, its key, and whether it reports what the content interpreter found, which a renderer warning never displaces.
interface Kept {
  readonly key: string;
  readonly warning: RenderWarning;
  forwarded: boolean;
}

/**
 * The warnings of one page: one per kind and subject (a font's key, an image's reference, the stream that holds an object with no identity of its own, a colour warning's detail), the first kept, each subject and detail cut to its first 256 code points, so that subjects alike in those are one subject.
 * It keeps at most 256 warnings and their keys, and past that counts every warning whose key is not a kept one, repeats included, so its memory does not grow with the warnings a page produces; it is dropped when the call returns.
 * A forwarded warning, one the content interpreter found, is kept within the 256 in place of the renderer's warning added last when the store is full, which is then counted as dropped, so that renderer warnings never crowd out what the interpreter reports; it is dropped only when all 256 kept warnings are forwarded ones.
 */
export class RenderWarnings {
  private readonly kept: Array<Kept> = [];
  private readonly keys = new Map<string, Kept>();
  private dropped = 0;

  /** Adds a warning the renderer found. */
  add(kind: RenderWarningKind, subject: string, detail: string, reason?: string): void {
    this.keep(kind, subject, detail, reason, false);
  }

  /** Adds a warning the content interpreter found; one whose key is already kept from the renderer marks that warning forwarded, as if it had been added so. */
  addForwarded(kind: RenderWarningKind, subject: string, detail: string, reason?: string): void {
    this.keep(kind, subject, detail, reason, true);
  }

  private keep(kind: RenderWarningKind, subject: string, detail: string, reason: string | undefined, forwarded: boolean): void {
    const key = `${kind}\u0000${cut(subject)}`;
    const found = this.keys.get(key);
    if (found !== undefined) {
      found.forwarded ||= forwarded;
      return;
    }
    if (this.kept.length === MAX_RENDER_WARNINGS) {
      this.dropped++;
      const displaced = forwarded ? this.kept.findLastIndex(entry => !entry.forwarded) : -1;
      if (displaced < 0) {
        return;
      }
      const [removed] = this.kept.splice(displaced, 1);
      if (removed !== undefined) {
        this.keys.delete(removed.key);
      }
    }
    const kept = cut(detail);
    const entry: Kept = { key, warning: reason === undefined ? { kind, detail: kept } : { kind, detail: kept, reason }, forwarded };
    this.keys.set(key, entry);
    this.kept.push(entry);
  }

  /** The kept warnings in the order they were first added, then a `warnings-truncated` warning when any were dropped. */
  list(): ReadonlyArray<RenderWarning> {
    const kept = this.kept.map(({ warning }) => warning);
    return this.dropped === 0
      ? kept
      : [
          ...kept,
          { kind: 'warnings-truncated', detail: `${String(this.dropped)} further warnings were not kept past the first ${String(MAX_RENDER_WARNINGS)}` },
        ];
  }
}
