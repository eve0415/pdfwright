import type { DrawGlyph } from '../../content/shownGlyphs.ts';
import type { DocumentInternals } from '../../document/documentInternals.ts';
import type { HeldCount } from '../../error/heldCount.ts';
import type { FontProvider } from '../../font/glyph/fontProvider.ts';
import type { GlyphPath } from '../../font/glyph/glyphPath.ts';
import type { Matrix } from '../../number/matrix.ts';
import type { DevicePath, PathSegment, PathSubpath, Point } from '../path.ts';
import type { WarnRender } from '../renderWarnings.ts';
import type { CoverageMode } from '../scan.ts';

import { FontOutlineReader, MAX_KEPT_FONTS } from '../../font/glyph/fontOutlineReader.ts';
import { DEFAULT_FONT_PROGRAM_BYTES } from '../../font/glyph/fontPrograms.ts';
import { DEFAULT_GLYPH_OUTLINE_CACHE_BYTES } from '../../font/glyph/glyphOutlineCache.ts';
import { CLOSE, CUBIC, LINE, MOVE, QUADRATIC } from '../../font/glyph/glyphPath.ts';
import { inkReach } from '../../font/inkReach.ts';
import { coverageModeOf } from '../coverageMode.ts';
import { DEFAULT_KEPT_STATE_SCALE_BYTES, scaledBound, scaledCount } from '../keptStateScale.ts';
import { mappedPoint } from '../path.ts';
import { chargeModeSteps } from '../renderCharges.ts';
import { cutWarningText, quotedName } from '../renderWarnings.ts';

/** What a glyph is drawn as: its outline in glyph space, a thousand units to the text space unit, with the coverage mode its winding allows, `glyph`, the glyph's index in its font's program, under which and the font's instance key the outline cache keeps it, and `program`, the key of the program its font's outlines are read from as the glyph is looked up (FontOutlines `programKey`), so that an outline read again from the same program gives the same keys and one read from a program an edit put in place does not, though a path the outline cache still held from before that edit comes under the new program's key; or a box in glyph space, as left, bottom, right and top. */
export type GlyphShape =
  | {
      readonly kind: 'outline';
      readonly path: GlyphPath;
      readonly mode: CoverageMode;
      readonly glyph: number;
      readonly program: string | Uint8Array | undefined;
    }
  | { readonly kind: 'box'; readonly box: readonly [number, number, number, number] };

/** A glyph path's subpaths mapped by `matrix`, each closed, quadratic curves raised to the cubics that trace them: control points p0 + 2/3 (q − p0) and p2 + 2/3 (q − p2). */
export const glyphSubpaths = (path: GlyphPath, [a, b, c, d, e, f]: Matrix): ReadonlyArray<PathSubpath> => {
  const subpaths: Array<PathSubpath> = [];
  const { verbs, points } = path;
  const verbLen = verbs.length;
  let start: Point | undefined;
  let segments: Array<PathSegment> = [];
  let at = 0;
  let penX = 0;
  let penY = 0;
  for (let i = 0; i < verbLen; i++) {
    const verb = verbs[i];
    if (verb === MOVE) {
      const x = points[at] ?? 0;
      const y = points[at + 1] ?? 0;
      at += 2;
      penX = x;
      penY = y;
      start = { x: a * x + c * y + e, y: b * x + d * y + f };
      segments = [];
    } else if (verb === LINE) {
      const x = points[at] ?? 0;
      const y = points[at + 1] ?? 0;
      at += 2;
      penX = x;
      penY = y;
      segments.push({ kind: 'line', end: { x: a * x + c * y + e, y: b * x + d * y + f } });
    } else if (verb === QUADRATIC) {
      const qx = points[at] ?? 0;
      const qy = points[at + 1] ?? 0;
      const x = points[at + 2] ?? 0;
      const y = points[at + 3] ?? 0;
      at += 4;
      const c1x = penX + ((qx - penX) * 2) / 3;
      const c1y = penY + ((qy - penY) * 2) / 3;
      const c2x = x + ((qx - x) * 2) / 3;
      const c2y = y + ((qy - y) * 2) / 3;
      segments.push({
        kind: 'cubic',
        first: { x: a * c1x + c * c1y + e, y: b * c1x + d * c1y + f },
        second: { x: a * c2x + c * c2y + e, y: b * c2x + d * c2y + f },
        end: { x: a * x + c * y + e, y: b * x + d * y + f },
      });
      penX = x;
      penY = y;
    } else if (verb === CUBIC) {
      const x1 = points[at] ?? 0;
      const y1 = points[at + 1] ?? 0;
      const x2 = points[at + 2] ?? 0;
      const y2 = points[at + 3] ?? 0;
      const x = points[at + 4] ?? 0;
      const y = points[at + 5] ?? 0;
      at += 6;
      segments.push({
        kind: 'cubic',
        first: { x: a * x1 + c * y1 + e, y: b * x1 + d * y1 + f },
        second: { x: a * x2 + c * y2 + e, y: b * x2 + d * y2 + f },
        end: { x: a * x + c * y + e, y: b * x + d * y + f },
      });
      penX = x;
      penY = y;
    } else if (verb === CLOSE && start !== undefined) {
      subpaths.push({ start, segments, closed: true });
      start = undefined;
    }
  }
  return subpaths;
};

/** The device path of a glyph shape under `matrix`, which maps glyph space to device space; nonzero, as glyph outlines are filled (ISO 32000-1:2008, 9.2.3). */
export const shapePath = (shape: GlyphShape, matrix: Matrix): DevicePath => {
  if (shape.kind === 'outline') {
    return { subpaths: glyphSubpaths(shape.path, matrix), fillRule: 'nonzero' };
  }
  const [left, bottom, right, top] = shape.box;
  const corner = (x: number, y: number): PathSegment => ({ kind: 'line', end: mappedPoint(matrix, x, y) });
  return {
    subpaths: [{ start: mappedPoint(matrix, left, bottom), segments: [corner(right, bottom), corner(right, top), corner(left, top)], closed: true }],
    fillRule: 'nonzero',
  };
};

/**
 * What renderPage draws each glyph of one call as: the outline a FontOutlineReader reads for it, which holds the call's font entries, font programs and outline cache, asks fontProvider and bounds them as FontOutlineReader says, with the coverage mode the outline's winding allows, or a grey box with a warning, as `shape` says.
 * The outline cache's 4 MiB and the 1,024 font entries kept are scaled by renderPage's `keptStateScaleBytes` (`scaledBound`, the count kept at least 1).
 */
export class TextDrawer {
  private readonly outlines: FontOutlineReader;
  private readonly warn: WarnRender;
  // The coverage mode of each outline read, held only as long as the outline itself.
  private readonly modes = new WeakMap<GlyphPath, CoverageMode>();

  constructor(
    document: DocumentInternals,
    provider: FontProvider | undefined,
    warn: WarnRender,
    maxProgramBytes: number = DEFAULT_FONT_PROGRAM_BYTES,
    keptStateScaleBytes: number = DEFAULT_KEPT_STATE_SCALE_BYTES,
    held?: { readonly outlines: HeldCount; readonly programs: HeldCount },
  ) {
    this.warn = warn;
    this.outlines = new FontOutlineReader(
      document,
      provider,
      maxProgramBytes,
      scaledBound(DEFAULT_GLYPH_OUTLINE_CACHE_BYTES, keptStateScaleBytes),
      scaledCount(MAX_KEPT_FONTS, keptStateScaleBytes),
      held,
    );
  }

  /** Gives back what the outline cache and the program store took through `held`, when the call ends. */
  releaseHeld(): void {
    this.outlines.releaseHeld();
  }

  /** Drops what was read under an earlier object revision; called before the fonts of each glyph paint or text clip are looked up. */
  refresh(): void {
    this.outlines.refresh();
  }

  /** The keys of the fonts whose entries are kept (`instanceKey`), least recently used first: at most 1,024 at the default keptStateScaleBytes. Read by tests alone. */
  get keptFonts(): ReadonlyArray<string> {
    return this.outlines.keptFonts;
  }

  /** The bytes of the programs fontProvider gave that its kept answers hold: those of the programs drawn from, and none of a program not used. Read by tests alone. */
  get providedBytes(): number {
    return this.outlines.providedBytes;
  }

  /** The bytes the kept font programs count for. Read by tests alone. */
  get programBytes(): number {
    return this.outlines.programBytes;
  }

  // The box of a glyph spans the heights its ink reaches in most typefaces where its text tells them, within the font's extent, and that extent elsewhere, so that it hides as little as it can of what lies below the text; white space has no ink, and its box is empty.
  private box({ font, glyph }: DrawGlyph, width: number | undefined): GlyphShape {
    const { descent, ascent } = font.verticalExtent;
    const { encodingText = '' } = glyph;
    if (encodingText !== '' && encodingText.trim() === '') {
      return { kind: 'box', box: [0, 0, 0, 0] };
    }
    const reach = inkReach(encodingText, font.capHeight);
    const bottom = reach?.descends === false ? Math.max(descent, 0) : descent;
    const top = reach === undefined ? ascent : Math.min(ascent, reach.height * 1000);
    return { kind: 'box', box: bottom < top ? [0, bottom, width ?? 500, top] : [0, descent, width ?? 500, ascent] };
  }

  /**
   * What a glyph is drawn as: its outline from the font's program or the provider's, else a box `pdfWidth` wide (500 when the font gives no width) over the heights `box` gives it, with one `font-not-drawn` warning per font naming its BaseFont and reason, or what its program counts when the program is not kept, whose `reason` is that of the error that made the program or the glyph one that cannot be drawn, when that error carries one (GlyphOutlineResult `errorReason`).
   * A glyph whose outline passes a glyph-outline limit is drawn as a box with a `paint-not-drawn` warning naming the limit, whose subject is the font key and the glyph's index in the program, so that every code selecting that glyph shares the warning; fontOutlines does not read it again while its program, with the refusal, stays kept.
   */
  shape(glyph: DrawGlyph): GlyphShape {
    const { font } = glyph;
    const entry = this.outlines.entry(font);
    const result = entry.outlines.outline(glyph.glyph);
    if (result.kind === 'refused') {
      const { error } = result;
      // The key is cut as a kept subject is before the subject is built, which the page's warnings cut to the same text as with the whole key, so that a glyph refused again, which is not charged, copies at most that much of a long key.
      this.warn(
        'paint-not-drawn',
        `glyph:${cutWarningText(font.key)}#${String(result.glyph)}`,
        `glyph ${String(result.glyph)} is drawn as a box: ${error.message}`,
        error.reason,
      );
      return this.box(glyph, result.pdfWidth);
    }
    if (result.kind === 'outline') {
      let mode = this.modes.get(result.path);
      if (mode === undefined) {
        // The winding condition survives every affine map, so it is decided once in glyph space.
        mode = coverageModeOf(glyphSubpaths(result.path, [1, 0, 0, 1, 0, 0]), chargeModeSteps);
        this.modes.set(result.path, mode);
      }
      return { kind: 'outline', path: result.path, mode, glyph: result.glyph, program: entry.outlines.programKey() };
    }
    if (result.kind === 'cannot-draw' || result.kind === 'not-kept') {
      const name = font.baseFont === undefined ? font.key : quotedName(font.baseFont);
      const why = result.kind === 'cannot-draw' ? `${result.reason}: ${result.detail}` : result.detail;
      this.warn('font-not-drawn', font.key, `${name}: ${why}${entry.note}`, result.kind === 'cannot-draw' ? result.errorReason : undefined);
      return this.box(glyph, result.pdfWidth);
    }
    return this.box(glyph, glyph.glyph.width === undefined ? undefined : glyph.glyph.width * 1000);
  }
}
