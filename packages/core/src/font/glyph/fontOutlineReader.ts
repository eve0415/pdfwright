import type { DocumentInternals } from '../../document/documentInternals.ts';
import type { HeldCount } from '../../error/heldCount.ts';
import type { PdfDirectObject, PdfObject } from '../../object/pdfObject.ts';
import type { DrawFont } from '../drawFont.ts';
import type { GlyphOutline } from '../fontFile/parseOpenTypeFont.ts';
import type { FontOutlines, KeptProgram } from './fontOutlines.ts';
import type { FontProvider, MissingFont, MissingFontReason } from './fontProvider.ts';
import type { GlyphPath, OutlineWork } from './glyphPath.ts';

import { isUint8Array } from '../../bytes/isUint8Array.ts';
import { unreadable } from '../../error/unreadable.ts';
import { dictionaryOf, latin1, nameOf, numberOf } from '../../object/objectValues.ts';
import { pdfName } from '../../object/pdfObject.ts';
import { currentMeter } from '../../operation/operation.ts';
import { differencesItems } from '../drawFont.ts';
import { ReadSet } from '../readSet.ts';

import { fontOutlines } from './fontOutlines.ts';
import { DEFAULT_FONT_PROGRAM_BYTES, FontPrograms } from './fontPrograms.ts';
import { FontProviderError } from './fontProvider.ts';
import { DEFAULT_GLYPH_OUTLINE_CACHE_BYTES, GlyphOutlineCache } from './glyphOutlineCache.ts';

const FLAGS = pdfName('Flags').bytes;
const ORDERING = pdfName('Ordering').bytes;

/** The most fonts whose entries a FontOutlineReader keeps at once by default; renderPage scales it by `keptStateScaleBytes`. */
export const MAX_KEPT_FONTS = 1024;

/** A font's outlines, from its own program (`embedded`) or from the one fontProvider gave (`provided`), and what to add to a font-not-drawn warning's detail. */
export interface FontOutlineEntry {
  readonly outlines: FontOutlines;
  readonly program: 'embedded' | 'provided';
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

/**
 * The glyph outlines of the fonts of one call, such as a renderPage call: each font's outlines read through fontOutlines, and a program from fontProvider for a font whose own program cannot be drawn as a whole; TextDrawer draws grey boxes for glyphs neither gives.
 * Font programs: one FontPrograms store holds every decoded program of the call, one per stream however many font dictionaries name it, with what is parsed or kept from each (a CFF charset, cmap subtable lookups, TrueType post names, the glyphs refused for a glyph-outline limit, a TrueType program's component glyphs kept for reuse, at most 3,670,016 bytes a program), counted at most `maxProgramBytes`, DEFAULT_FONT_PROGRAM_BYTES (25,165,824 bytes, 24 MiB) by default, and dropped when the call returns.
 * Past that bound, the program the document embeds that was used least recently is dropped and read again, charged again to the processed-bytes meter as its first read was, when a glyph needs it, so the meter bounds the reads; a program from fontProvider is never dropped, since it cannot be read again without calling the provider again, and is counted once however many fonts it is given for (the same Uint8Array).
 * A program that alone counts more than the bound is not drawn and not held, whether the document embeds it or fontProvider gives it: the glyphs of its font are drawn as boxes with one `font-not-drawn` warning per font whose detail says what the program counts and the bound it passes. An embedded program is decoded under the smaller of the document's `maxDecodedBytes` and the bound, and one whose decoded data passes the bound is not held either, the detail saying so; one passing `maxDecodedBytes` is a decode limit, which ends the page. fontProvider is not asked for a font whose own program does not fit, and a provider's program that does not fit leaves its font drawn as its own program allows. The same holds for a program, or a part parsed from it, that fits alone but not beside the provider's programs already held; a component glyph that does not fit is not kept for reuse, and is read again, charged again, where it is placed again.
 * While a program is decoded and parsed, the programs already held stay until it is counted, unless its stream states its decoded length (Length1 of a FontFile2 stream, else DL), for which room is made first. A stated length is a claim the decode does not check, and a CFF program in FontFile3 rarely states one, so the call holds at most the bound plus one program being read, of at most the smaller of `maxDecodedBytes` and the bound (or the provider's program), with its parse, and as much again while the decode grows and copies its output.
 * Other bounds and lifetimes: the outline cache holds at most `outlineBytes` of outlines, DEFAULT_GLYPH_OUTLINE_CACHE_BYTES (4 MiB) by default; the per-font map holds what each font needs to find its glyphs, but no program or part of one, for at most `maxFonts` fonts, MAX_KEPT_FONTS (1,024) by default: about 1.1 to 1.6 KiB a font, about 6.5 MiB for 1,024 fonts whose direct Differences arrays name all 256 codes in runs without references, and 16.8 MiB for 1,024 whose arrays write each code after an integer of its own, which the reduced array keeps. An entry keeps only the descriptor entries it reads and, of a direct Encoding dictionary, BaseEncoding and a reduced Differences array (`outlineFont`). The reduced array keeps each reference, one reference object for each object the references name, and one slot per name after a reference until an integer written directly in the array sets the code. A page of 200 fonts with 20,000 names each after an indirect code held 51.1 MiB, compared with 17.0 MiB with the code written directly.
 * Past `maxFonts` fonts the entry of the font used least recently is dropped, and made again when a glyph of its font is next drawn: its descriptor, Encoding and program location are read again from the document, except a program location after an edit for a selection drawn from the program fontProvider gave, its program is taken from the store, or read again, charged again, when the store has dropped it, a program that could not be drawn or kept included; its outlines are taken from the outline cache, and what fontProvider gave from what is kept for the call for the font's key and request, so the provider is not asked again and its program is not charged again unless an edit made during the call changed the request. An entry made while `maxFonts` are kept is charged 1 for each entry of the font's Differences array, which finding its glyphs walks again. A `font-not-drawn` warning is raised for each glyph drawn as a box and kept once per font key by the page's warnings, so an entry made again adds none.
 * Each font entry and its outlines are keyed by the font's identity serial. When the document's object revision changes, the entries, outlines and unpinned programs are dropped.
 * A reader kept across calls, such as `createGlyphOutlineReader`'s, runs each call between `beginCall` and `endCall` and never refreshes: what it keeps for a font is dropped only when `checkFont` finds that an edit changed an object the font's model or outlines read in an earlier call, and what fontProvider gave is released at the end of every call.
 * A font identity with a provider answer keeps its request and answer across those refreshes, and one whose answer is a program keeps drawing from it without reading the program its descriptor names after the edit, so that an edit giving the font a program of its own reaches it at its next selection. New identities reuse answers by font key and serialized request, and a call with no edits can take the key's first answer without reading the request again.
 * Each distinct request of a key, the first included, charges 256 bytes plus two bytes per code unit of its serialized request before the provider is asked, so that the request strings kept, one for each answer, are bounded by the processed-bytes meter. Programs are counted separately by the program store. The answers last for the call, while the association with a font identity lasts only as long as that identity is held.
 * With `held`, the outline cache takes what it counts through `held.outlines` and the program store through `held.programs`, as each grows and drops, and `releaseHeld` gives back both.
 * With `copies: 'keep'`, the outline cache keeps each outline's public copy with it, counted with it (GlyphOutlineCache), which `copy` gives.
 */
export class FontOutlineReader {
  private readonly document: DocumentInternals;
  private readonly provider: FontProvider | undefined;
  // What fontProvider gave, for each font key, with the request it was asked with.
  private readonly provided = new Map<string, ProvidedFont>();
  // A selection keeps its answer as long as its font identity can still be drawn.
  private readonly selected = new WeakMap<object, ProvidedAnswer>();
  private readonly programs: FontPrograms<KeptProgram>;
  private readonly work: OutlineWork = { points: 0, components: 0, steps: 0 };
  // The outline cache's bound in bytes and the most font entries kept.
  private readonly outlineBytes: number;
  private readonly maxFonts: number;
  private cache: GlyphOutlineCache;
  private fonts = new Map<string, FontOutlineEntry>();
  // The key of the entry last in the map's order, so that using it again moves nothing.
  private lastFont: string | undefined;
  private revision: number;
  // The object revision when the call began, so that while no edit has been made a font key's answer is taken without reading its request again.
  private firstRevision: number;
  // The instances whose entries asked fontProvider, whose entries and outlines `endCall` drops.
  private readonly consulted = new Set<string>();
  // For a reader kept across calls, the objects each instance's model and outlines read in earlier calls and the object revision they were last checked at, least recently used first (`checkFont`).
  private readonly reads = new Map<string, { readonly reads: ReadSet; checked: number }>();
  private readonly outlinesHeld: HeldCount | undefined;
  private readonly copies: 'none' | 'keep';

  constructor(
    document: DocumentInternals,
    provider: FontProvider | undefined,
    maxProgramBytes: number = DEFAULT_FONT_PROGRAM_BYTES,
    outlineBytes: number = DEFAULT_GLYPH_OUTLINE_CACHE_BYTES,
    maxFonts: number = MAX_KEPT_FONTS,
    held?: { readonly outlines: HeldCount; readonly programs: HeldCount },
    copies: 'none' | 'keep' = 'none',
  ) {
    this.document = document;
    this.provider = provider;
    this.programs = new FontPrograms(maxProgramBytes, held?.programs);
    this.outlinesHeld = held?.outlines;
    this.revision = document.objects.objectRevision;
    this.firstRevision = this.revision;
    this.outlineBytes = outlineBytes;
    this.maxFonts = maxFonts;
    this.copies = copies;
    this.cache = new GlyphOutlineCache(this.outlineBytes, this.outlinesHeld, copies);
  }

  /** The public copy the outline cache keeps with the outline `path` while it keeps the outline, with `copies: 'keep'`. */
  copy(path: GlyphPath): GlyphOutline | undefined {
    return this.cache.copy(path);
  }

  /** Gives back what the outline cache and the program store took through `held`, when the call ends. */
  releaseHeld(): void {
    this.cache.releaseHeld();
    this.programs.releaseHeld();
  }

  /**
   * Begins a call of a reader kept across calls, which never calls `refresh`: what the outline cache and the program store keep is taken through `held` from now on, the store dropping the programs it kept least recently used first where a program the call reads does not fit beside them in the room `held.programs` has, and a font key's first answer from fontProvider is taken without reading its request again until an edit is made.
   */
  beginCall(held: { readonly outlines: HeldCount; readonly programs: HeldCount & { readonly room: number } } | undefined): void {
    this.firstRevision = this.document.objects.objectRevision;
    this.cache.holdIn(held?.outlines);
    const programs = held?.programs;
    this.programs.holdIn(programs, programs === undefined ? undefined : () => programs.room);
  }

  /**
   * Ends a call that `beginCall` began: drops the entry and the outlines of each instance whose entry asked fontProvider, every answer it gave and every program it gave, so that no provided program stays pinned across calls and the next call asks the provider again, and gives back and stops taking what `held` took.
   */
  endCall(): void {
    for (const instance of this.consulted) {
      this.dropFont(instance);
    }
    this.consulted.clear();
    this.provided.clear();
    this.programs.dropPinned();
    this.releaseHeld();
    this.cache.holdIn(undefined);
    this.programs.holdIn(undefined);
  }

  /** The bytes the outline cache counts for, before the multiplier a held-bytes ledger counts it at. */
  get outlineCacheBytes(): number {
    return this.cache.size;
  }

  /** Drops every outline the cache keeps, for a held-bytes ledger that needs room for another holder. */
  dropOutlines(): void {
    this.cache.clear();
  }

  /** Drops the programs kept least recently used first, other than those fontProvider gave, until the store counts `bytes` fewer, for a held-bytes ledger that needs room for another holder. */
  dropPrograms(bytes: number): void {
    this.programs.shed(bytes);
  }

  /** Drops the outline cache, every entry and every unpinned program, for a call whose held-bytes bound they do not fit. */
  dropKept(): void {
    this.cache.clear();
    this.fonts = new Map();
    this.lastFont = undefined;
    this.programs.dropUnpinned();
  }

  /** Drops what is kept for the instance key `instance`: its entry, its outlines, and the program the document embeds that its entry read. */
  private dropFont(instance: string): void {
    const entry = this.fonts.get(instance);
    const key = entry?.outlines.programKey();
    if (typeof key === 'string') {
      this.programs.delete(key);
    }
    this.fonts.delete(instance);
    if (this.lastFont === instance) {
      this.lastFont = undefined;
    }
    this.cache.dropFont(instance);
  }

  /**
   * For a reader kept across calls, drops what is kept for the instance key `instance` (its entry, its outlines and its program) when an edit since its last check changed an object that its model or its outlines read in an earlier call, as recorded by `recording`, and moves its check to the current object revision otherwise, asking one question for each object edited since and charging a processed byte for each entry of the document's edit log read (EditedObjects `changedSince`), as FontCache checks a kept font.
   * It keeps the reads of at most `maxFonts` instances, least recently checked first, and drops what is kept for an instance whose reads it drops.
   */
  checkFont(instance: string): void {
    const { objects } = this.document;
    const known = this.reads.get(instance);
    if (known !== undefined) {
      this.reads.delete(instance);
      const { reads } = known;
      if (objects.changedSince(known.checked, number => reads.has(number), currentMeter())) {
        this.dropFont(instance);
      } else {
        known.checked = objects.objectRevision;
        this.reads.set(instance, known);
        return;
      }
    } else {
      // Anything kept for an instance with no reads recorded was read by no call that `recording` watched.
      this.dropFont(instance);
    }
    if (this.reads.size >= this.maxFonts) {
      const oldest = this.reads.keys().next();
      if (oldest.done !== true) {
        this.reads.delete(oldest.value);
        this.dropFont(oldest.value);
      }
    }
    this.reads.set(instance, { reads: new ReadSet(), checked: objects.objectRevision });
  }

  /** Runs `run` with each object the document resolves meanwhile recorded as read for the instance key `instance`, which `checkFont` has checked. */
  recording<T>(instance: string, run: () => T): T {
    const record = this.reads.get(instance);
    if (record === undefined) {
      return run();
    }
    return this.document.objects.store.watch(number => {
      record.reads.add(number);
    }, run);
  }

  /** Drops what was read under an earlier object revision; called before the fonts of each glyph paint or text clip are looked up. */
  refresh(): void {
    const revision = this.document.objects.objectRevision;
    if (revision !== this.revision) {
      this.revision = revision;
      this.cache.releaseHeld();
      this.cache = new GlyphOutlineCache(this.outlineBytes, this.outlinesHeld, this.copies);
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

  /** The keys of the fonts whose entries are kept (`instanceKey`), least recently used first: at most `maxFonts`, 1,024 by default. */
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
    this.consulted.add(font.outline.instance);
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
      // A returned program is charged once for this request, even when a revision change makes it read again, and not when the store has it pinned from another font's answer, since it is not read again. One the store does not hold, such as a program that cannot be drawn, is read again for each font.
      if (given !== undefined && this.programs.bytesOf(given) === undefined) {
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

  /** The entry of `font`'s outlines, made when none is kept for its instance, which may ask fontProvider for a program. */
  entry(font: DrawFont): FontOutlineEntry {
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
  private providedEntry(font: DrawFont): FontOutlineEntry | undefined {
    if (this.document.objects.objectRevision === this.firstRevision) {
      return undefined;
    }
    const given = this.selected.get(font.identity)?.given;
    if (!isUint8Array(given)) {
      return undefined;
    }
    const replacement = fontOutlines(this.document, font.outline, this.cache, this.work, given, this.programs);
    return replacement.program().kind === 'drawable' ? { outlines: replacement, program: 'provided', note: PROVIDED_NOTE } : undefined;
  }

  private ownEntry(font: DrawFont): FontOutlineEntry {
    const { outline } = font;
    const own = fontOutlines(this.document, outline, this.cache, this.work, undefined, this.programs);
    let entry: FontOutlineEntry = { outlines: own, program: 'embedded', note: '' };
    const status = own.program();
    if (status.kind === 'cannot-draw' && this.provider !== undefined) {
      const answer = this.answer(font, status.reason, this.provider);
      const { given } = answer;
      if (given === undefined) {
        entry = { outlines: own, program: 'embedded', note: '; fontProvider gave no program' };
      } else if (typeof given === 'string') {
        entry = { outlines: own, program: 'embedded', note: given };
      } else {
        const replacement = fontOutlines(this.document, outline, this.cache, this.work, given, this.programs);
        const replaced = replacement.program();
        if (replaced.kind === 'drawable') {
          entry = { outlines: replacement, program: 'provided', note: PROVIDED_NOTE };
        } else {
          // The bytes of a program that is not used are not kept; only the note is.
          const note =
            replaced.kind === 'cannot-draw'
              ? `; the program fontProvider gave cannot be drawn: ${replaced.reason}`
              : `; the program fontProvider gave is not kept: ${replaced.detail}`;
          entry = { outlines: own, program: 'embedded', note };
          answer.given = note;
        }
      }
    }
    return entry;
  }
}
