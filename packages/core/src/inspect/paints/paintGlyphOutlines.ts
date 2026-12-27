import type { DrawGlyph } from '../../content/interpreter.ts';
import type { DocumentInternals } from '../../document/documentInternals.ts';
import type { HeldCount } from '../../error/heldCount.ts';
import type { GlyphOutline } from '../../font/fontFile/parseOpenTypeFont.ts';
import type { FontProvider } from '../../font/glyph/fontProvider.ts';
import type { PaintGlyphOutline } from './walkGeometry.ts';

import { FontOutlineReader, MAX_KEPT_FONTS } from '../../font/glyph/fontOutlineReader.ts';
import { chargeOutlinePoints } from '../../font/glyph/fontOutlines.ts';
import { DEFAULT_FONT_PROGRAM_BYTES } from '../../font/glyph/fontPrograms.ts';
import { copyBytes, DEFAULT_GLYPH_OUTLINE_CACHE_BYTES } from '../../font/glyph/glyphOutlineCache.ts';
import { glyphOutlineOf } from '../../font/glyph/glyphPath.ts';

/** The default for the `maxPathPoints` of `walkGeometry` and of a glyph outline reader: 16,777,216 points, 16 times the points one path may hold. */
export const DEFAULT_MAX_PATH_POINTS = 16_777_216;

type Unavailable = Extract<PaintGlyphOutline, { readonly kind: 'unavailable' }>;

// One frozen value for each reason, shared by every glyph given it.
const UNAVAILABLE = {
  'not-embedded': Object.freeze({ kind: 'unavailable', reason: 'not-embedded' }),
  type1: Object.freeze({ kind: 'unavailable', reason: 'type1' }),
  cff2: Object.freeze({ kind: 'unavailable', reason: 'cff2' }),
  'unsupported-program': Object.freeze({ kind: 'unavailable', reason: 'unsupported-program' }),
  damaged: Object.freeze({ kind: 'unavailable', reason: 'damaged' }),
  'cid-unknown': Object.freeze({ kind: 'unavailable', reason: 'cid-unknown' }),
  'not-kept': Object.freeze({ kind: 'unavailable', reason: 'not-kept' }),
  'outline-limit': Object.freeze({ kind: 'unavailable', reason: 'outline-limit' }),
} as const satisfies Record<Unavailable['reason'], Unavailable>;

/**
 * The outlines of the glyphs of one walk, read as renderPage reads them, through a FontOutlineReader with its defaults: the font programs counted at most `maxFontBytes`, an outline cache of 4 MiB that keeps each outline's public copy with it, and the entries of 1,024 fonts, with `fontProvider` asked for a font whose own program cannot be drawn, once per font key and request.
 * With `held`, the outline cache, copies included, takes through `held.outlines` and the program store through `held.programs`.
 */
export class PaintGlyphOutlines {
  readonly reader: FontOutlineReader;
  // The value given for each public copy, made once for each.
  private readonly given = new WeakMap<GlyphOutline, PaintGlyphOutline>();

  constructor(
    document: DocumentInternals,
    provider: FontProvider | undefined,
    maxFontBytes: number = DEFAULT_FONT_PROGRAM_BYTES,
    held?: { readonly outlines: HeldCount; readonly programs: HeldCount },
  ) {
    this.reader = new FontOutlineReader(document, provider, maxFontBytes, DEFAULT_GLYPH_OUTLINE_CACHE_BYTES, MAX_KEPT_FONTS, held, 'keep');
  }

  /** Drops what was read under an earlier object revision; called before the glyphs of each text paint or text clip are read. */
  refresh(): void {
    this.reader.refresh();
  }

  /**
   * The outline of a glyph, read from its font and its glyph alone, or why it has none: for an outline, `count` is given its points, which may throw, before they are charged at OUTLINE_POINT_BYTES each, and then `hold` the bytes its public copy is counted at, which may throw, before any copy is made, with `kept`, the copy the outline cache keeps with it while it does, which every use shares, or undefined when the cache does not keep it and a copy of its own is made for this use.
   * Its value is shared by every glyph given the same copy; a reason's is shared by every glyph given that reason.
   */
  outline(
    { font, glyph }: Pick<DrawGlyph, 'font' | 'glyph'>,
    count: (points: number) => void,
    hold: (kept: GlyphOutline | undefined, bytes: number) => void,
  ): PaintGlyphOutline {
    const entry = this.reader.entry(font);
    const result = entry.outlines.outline(glyph);
    if (result.kind === 'outline') {
      const { path } = result;
      count(path.points.length / 2);
      chargeOutlinePoints(path);
      const kept = this.reader.copy(path);
      hold(kept, copyBytes(path));
      const copy = kept ?? glyphOutlineOf(path);
      let given = this.given.get(copy);
      if (given === undefined) {
        given = Object.freeze({ kind: 'outline', path: copy, glyph: result.glyph, program: entry.program });
        this.given.set(copy, given);
      }
      return given;
    }
    if (result.kind === 'refused') {
      return UNAVAILABLE['outline-limit'];
    }
    if (result.kind === 'not-kept') {
      return UNAVAILABLE['not-kept'];
    }
    // Text in a Type 3 font gives no glyphs to read, so `type3` is not met here.
    return UNAVAILABLE[result.kind === 'cannot-draw' ? result.reason : 'unsupported-program'];
  }
}
