import type { DrawGlyph } from '../../content/interpreter.ts';
import type { Matrix } from '../../content/matrix.ts';
import type { DocumentInternals } from '../../document/documentInternals.ts';
import type { HeldCount } from '../../error/heldCount.ts';
import type { DrawFont } from '../../font/drawFont.ts';
import type { CannotDrawReason, FontOutlines, KeptProgram } from '../../font/glyph/fontOutlines.ts';
import type { GlyphPath, OutlineWork } from '../../font/glyph/glyphPath.ts';
import type { PdfDirectObject, PdfObject } from '../../object/pdfObject.ts';
import type { DevicePath, PathSegment, PathSubpath, Point } from '../path.ts';
import type { CoverageMode } from '../scan.ts';
import type { RenderWarningKind, RenderWarningReason } from './renderWarnings.ts';

import { isUint8Array } from '../../bytes/isUint8Array.ts';
import { unreadable } from '../../content/unreadable.ts';
import { currentMeter } from '../../document/operation.ts';
import { differencesItems } from '../../font/drawFont.ts';
import { dictionaryOf, latin1, nameOf, numberOf } from '../../font/fontValues.ts';
import { OUTLINE_POINT_BYTES, fontOutlines } from '../../font/glyph/fontOutlines.ts';
import { DEFAULT_FONT_PROGRAM_BYTES, FontPrograms } from '../../font/glyph/fontPrograms.ts';
import { DEFAULT_GLYPH_OUTLINE_CACHE_BYTES, GlyphOutlineCache } from '../../font/glyph/glyphOutlineCache.ts';
import { CLOSE, CUBIC, LINE, MOVE, QUADRATIC } from '../../font/glyph/glyphPath.ts';
import { pdfName } from '../../object/pdfObject.ts';
import { coverageModeOf } from '../coverageMode.ts';
import { DEFAULT_KEPT_STATE_SCALE_BYTES, scaledBound, scaledCount } from '../keptStateScale.ts';

import { chargeModeSteps } from './renderCharges.ts';
import { cutWarningText } from './renderWarnings.ts';

const FLAGS = pdfName('Flags').bytes;
const ORDERING = pdfName('Ordering').bytes;

// The most fonts whose entries a TextDrawer keeps at once, at the default keptStateScaleBytes, which scales it.
const MAX_KEPT_FONTS = 1024;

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

/** Called with each font whose program cannot be drawn, once per font key and request in a page, and so again for a font only when an edit made during the call changed what it is asked with, returning a font program to draw it from, or undefined for none. */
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

// A font's outlines, from its own program or from the one fontProvider gave, and what to add to a font-not-drawn warning's detail.
interface FontEntry {
  readonly outlines: FontOutlines;
  readonly note: string;
}

// The note of a font drawn from the program fontProvider gave.
const PROVIDED_NOTE = '; drawn from the program fontProvider gave';

// The bytes charged for each answer kept for a font key, the first included, beside two bytes for each code unit of its request string, which the answer keeps.
const ANSWER_BYTES = 256;

// The answer to one request: a kept program, the note of a program that could not be used, or nothing.
interface ProvidedAnswer {
  readonly request: string;
  given: Uint8Array | string | undefined;
}

// The first answer is available without reading a request in an unedited call. Additional requests are indexed by their serialized fields.
interface ProvidedFont {
  readonly first: ProvidedAnswer;
  additional: Map<string, ProvidedAnswer> | undefined;
}

// Each field of the request, so that two requests give the same string only when every field is the same: a JSON array, in which an absent field is null and each other one a string.
const requestText = ({ name, subtype, reason, flags, ordering }: MissingFont): string =>
  JSON.stringify([name ?? null, subtype ?? null, reason, flags === undefined ? null : String(flags), ordering ?? null]);

const mapPoint = ([a, b, c, d, e, f]: Matrix, x: number, y: number): Point => ({ x: a * x + c * y + e, y: b * x + d * y + f });

/** A glyph path's subpaths mapped by `matrix`, each closed, quadratic curves raised to the cubics that trace them: control points p0 + 2/3 (q − p0) and p2 + 2/3 (q − p2). */
export const glyphSubpaths = (path: GlyphPath, matrix: Matrix): ReadonlyArray<PathSubpath> => {
  const subpaths: Array<PathSubpath> = [];
  const { verbs, points } = path;
  let start: Point | undefined;
  let segments: Array<PathSegment> = [];
  let at = 0;
  let pen = { x: 0, y: 0 };
  const next = (): readonly [number, number] => {
    const pair = [points[at] ?? 0, points[at + 1] ?? 0] as const;
    at += 2;
    return pair;
  };
  for (const verb of verbs) {
    if (verb === MOVE) {
      const [x, y] = next();
      pen = { x, y };
      start = mapPoint(matrix, x, y);
      segments = [];
    } else if (verb === LINE) {
      const [x, y] = next();
      pen = { x, y };
      segments.push({ kind: 'line', end: mapPoint(matrix, x, y) });
    } else if (verb === QUADRATIC) {
      const [qx, qy] = next();
      const [x, y] = next();
      segments.push({
        kind: 'cubic',
        first: mapPoint(matrix, pen.x + ((qx - pen.x) * 2) / 3, pen.y + ((qy - pen.y) * 2) / 3),
        second: mapPoint(matrix, x + ((qx - x) * 2) / 3, y + ((qy - y) * 2) / 3),
        end: mapPoint(matrix, x, y),
      });
      pen = { x, y };
    } else if (verb === CUBIC) {
      const [x1, y1] = next();
      const [x2, y2] = next();
      const [x, y] = next();
      segments.push({ kind: 'cubic', first: mapPoint(matrix, x1, y1), second: mapPoint(matrix, x2, y2), end: mapPoint(matrix, x, y) });
      pen = { x, y };
    } else if (verb === CLOSE && start !== undefined) {
      subpaths.push({ start, segments, closed: true });
      start = undefined;
    }
  }
  return subpaths;
};

/** Charges the points of a glyph outline at OUTLINE_POINT_BYTES each, before the outline is mapped for one use: a paint draws it, or a text clip measures or scans it, whether the outline was read for the use or taken from the cache. */
export const chargeOutlinePoints = (path: GlyphPath): void => {
  currentMeter().charge((path.points.length / 2) * OUTLINE_POINT_BYTES);
};

/** The device path of a glyph shape under `matrix`, which maps glyph space to device space; nonzero, as glyph outlines are filled (ISO 32000-1:2008, 9.2.3). */
export const shapePath = (shape: GlyphShape, matrix: Matrix): DevicePath => {
  if (shape.kind === 'outline') {
    return { subpaths: glyphSubpaths(shape.path, matrix), fillRule: 'nonzero' };
  }
  const [left, bottom, right, top] = shape.box;
  const corner = (x: number, y: number): PathSegment => ({ kind: 'line', end: mapPoint(matrix, x, y) });
  return {
    subpaths: [{ start: mapPoint(matrix, left, bottom), segments: [corner(right, bottom), corner(right, top), corner(left, top)], closed: true }],
    fillRule: 'nonzero',
  };
};

/**
 * The glyph outlines of one renderPage call: each font's outlines read through fontOutlines, a program from fontProvider for a font whose own program cannot be drawn as a whole, and grey boxes for glyphs neither gives.
 * Font programs: one FontPrograms store holds every decoded program of the call, one per stream however many font dictionaries name it, with what is parsed or kept from each (a CFF charset, cmap subtable lookups, TrueType post names, the glyphs refused for a glyph-outline limit, a TrueType program's component glyphs kept for reuse, at most 3,670,016 bytes a program), counted at most `maxProgramBytes`, DEFAULT_FONT_PROGRAM_BYTES (25,165,824 bytes, 24 MiB) by default, and dropped when the call returns.
 * Past that bound, the program the document embeds that was used least recently is dropped and read again, charged again to the processed-bytes meter as its first read was, when a glyph needs it, so the meter bounds the reads; a program from fontProvider is never dropped, since it cannot be read again without calling the provider again, and is counted once however many fonts it is given for (the same Uint8Array).
 * A program that alone counts more than the bound is not drawn and not held, whether the document embeds it or fontProvider gives it: the glyphs of its font are drawn as boxes with one `font-not-drawn` warning per font whose detail says what the program counts and the bound it passes. An embedded program is decoded under the smaller of the document's `maxDecodedBytes` and the bound, and one whose decoded data passes the bound is not held either, the detail saying so; one passing `maxDecodedBytes` is a decode limit, which ends the page. fontProvider is not asked for a font whose own program does not fit, and a provider's program that does not fit leaves its font drawn as its own program allows. The same holds for a program, or a part parsed from it, that fits alone but not beside the provider's programs already held; a component glyph that does not fit is not kept for reuse, and is read again, charged again, where it is placed again.
 * While a program is decoded and parsed, the programs already held stay until it is counted, unless its stream states its decoded length (Length1 of a FontFile2 stream, else DL), for which room is made first. A stated length is a claim the decode does not check, and a CFF program in FontFile3 rarely states one, so the call holds at most the bound plus one program being read, of at most the smaller of `maxDecodedBytes` and the bound (or the provider's program), with its parse, and as much again while the decode grows and copies its output.
 * Other bounds and lifetimes, each figure at renderPage's default `keptStateScaleBytes`, which scales the outline cache's bytes and the count of fonts (`scaledBound`, the count kept at least 1): the outline cache holds at most its default 4 MiB of outlines; the per-font map holds what each font needs to find its glyphs, but no program or part of one, for at most 1,024 fonts: about 1.1 to 1.6 KiB a font, about 6.5 MiB for 1,024 fonts whose direct Differences arrays name all 256 codes in runs without references, and 16.8 MiB for 1,024 whose arrays write each code after an integer of its own, which the reduced array keeps. An entry keeps only the descriptor entries it reads and, of a direct Encoding dictionary, BaseEncoding and a reduced Differences array (`outlineFont`). The reduced array keeps each reference, one reference object for each object the references name, and one slot per name after a reference until an integer written directly in the array sets the code. A page of 200 fonts with 20,000 names each after an indirect code held 51.1 MiB, compared with 17.0 MiB with the code written directly.
 * Past 1,024 fonts the entry of the font used least recently is dropped, and made again when a glyph of its font is next drawn: its descriptor, Encoding and program location are read again from the document, except a program location after an edit for a selection drawn from the program fontProvider gave, its program is taken from the store, or read again, charged again, when the store has dropped it, a program that could not be drawn or kept included; its outlines are taken from the outline cache, and what fontProvider gave from what is kept for the call for the font's key and request, so the provider is not asked again and its program is not charged again unless an edit made during the call changed the request. An entry made while 1,024 are kept is charged 1 for each entry of the font's Differences array, which finding its glyphs walks again. A `font-not-drawn` warning is raised for each glyph drawn as a box and kept once per font key by the page's warnings, so an entry made again adds none.
 * Each font entry and its outlines are keyed by the font's identity serial. When the document's object revision changes, the entries, outlines and unpinned programs are dropped.
 * A font identity with a provider answer keeps its request and answer across those refreshes, and one whose answer is a program keeps drawing from it without reading the program its descriptor names after the edit, so that an edit giving the font a program of its own reaches it at its next selection. New identities reuse answers by font key and serialized request, and a call with no edits can take the key's first answer without reading the request again.
 * Each distinct request of a key, the first included, charges 256 bytes plus two bytes per code unit of its serialized request before the provider is asked, so that the request strings kept, one for each answer, are bounded by the processed-bytes meter. Programs are counted separately by the program store. The answers last for the call, while the association with a font identity lasts only as long as that identity is held.
 * With `held`, the outline cache takes what it counts through `held.outlines` and the program store through `held.programs`, as each grows and drops, and `releaseHeld` gives back both.
 */
export class TextDrawer {
  private readonly document: DocumentInternals;
  private readonly provider: FontProvider | undefined;
  private readonly warn: (kind: RenderWarningKind, subject: string, detail: string, reason?: RenderWarningReason) => void;
  // What fontProvider gave, for each font key, with the request it was asked with.
  private readonly provided = new Map<string, ProvidedFont>();
  // A selection keeps its answer as long as its font identity can still be drawn.
  private readonly selected = new WeakMap<object, ProvidedAnswer>();
  private readonly programs: FontPrograms<KeptProgram>;
  // The coverage mode of each outline read, held only as long as the outline itself.
  private readonly modes = new WeakMap<GlyphPath, CoverageMode>();
  private readonly work: OutlineWork = { points: 0, components: 0 };
  // DEFAULT_GLYPH_OUTLINE_CACHE_BYTES and MAX_KEPT_FONTS scaled by `keptStateScaleBytes`.
  private readonly outlineBytes: number;
  private readonly maxFonts: number;
  private cache: GlyphOutlineCache;
  private fonts = new Map<string, FontEntry>();
  // The key of the entry last in the map's order, so that using it again moves nothing.
  private lastFont: string | undefined;
  private revision: number;
  // The object revision when the call began, so that while no edit has been made a font key's answer is taken without reading its request again.
  private readonly firstRevision: number;
  private readonly outlinesHeld: HeldCount | undefined;

  constructor(
    document: DocumentInternals,
    provider: FontProvider | undefined,
    warn: (kind: RenderWarningKind, subject: string, detail: string, reason?: RenderWarningReason) => void,
    maxProgramBytes: number = DEFAULT_FONT_PROGRAM_BYTES,
    keptStateScaleBytes: number = DEFAULT_KEPT_STATE_SCALE_BYTES,
    held?: { readonly outlines: HeldCount; readonly programs: HeldCount },
  ) {
    this.document = document;
    this.provider = provider;
    this.warn = warn;
    this.programs = new FontPrograms(maxProgramBytes, held?.programs);
    this.outlinesHeld = held?.outlines;
    this.revision = document.objects.objectRevision;
    this.firstRevision = this.revision;
    this.outlineBytes = scaledBound(DEFAULT_GLYPH_OUTLINE_CACHE_BYTES, keptStateScaleBytes);
    this.maxFonts = scaledCount(MAX_KEPT_FONTS, keptStateScaleBytes);
    this.cache = new GlyphOutlineCache(this.outlineBytes, this.outlinesHeld);
  }

  /** Gives back what the outline cache and the program store took through `held`, when the call ends. */
  releaseHeld(): void {
    this.cache.releaseHeld();
    this.programs.releaseHeld();
  }

  /** Drops what was read under an earlier object revision; called before the fonts of each glyph paint or text clip are looked up. */
  refresh(): void {
    const revision = this.document.objects.objectRevision;
    if (revision !== this.revision) {
      this.revision = revision;
      this.cache.releaseHeld();
      this.cache = new GlyphOutlineCache(this.outlineBytes, this.outlinesHeld);
      this.fonts = new Map();
      this.lastFont = undefined;
      this.programs.dropUnpinned();
    }
  }

  private read(value: PdfDirectObject | undefined): PdfObject | undefined {
    try {
      return this.document.objects.deref(value);
    } catch (error: unknown) {
      if (!unreadable(error)) {
        throw error;
      }
      return undefined;
    }
  }

  // The entries are those the model holds, as DrawFont keeps them: the descriptor (the descendant's for a Type 0 font), the descendant's CIDSystemInfo and the font's Subtype, each reference read now.
  private missing(font: DrawFont, reason: MissingFontReason): MissingFont {
    const descriptor = dictionaryOf(this.read(font.outline.descriptor));
    const flags = numberOf(this.read(descriptor?.get(FLAGS)));
    const info = dictionaryOf(this.read(font.cidSystemInfo));
    const ordering = this.read(info?.get(ORDERING));
    return {
      name: font.baseFont === undefined ? undefined : latin1(font.baseFont),
      subtype: nameOf(this.read(font.subtype)),
      reason,
      flags,
      ordering: ordering?.kind === 'string' ? latin1(ordering.bytes) : undefined,
    };
  }

  /** The keys of the fonts whose entries are kept (`instanceKey`), least recently used first: at most 1,024 at the default keptStateScaleBytes. */
  get keptFonts(): ReadonlyArray<string> {
    return [...this.fonts.keys()];
  }

  /** The bytes of the programs fontProvider gave that its kept answers hold: those of the programs drawn from, and none of a program not used. */
  get providedBytes(): number {
    let bytes = 0;
    for (const { first, additional } of this.provided.values()) {
      bytes += isUint8Array(first.given) ? first.given.length : 0;
      if (additional !== undefined) {
        for (const { given } of additional.values()) {
          bytes += isUint8Array(given) ? given.length : 0;
        }
      }
    }
    return bytes;
  }

  /** The bytes the kept font programs count for. */
  get programBytes(): number {
    return this.programs.size;
  }

  // The entries of the font's Differences array (ISO 32000-1:2008, Table 114), which finding a CFF program's glyphs walks when the font's entry is made: those of an array a direct Encoding dictionary holds directly as the font wrote it, and otherwise those read now through the Encoding entry the outlines keep.
  private differences(font: DrawFont): number {
    if (font.differences !== undefined) {
      return font.differences;
    }
    return differencesItems(font.outline.encoding, value => this.read(value)) ?? 0;
  }

  private answer(font: DrawFont, reason: MissingFontReason, provider: FontProvider): ProvidedAnswer {
    const selected = this.selected.get(font.identity);
    if (selected !== undefined) {
      return selected;
    }
    const previous = this.provided.get(font.key);
    const first = previous?.first;
    if (first !== undefined && this.document.objects.objectRevision === this.firstRevision) {
      this.selected.set(font.identity, first);
      return first;
    }
    const request = this.missing(font, reason);
    // Serialize before calling the provider, which may change the request object.
    const text = requestText(request);
    let answer = first?.request === text ? first : previous?.additional?.get(text);
    if (answer === undefined) {
      currentMeter().charge(ANSWER_BYTES + 2 * text.length);
      let returned: unknown;
      try {
        returned = provider(request);
      } catch (error: unknown) {
        throw new FontProviderError(error);
      }
      const given = isUint8Array(returned) ? returned : undefined;
      // A returned program is charged once for this request, even when a revision change makes it read again.
      if (given !== undefined) {
        currentMeter().charge(given.length);
      }
      answer = { request: text, given };
      if (previous === undefined) {
        this.provided.set(font.key, { first: answer, additional: undefined });
      } else {
        previous.additional ??= new Map();
        previous.additional.set(text, answer);
      }
    }
    this.selected.set(font.identity, answer);
    return answer;
  }

  private entry(font: DrawFont): FontEntry {
    // Entries are kept by instance, so that one made from a model of an earlier identity of the key is not used for a later one.
    const { outline } = font;
    const { instance } = outline;
    const known = this.fonts.get(instance);
    if (known !== undefined) {
      // A hit moves the entry to the end of the map's order, which is the order of use, unless it is already there.
      if (this.lastFont !== instance) {
        this.fonts.delete(instance);
        this.fonts.set(instance, known);
        this.lastFont = instance;
      }
      return known;
    }
    if (this.fonts.size >= this.maxFonts) {
      // An entry made in place of another may be one made before, so its walk of the Differences array is charged 1 for each entry, as the font's first read charges each entry.
      currentMeter().charge(this.differences(font));
      const oldest = this.fonts.keys().next();
      if (oldest.done !== true) {
        this.fonts.delete(oldest.value);
      }
    }
    const entry = this.providedEntry(font) ?? this.ownEntry(font);
    this.fonts.set(instance, entry);
    this.lastFont = instance;
    return entry;
  }

  // After an edit made during the call, a selection the provider gave a program for keeps drawing from it without reading the program the font's descriptor now names, so that the font's program changes only at a new selection by Tf or by an ExtGState Font entry (ISO 32000-1:2008, 9.3.1 and 8.4.5), not because the provider edited the descriptor.
  private providedEntry(font: DrawFont): FontEntry | undefined {
    if (this.document.objects.objectRevision === this.firstRevision) {
      return undefined;
    }
    const given = this.selected.get(font.identity)?.given;
    if (!isUint8Array(given)) {
      return undefined;
    }
    const replacement = fontOutlines(this.document, font.outline, this.cache, this.work, given, this.programs);
    return replacement.program().kind === 'drawable' ? { outlines: replacement, note: PROVIDED_NOTE } : undefined;
  }

  private ownEntry(font: DrawFont): FontEntry {
    const { outline } = font;
    const own = fontOutlines(this.document, outline, this.cache, this.work, undefined, this.programs);
    let entry: FontEntry = { outlines: own, note: '' };
    const status = own.program();
    if (status.kind === 'cannot-draw' && this.provider !== undefined) {
      const answer = this.answer(font, status.reason, this.provider);
      const { given } = answer;
      if (given === undefined) {
        entry = { outlines: own, note: '; fontProvider gave no program' };
      } else if (typeof given === 'string') {
        entry = { outlines: own, note: given };
      } else {
        const replacement = fontOutlines(this.document, outline, this.cache, this.work, given, this.programs);
        const replaced = replacement.program();
        if (replaced.kind === 'drawable') {
          entry = { outlines: replacement, note: PROVIDED_NOTE };
        } else {
          // The bytes of a program that is not used are not kept; only the note is.
          const note =
            replaced.kind === 'cannot-draw'
              ? `; the program fontProvider gave cannot be drawn: ${replaced.reason}`
              : `; the program fontProvider gave is not kept: ${replaced.detail}`;
          entry = { outlines: own, note };
          answer.given = note;
        }
      }
    }
    return entry;
  }

  private box(glyph: DrawGlyph, width: number | undefined): GlyphShape {
    const { descent, ascent } = glyph.font.verticalExtent;
    return { kind: 'box', box: [0, descent, width ?? 500, ascent] };
  }

  /**
   * What a glyph is drawn as: its outline from the font's program or the provider's, else a box `pdfWidth` wide (500 when the font gives no width) from the font's descent to its ascent (the model's `verticalExtent`, which DrawFont copies), with one `font-not-drawn` warning per font naming its BaseFont and reason, or what its program counts when the program is not kept, whose `reason` is that of the error that made the program or the glyph one that cannot be drawn, when that error carries one (GlyphOutlineResult `errorReason`).
   * A glyph whose outline passes a glyph-outline limit is drawn as a box with a `paint-not-drawn` warning naming the limit, whose subject is the font key and the glyph's index in the program, so that every code selecting that glyph shares the warning; fontOutlines does not read it again while its program, with the refusal, stays kept.
   */
  shape(glyph: DrawGlyph): GlyphShape {
    const { font } = glyph;
    const entry = this.entry(font);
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
      const name = font.baseFont === undefined ? font.key : latin1(font.baseFont);
      const why = result.kind === 'cannot-draw' ? `${result.reason}: ${result.detail}` : result.detail;
      this.warn('font-not-drawn', font.key, `${name}: ${why}${entry.note}`, result.kind === 'cannot-draw' ? result.errorReason : undefined);
      return this.box(glyph, result.pdfWidth);
    }
    return this.box(glyph, glyph.glyph.width === undefined ? undefined : glyph.glyph.width * 1000);
  }
}
