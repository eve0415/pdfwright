import type { InspectWarningCode } from '../../content/inspectWarning.ts';
import type { InterpreterLimits, InterpretOptions } from '../../content/interpreter.ts';
import type { DocumentInternals } from '../../document/documentInternals.ts';
import type { LoadedDocument } from '../../document/loadDocument.ts';
import type { Found, InheritedCache } from '../../document/loadedPage.ts';
import type { PageEntry } from '../../document/pageTree.ts';
import type { HeldCount } from '../../error/heldCount.ts';
import type { CMapProvider } from '../../font/cmap/cmapProvider.ts';
import type { CidFontSubtype, FontEncodingSummary, FontModel, FontSubtype, FontWarningCode } from '../../font/fontModel.ts';
import type { PdfDictionaryEntries } from '../../object/pdfDictionaryEntries.ts';
import type { PdfDirectObject, PdfObject, PdfReference } from '../../object/pdfObject.ts';
import type { ResourceWalk, UnreadableObject } from '../../resourceGraph/walkResources.ts';
import type { Type3Summary } from './type3Glyphs.ts';

import { hexText } from '../../bytes/hexText.ts';
import { HELD_FONTS_HELD } from '../../content/fontSelections.ts';
import { CLIP_PATHS_HELD, INSPECTION_KEPT_CONTENT_LIMITS, interpretPage, interpreterLimits } from '../../content/interpreter.ts';
import { holdDocument, nestHeld } from '../../document/documentHeld.ts';
import { heldBytesCap, internalsOf, processedBytesCap, withCappedDocumentOperation } from '../../document/documentInternals.ts';
import { createInheritedCache, inherited } from '../../document/loadedPage.ts';
import { TakenCount } from '../../error/heldCount.ts';
import { InvalidArgumentError } from '../../error/invalidArgumentError.ts';
import { shownValue } from '../../error/shownValue.ts';
import { unreadable } from '../../error/unreadable.ts';
import { FONT_CACHE_HELD } from '../../font/boundedFonts.ts';
import { FontCache } from '../../font/fontCache.ts';
import { BYTES_OBJECT_BYTES, fontKey, pageResourcesOwner } from '../../font/loadFont.ts';
import { STANDARD_14 } from '../../font/standard14.ts';
import { streamMd5 } from '../../hash/streamMd5.ts';
import { dictionaryOf, latin1, numberOf, referenceKey } from '../../object/objectValues.ts';
import { pdfName } from '../../object/pdfObject.ts';
import { HeldBytes } from '../../operation/heldBytes.ts';
import { chargeItems } from '../../operation/itemWork.ts';
import { currentMeter } from '../../operation/operation.ts';
import { walkAcroFormResources, walkAnnotationResources, walkPageResources, walkResources } from '../../resourceGraph/walkResources.ts';
import { sharedResourcesKey } from '../sharedResources.ts';

import { Type3Procedures } from './type3Glyphs.ts';

const RESOURCES = pdfName('Resources').bytes;
const FONT_DESCRIPTOR = pdfName('FontDescriptor').bytes;
const FONT_NAME = pdfName('FontName').bytes;
const SUBTYPE = pdfName('Subtype').bytes;
const CID_SYSTEM_INFO = pdfName('CIDSystemInfo').bytes;
const REGISTRY = pdfName('Registry').bytes;
const ORDERING = pdfName('Ordering').bytes;
const SUPPLEMENT = pdfName('Supplement').bytes;
const FONT_FILES = ['FontFile', 'FontFile2', 'FontFile3'] as const;

/** How a font's glyph programs are stored. A Type 3 font draws its glyphs with content streams in the font dictionary, so embedding does not apply to it. */
export type FontEmbedding =
  | {
      readonly state: 'embedded';
      /** The font descriptor entry that holds the program (ISO 32000-1:2008, Table 126). */
      readonly file: 'FontFile' | 'FontFile2' | 'FontFile3';
      /** The Subtype of a FontFile3 stream: Type1C, CIDFontType0C or OpenType; undefined for the other entries. */
      readonly fileSubtype: Uint8Array | undefined;
      /** False when ISO 32000-1:2008, Table 126 does not allow the program for the font's type, such as a TrueType program under a Type 1 font. */
      readonly matchesFontType: boolean;
    }
  | { readonly state: 'not-embedded'; readonly standard14: boolean }
  /** The descriptor names a program that cannot be read. */
  | { readonly state: 'unreadable'; readonly file: 'FontFile' | 'FontFile2' | 'FontFile3' }
  | { readonly state: 'not-applicable' };

/** Whether the font's name marks it as a subset (ISO 32000-1:2008, 9.6.4). For a Type 3 font, whose glyph set is its CharProcs, the tag is reported without the state. */
export type FontSubset =
  | { readonly state: 'subset'; readonly tag: string }
  | { readonly state: 'not-subset' }
  | { readonly state: 'not-applicable'; readonly tag: string | undefined };

/** Typed codes for font embedding, subset, descriptor, widths, CMap, or decoding problems reported under ISO 32000-1:2008, 9.6–9.10. */
export type FontProblemCode =
  | 'embedding-type-mismatch'
  | 'subset-tag-malformed'
  | 'subset-tag-reused'
  | 'descriptor-missing'
  | 'widths-missing'
  | 'type3-resources-inherited'
  | 'font-unreadable'
  | 'to-unicode-unreadable'
  | 'to-unicode-range-overflow'
  | 'cmap-unavailable';

/** A font problem code with its detail; `listFonts` reports it rather than throwing for each damaged font under ISO 32000-1:2008, 9.6–9.10. */
export interface FontProblem {
  readonly code: FontProblemCode;
  readonly detail: string;
}

/** A Type 0 font's descendant CIDFont and its character collection (ISO 32000-1:2008, Tables 116 and 117). */
export interface FontDescendant {
  readonly subtype: CidFontSubtype;
  readonly reference: PdfReference | undefined;
  readonly registry: Uint8Array | undefined;
  readonly ordering: Uint8Array | undefined;
  readonly supplement: number | undefined;
}

/** One font dictionary of the document. */
export interface FontEntry {
  /** Names the font here and in content interpretation: `objectNumber.generation` for an indirect font dictionary, or `direct:<owner>:<resource name in hexadecimal>` for one written directly in a resource dictionary. */
  readonly key: string;
  readonly reference: PdfReference | undefined;
  readonly subtype: FontSubtype;
  readonly subtypeBytes: Uint8Array;
  /** BaseFont as stored, or for a Type 3 font the descriptor's FontName, which ISO 32000-1:2008, Table 112 does not require. */
  readonly name: Uint8Array | undefined;
  readonly descendant: FontDescendant | undefined;
  /** The font descriptor, a Type 0 font's descendant's, when it is an indirect object; fonts sharing one descriptor are parts of one font, such as Type 3 fonts that each hold up to 256 of its glyphs. */
  readonly descriptor: PdfReference | undefined;
  readonly embedding: FontEmbedding;
  readonly subset: FontSubset;
  readonly encoding: FontEncodingSummary;
  readonly toUnicode: 'present' | 'absent' | 'unreadable';
  /** What a Type 3 font's glyph procedures paint; undefined for other fonts. */
  readonly type3: Type3Summary | undefined;
  /** 0-based indexes of the pages whose resources reach the font: through forms, patterns, Type 3 fonts, graphics states, soft masks and annotation appearances. */
  readonly pages: ReadonlyArray<number>;
  /** 0-based indexes of the pages whose content shows at least one string with the font: page content, printable annotation appearances, and Type 3 glyph procedures of fonts the page shows. Empty when `shownOn` is false in the options. */
  readonly shownOn: ReadonlyArray<number>;
  readonly problems: ReadonlyArray<FontProblem>;
}

/** Fonts ordered by first reachable page and unreadable paths, with page indexes zero-based under ISO 32000-1:2008, 7.8 and 9.6. */
export interface FontInventory {
  /** Ordered by the first page that reaches or shows each font, then by object number, with direct fonts after indirect ones. */
  readonly fonts: ReadonlyArray<FontEntry>;
  /** The first 1,024 distinct page and reason pairs for unreadable resources or content. AcroForm problems use `page: -1`. When reports are omitted, a final entry uses `page: -1` and carries their count in `omitted`, a field present only on that entry. */
  readonly unreadable: ReadonlyArray<
    { readonly page: number; readonly reason: string; readonly omitted?: never } | { readonly page: -1; readonly reason: string; readonly omitted: number }
  >;
}

/** Controls font inventory: `shownOn` defaults true, `cmapProvider` supplies non-Identity predefined CMaps when available under ISO 32000-1:2008, 9.7.5, and `maxOperations` and `maxContentBytes` bound the content read of each page for `shownOn`. No option sets the glyphs a page may show: `shownOn` counts them, text inside Type 3 glyph procedures included, against the fixed limit of 1,000,000 per page. */
export interface ListFontsOptions {
  /** Whether to interpret every page's content to fill `shownOn`; default true. False gives an inventory of resources alone. */
  readonly shownOn?: boolean;
  /** Supplies predefined CMaps other than Identity-H and Identity-V, so that their availability is reported. */
  readonly cmapProvider?: CMapProvider;
  /** The content operations a page may execute when `shownOn` interprets it, counting each operator and counting a form's operators each time it is drawn, as for every form, tiling pattern cell, Type 3 glyph procedure, soft-mask group and annotation appearance; the limit applies to each page, and past it ResourceLimitError is thrown. Default 10,000,000, also when `null`. */
  readonly maxOperations?: number;
  /** The decoded content bytes a page may lex when `shownOn` interprets it, summed over its content streams and counting a form's stream each time it is drawn, as for every form, tiling pattern cell, Type 3 glyph procedure, soft-mask group and annotation appearance; the limit applies to each page, and past it ResourceLimitError is thrown. Default 268,435,456 (256 MiB), also when `null`. */
  readonly maxContentBytes?: number;
  /**
   * The bytes the whole call may process, over every page it reads rather than for each page, counted as `LoadOptions.maxProcessedBytes` counts them for one operation; past it ResourceLimitError with reason `max-processed-bytes` is thrown.
   * The call runs under the smaller of this and the document's own limit, and inside an entry of a budget (`createBudget`), or a call on the same document, it also stops where that has no bytes left. Every call on the document, or synchronous read of a streamed save of it, made while the call runs, such as from a callback or a `cmapProvider`, is inside the cap. Such a read from a call on another document, or of a streamed save, runs under budgets of its own without the option, so any cap, even one above the document's limit, counts it with the call. Building the fonts appended content shows, which the call does first, charges no processed bytes, so the cap does not bound it. Only processed bytes are capped: image limits are as without the option. Default: no cap, also when `null`.
   */
  readonly maxProcessedBytes?: number;
  /**
   * The most bytes the call may hold at once as its holders count them, a non-negative safe integer, capped by the document's own `LoadOptions.maxHeldBytes`; absent, the default, also when `null`, the document's cap alone bounds the call, and without one nothing does. A call made while another bounded call on the document runs counts what it holds of its own in the enclosing call's bound too, and what the document holds is counted once, in the outermost call (CWE-770).
   * It counts the entries it returns and the reasons in `unreadable`; the fonts the call keeps for every page it reads, at 1.15 times what each counts (see `FontCache`), with the W and W2 lookups each built; the operands, shown strings, kept content, clipping paths and dropped fonts the content interpreter holds when `shownOn` has it interpret the pages; each Type 3 glyph procedure as it is decoded and read, and what is kept of one that the resources of another page can tell more of; and what the document holds during the call, as `renderPage`'s `maxHeldBytes` counts it. The figures are deterministic, not the heap.
   * When a reservation does not fit, a font's own included, the document's caches drop what they keep, least recently used first, and then the fonts, least recently read first, other than the one the reservation is for. A font dropped is charged its count as it is dropped and read again, charged what loading charges, when content next selects it, so the inventory is that of a call without a bound, and a bound that is not reached drops nothing and charges nothing more. A reservation that still does not fit ends the call with ResourceLimitError `max-held-bytes`, whose detail names the holder.
   */
  readonly maxHeldBytes?: number;
}

// ISO 32000-1:2008, Table 126: the programs each font type's descriptor may hold.
const ACCEPTED: ReadonlyMap<string, ReadonlyArray<string>> = new Map([
  ['Type1', ['FontFile', 'FontFile3/Type1C', 'FontFile3/OpenType']],
  ['MMType1', ['FontFile', 'FontFile3/Type1C']],
  ['TrueType', ['FontFile2', 'FontFile3/OpenType']],
  ['CIDFontType0', ['FontFile3/CIDFontType0C', 'FontFile3/OpenType']],
  ['CIDFontType2', ['FontFile2', 'FontFile3/OpenType']],
]);

const PROBLEM_OF_WARNING: Readonly<Record<FontWarningCode, FontProblemCode>> = {
  'font-unreadable': 'font-unreadable',
  'cmap-unavailable': 'cmap-unavailable',
  'to-unicode-unreadable': 'to-unicode-unreadable',
  'to-unicode-range-overflow': 'to-unicode-range-overflow',
  'widths-unknown': 'widths-missing',
};

const internals = (document: LoadedDocument): DocumentInternals => {
  const parts = internalsOf(document);
  if (parts === undefined) {
    throw new InvalidArgumentError('the document was not loaded by loadDocument');
  }
  return parts;
};

// ISO 32000-1:2008, 9.6.2.2: the standard 14 fonts are Type 1 fonts, told by their BaseFont names.
const isStandard14 = ({ subtype, baseFont }: FontModel): boolean => subtype === 'Type1' && baseFont !== undefined && STANDARD_14.has(latin1(baseFont));

const UNREAD = Symbol('unread');

/** Reads the objects of one font entry; an object that cannot be read is reported as a problem of the entry, which is kept. */
class EntryReader {
  private readonly document: DocumentInternals;
  readonly problems: Array<FontProblem> = [];

  constructor(document: DocumentInternals) {
    this.document = document;
  }

  // undefined for an absent value, UNREAD for one that cannot be read.
  read(value: PdfDirectObject | undefined, what: string): PdfObject | typeof UNREAD | undefined {
    try {
      return this.document.objects.deref(value);
    } catch (error: unknown) {
      if (!unreadable(error)) {
        throw error;
      }
      this.problems.push({ code: 'font-unreadable', detail: `${what} cannot be read: ${error.message}` });
      return UNREAD;
    }
  }

  object(value: PdfDirectObject | undefined, what: string): PdfObject | undefined {
    const object = this.read(value, what);
    return object === UNREAD ? undefined : object;
  }
}

interface Program {
  readonly embedding: FontEmbedding;
  /** The font file stream, always an indirect object (ISO 32000-1:2008, 7.3.8.1), whose stored bytes tell programs apart for the subset tag rule. */
  readonly stream: PdfReference | undefined;
}

// Table 122: "At most, only one of the FontFile, FontFile2, and FontFile3 entries shall be present"; the first present is taken.
const programOf = (reader: EntryReader, font: FontModel, descriptor: PdfDictionaryEntries | undefined): Program => {
  for (const file of FONT_FILES) {
    const value = descriptor?.get(pdfName(file).bytes);
    const stream = reader.read(value, `the ${file} program`);
    if (stream === UNREAD) {
      return { embedding: { state: 'unreadable', file }, stream: undefined };
    }
    if (stream?.kind !== 'stream') {
      continue;
    }
    const subtype = file === 'FontFile3' ? reader.object(stream.dictionary.get(SUBTYPE), 'the FontFile3 Subtype') : undefined;
    const fileSubtype = subtype?.kind === 'name' ? subtype.bytes : undefined;
    const type = font.subtype === 'Type0' ? font.descendant?.subtype : font.subtype;
    const form = fileSubtype === undefined ? file : `${file}/${latin1(fileSubtype)}`;
    const matchesFontType = ACCEPTED.get(type ?? '')?.includes(form) ?? false;
    return { embedding: { state: 'embedded', file, fileSubtype, matchesFontType }, stream: value?.kind === 'reference' ? value : undefined };
  }
  return { embedding: { state: 'not-embedded', standard14: isStandard14(font) }, stream: undefined };
};

interface SubsetReading {
  readonly subset: FontSubset;
  /** Whether a plus sign follows six characters that are not all uppercase letters. */
  readonly malformed: boolean;
}

// ISO 32000-1:2008, 9.6.4: the name "shall begin with a tag followed by a plus sign (+). The tag shall consist of exactly six uppercase letters".
const subsetOf = (name: Uint8Array | undefined, type3: boolean): SubsetReading => {
  const text = name === undefined ? '' : latin1(name);
  const tag = text.length > 6 && text[6] === '+' ? text.slice(0, 6) : undefined;
  const valid = tag !== undefined && /^[A-Z]{6}$/u.test(tag);
  const malformed = tag !== undefined && !valid;
  if (type3) {
    return { subset: { state: 'not-applicable', tag: valid ? tag : undefined }, malformed };
  }
  return { subset: valid ? { state: 'subset', tag } : { state: 'not-subset' }, malformed };
};

const descendantOf = (reader: EntryReader, font: FontModel): FontDescendant | undefined => {
  const { descendant } = font;
  if (descendant === undefined) {
    return undefined;
  }
  const info = dictionaryOf(reader.object(descendant.dictionary.get(CID_SYSTEM_INFO), 'the CIDSystemInfo'));
  const registry = reader.object(info?.get(REGISTRY), 'the CIDSystemInfo Registry');
  const ordering = reader.object(info?.get(ORDERING), 'the CIDSystemInfo Ordering');
  return {
    subtype: descendant.subtype,
    reference: descendant.reference,
    registry: registry?.kind === 'string' ? registry.bytes : undefined,
    ordering: ordering?.kind === 'string' ? ordering.bytes : undefined,
    supplement: numberOf(reader.object(info?.get(SUPPLEMENT), 'the CIDSystemInfo Supplement')),
  };
};

interface Described {
  readonly model: FontModel;
  readonly descriptor: PdfDictionaryEntries | undefined;
  readonly program: Program;
  readonly malformed: boolean;
  readonly glyphs: Type3Procedures | undefined;
}

const problemsOf = ({ model, descriptor, program, malformed, glyphs }: Described, damage: ReadonlyArray<FontProblem>): Array<FontProblem> => {
  const problems: Array<FontProblem> = [...damage];
  if (program.embedding.state === 'embedded' && !program.embedding.matchesFontType) {
    problems.push({
      code: 'embedding-type-mismatch',
      detail: `${program.embedding.file} is not a program ISO 32000-1:2008, Table 126 allows for this font type`,
    });
  }
  if (malformed) {
    problems.push({ code: 'subset-tag-malformed', detail: 'the name has a plus sign after six characters that are not all uppercase letters' });
  }
  // Table 111, FontDescriptor: "Required except for the standard 14 fonts", which 9.6.2.2 names as Type 1 fonts; Table 117 requires it of every CIDFont; ISO 32000-1:2008, Table 112 only in Tagged PDF.
  const required = model.subtype === 'Type0' ? model.descendant !== undefined : model.subtype !== 'Type3' && !isStandard14(model);
  if (descriptor === undefined && required) {
    problems.push({ code: 'descriptor-missing', detail: 'the font has no font descriptor' });
  }
  // ISO 32000-1:2008, Table 112, Resources: "If any glyph descriptions refer to named resources but this dictionary is absent, the names shall be looked up in the resource dictionary of the page on which the font is used."
  if (glyphs?.namesResources === true && glyphs.inheritsPageResources) {
    problems.push({
      code: 'type3-resources-inherited',
      detail: 'the glyph procedures name resources and the font has no Resources, so the page resources are used',
    });
  }
  for (const warning of model.warnings) {
    problems.push({ code: PROBLEM_OF_WARNING[warning.code], detail: warning.detail });
  }
  return problems;
};

interface Built {
  readonly entry: FontEntry;
  /** The font file stream of its program, as `Program` gives it. */
  readonly program: PdfReference | undefined;
  /** The entry's own `pages`, `shownOn` and `problems`, which grow as the call finds more: page indexes ascend, since each walk reads the pages in order. */
  readonly pages: Array<number>;
  readonly shownOn: Array<number>;
  readonly problems: Array<FontProblem>;
  /** The glyph procedures of a Type 3 font, whose summary is the entry's own. */
  readonly glyphs: Type3Procedures | undefined;
}

// The entry of a font no page is known to reach yet; `pageResources` gives the resources of the first page that reaches it, where a Type 3 font without Resources finds its names.
const buildEntry = ({ document, held }: Listing, model: FontModel, pageResources: () => PdfDictionaryEntries | undefined): Built => {
  const reader = new EntryReader(document);
  const holder = model.subtype === 'Type0' ? model.descendant?.dictionary : model.dictionary;
  const descriptorValue = holder?.get(FONT_DESCRIPTOR);
  const descriptor = dictionaryOf(reader.object(descriptorValue, 'the font descriptor'));
  const type3 = model.subtype === 'Type3';
  const fontName = reader.object(descriptor?.get(FONT_NAME), 'the FontName');
  const name = type3 && fontName?.kind === 'name' ? fontName.bytes : model.baseFont;
  const program: Program = type3 ? { embedding: { state: 'not-applicable' }, stream: undefined } : programOf(reader, model, descriptor);
  const { subset, malformed } = subsetOf(name, type3);
  const glyphs = model.type3 === undefined ? undefined : new Type3Procedures(document, model.type3, pageResources(), held);
  const subtypeValue = reader.object(model.dictionary.get(SUBTYPE), 'the Subtype');
  const descendant = descendantOf(reader, model);
  const pages: Array<number> = [];
  const shownOn: Array<number> = [];
  const problems = problemsOf({ model, descriptor, program, malformed, glyphs }, reader.problems);
  const entry: FontEntry = {
    key: model.key,
    reference: model.reference,
    subtype: model.subtype,
    subtypeBytes: subtypeValue?.kind === 'name' ? subtypeValue.bytes : new Uint8Array(),
    name,
    descendant,
    descriptor: descriptorValue?.kind === 'reference' ? descriptorValue : undefined,
    embedding: program.embedding,
    subset,
    encoding: model.encoding,
    toUnicode: model.toUnicode,
    type3: glyphs?.summary,
    pages,
    shownOn,
    problems,
  };
  return { entry, program: program.stream, pages, shownOn, problems, glyphs };
};

// Tells font file streams apart by their stored bytes, reading each stream once for the call however many fonts and tags name it, its length charged before it is hashed (CWE-770).
const programDigests = (document: DocumentInternals): ((program: PdfReference) => string | undefined) => {
  const digests = new Map<string, string | undefined>();
  return program => {
    const key = referenceKey(program);
    if (!digests.has(key)) {
      const stream = document.objects.deref(program);
      if (stream?.kind === 'stream') {
        currentMeter().charge(stream.data.byteLength);
      }
      digests.set(key, stream?.kind === 'stream' ? hexText(streamMd5(stream.data)) : undefined);
    }
    return digests.get(key);
  };
};

// 9.6.4: "different subsets in the same PDF file shall have different tags". Only the streams of a tag that names two or more are read.
const reportReusedTags = (document: DocumentInternals, built: ReadonlyArray<Built>): void => {
  const programs = new Map<string, Map<string, PdfReference>>();
  for (const { entry, program } of built) {
    if (entry.subset.state !== 'subset' || program === undefined) {
      continue;
    }
    const known = programs.get(entry.subset.tag) ?? new Map<string, PdfReference>();
    known.set(referenceKey(program), program);
    programs.set(entry.subset.tag, known);
  }
  const digest = programDigests(document);
  const reused = new Set<string>();
  for (const [tag, streams] of programs) {
    if (streams.size > 1 && new Set(Array.from(streams.values(), digest)).size > 1) {
      reused.add(tag);
    }
  }
  for (const { entry, program, problems } of built) {
    if (entry.subset.state === 'subset' && program !== undefined && reused.has(entry.subset.tag)) {
      problems.push({ code: 'subset-tag-reused', detail: `other fonts with the tag ${entry.subset.tag} embed different programs` });
    }
  }
};

const referenceOrder = (entry: FontEntry): readonly [number, number] => [
  entry.reference?.objectNumber ?? Number.POSITIVE_INFINITY,
  entry.reference?.generation ?? 0,
];

const firstPage = (entry: FontEntry): number => Math.min(entry.pages[0] ?? Number.POSITIVE_INFINITY, entry.shownOn[0] ?? Number.POSITIVE_INFINITY);

const order = (left: FontEntry, right: FontEntry): number => {
  // Compared rather than subtracted: two fonts no page reaches both have the first page Infinity, and Infinity − Infinity is NaN, which a sort reads as equal.
  const [leftPage, rightPage] = [firstPage(left), firstPage(right)];
  if (leftPage !== rightPage) {
    return leftPage < rightPage ? -1 : 1;
  }
  const [leftNumber, leftGeneration] = referenceOrder(left);
  const [rightNumber, rightGeneration] = referenceOrder(right);
  if (leftNumber !== rightNumber) {
    return leftNumber < rightNumber ? -1 : 1;
  }
  if (leftGeneration !== rightGeneration) {
    return leftGeneration - rightGeneration;
  }
  if (left.key === right.key) {
    return 0;
  }
  return left.key < right.key ? -1 : 1;
};

const MAX_UNREADABLE = 1024;

class UnreadableEntries {
  readonly #entries: Array<FontInventory['unreadable'][number]> = [];
  readonly #reasons = new Map<number, Set<string>>();
  #omitted = 0;
  readonly #held: HeldCount | undefined;

  constructor(held: HeldCount | undefined) {
    this.#held = held;
  }

  add(page: number, reason: string): void {
    const reasons = this.#reasons.get(page);
    if (reasons?.has(reason) === true) {
      return;
    }
    if (this.#entries.length === MAX_UNREADABLE) {
      this.#omitted++;
      return;
    }
    this.#held?.reserve(UNREADABLE_HELD_BYTES + 2 * reason.length);
    this.#entries.push({ page, reason });
    if (reasons === undefined) {
      this.#reasons.set(page, new Set([reason]));
    } else {
      reasons.add(reason);
    }
  }

  result(): FontInventory['unreadable'] {
    if (this.#omitted > 0) {
      this.#entries.push({
        page: -1,
        reason: `${String(this.#omitted)} further unreadable entries were not kept past the first ${String(MAX_UNREADABLE)}`,
        omitted: this.#omitted,
      });
    }
    return this.#entries;
  }
}

// What an entry counts beside its byte arrays, its key and the text of its problems, with what the call keeps for the font until it returns. Measured on Node 26 over 4,000 fonts, an entry held 818 bytes for a Type 1 font, 1,523 for a Type 0 font and 831 for a Type 3 font, where it counts 1,597, 2,314 and 1,210 with its arrays and problems.
const ENTRY_HELD_BYTES = 768;

// What each problem of an entry counts beside its detail, two bytes for each UTF-16 code unit.
const PROBLEM_HELD_BYTES = 96;

// What an entry of `unreadable` counts beside its reason, with the set entry that finds a repeat.
const UNREADABLE_HELD_BYTES = 256;

// What a page index of an entry's `pages` or `shownOn` counts, an array growing by half its length at most.
const PAGE_INDEX_HELD_BYTES = 16;

// What an entry of the fonts kept for a resource dictionary that pages can share counts, a slot of a set.
const SHARED_FONT_HELD_BYTES = 48;

const encodingArrays = (encoding: FontEncodingSummary): ReadonlyArray<Uint8Array | undefined> => {
  if (encoding.kind === 'named') {
    return [encoding.bytes];
  }
  if (encoding.kind === 'cmap') {
    return [encoding.name];
  }
  return encoding.kind === 'differences' ? [encoding.base] : [];
};

// What an entry counts as it is kept: ENTRY_HELD_BYTES, BYTES_OBJECT_BYTES and its length for each byte array it holds, shared with the document or not, two for each UTF-16 code unit of its key and of the reason its encoding cannot be read, and its problems.
const entryHeldBytes = ({ key, name, subtypeBytes, embedding, descendant, encoding, problems }: FontEntry): number => {
  let bytes = ENTRY_HELD_BYTES + 2 * key.length + (encoding.kind === 'unreadable' ? 2 * encoding.reason.length : 0);
  const fileSubtype = embedding.state === 'embedded' ? embedding.fileSubtype : undefined;
  for (const array of [name, subtypeBytes, fileSubtype, descendant?.registry, descendant?.ordering, ...encodingArrays(encoding)]) {
    bytes += array === undefined ? 0 : BYTES_OBJECT_BYTES + array.length;
  }
  for (const { detail } of problems) {
    bytes += PROBLEM_HELD_BYTES + 2 * detail.length;
  }
  return bytes;
};

/** The counts a call takes what it holds through, under a held-bytes ledger with a bound. */
interface ListingHeld {
  /** The entries and unreadable reasons the call returns. */
  readonly inventory: HeldCount;
  /** The Type 3 glyph procedure being read. */
  readonly procedures: HeldCount;
  readonly interpretation: Pick<InterpretOptions, 'held' | 'kept'>;
}

/** What a walk of resources reached. */
interface WalkedFonts {
  readonly fonts: ReadonlySet<Built>;
  readonly problems: ReadonlyArray<string>;
}

interface Listing {
  readonly document: DocumentInternals;
  readonly fonts: FontCache;
  readonly cache: InheritedCache;
  /** The interpreter limits applied to each page. */
  readonly limits: InterpreterLimits;
  /** The fonts found, by key, in the order the call reached them. Only what an entry reports of a font is kept, so that the font cache can drop its model. */
  readonly found: Map<string, Built>;
  /** What each resource dictionary that pages can share reaches, by `sharedResourcesKey`. */
  readonly shared: Map<string, WalkedFonts>;
  /** Why each page's Resources cannot be used, in the words content interpretation reports it with, by page index. */
  readonly resourcesProblems: Array<string | undefined>;
  readonly problems: UnreadableEntries;
  readonly held: ListingHeld | undefined;
}

// The interpretation warnings that leave pages whose text was not all seen.
const INCOMPLETE: ReadonlySet<InspectWarningCode> = new Set(['content-unreadable', 'content-cycle', 'bad-operands', 'resource-missing']);

// The entry of the font of `key`, built from the model `font` gives when the call first reaches the font.
const reach = (listing: Listing, key: string, font: () => FontModel, pageResources: () => PdfDictionaryEntries | undefined): Built => {
  const known = listing.found.get(key);
  if (known !== undefined) {
    return known;
  }
  const built = buildEntry(listing, font(), pageResources);
  listing.held?.inventory.reserve(entryHeldBytes(built.entry));
  listing.found.set(key, built);
  return built;
};

const addPage = ({ held }: Listing, pages: Array<number>, index: number): void => {
  if (pages.at(-1) !== index) {
    held?.inventory.reserve(PAGE_INDEX_HELD_BYTES);
    pages.push(index);
  }
};

// Records a page that reaches the font or shows text with it, among `pages`; the first time, the glyph procedures of a Type 3 font without Resources are looked at with those of the page too.
const addFontPage = (
  listing: Listing,
  { font, pages }: { font: Built; pages: Array<number> },
  { page, pageResources }: { page: number; pageResources: () => PdfDictionaryEntries | undefined },
): void => {
  if (pages.at(-1) !== page) {
    font.glyphs?.lookWith(pageResources);
  }
  addPage(listing, pages, page);
};

interface PageResources {
  readonly found: Found | undefined;
  readonly dictionary: PdfDictionaryEntries | undefined;
  /** Why the page's Resources cannot be used, in the words content interpretation reports it with. */
  readonly problem: string | undefined;
}

const resourcesOf = ({ document, cache }: Listing, page: PageEntry): PageResources => {
  let found: Found | undefined;
  try {
    found = inherited(document.objects, page, { key: RESOURCES, cache });
    const dictionary = dictionaryOf(document.objects.deref(found?.value));
    const problem = found !== undefined && dictionary === undefined ? 'the Resources of the page is not a dictionary' : undefined;
    return { found, dictionary, problem };
  } catch (error: unknown) {
    if (!unreadable(error)) {
      throw error;
    }
    return { found, dictionary: undefined, problem: `the Resources of the page cannot be read: ${error.message}` };
  }
};

const pageDictionary = (listing: Listing, index: number): PdfDictionaryEntries | undefined => {
  const page = listing.document.pages[index];
  return page === undefined ? undefined : resourcesOf(listing, page).dictionary;
};

// Reaches the fonts that `walk` visits, records `page` as one that reaches them, and reports why others cannot be read; a Type 3 font without Resources takes those that `pageResources` gives. The AcroForm's default resources belong to no page: with `page` undefined none is recorded, and what cannot be read is reported on page -1.
const walkFonts = (
  listing: Listing,
  { page, pageResources }: { page: number | undefined; pageResources: () => PdfDictionaryEntries | undefined },
  walk: (handlers: Pick<ResourceWalk, 'font'>) => ReadonlyArray<UnreadableObject>,
): WalkedFonts => {
  const fonts = new Set<Built>();
  const problems: Array<string> = [];
  const unread = walk({
    font: visit => {
      const key = fontKey(visit.value, visit.owner, visit.name);
      try {
        const font = reach(listing, key, () => listing.fonts.font(visit.value, key), pageResources);
        fonts.add(font);
        if (page !== undefined) {
          addFontPage(listing, { font, pages: font.pages }, { page, pageResources });
        }
      } catch (error: unknown) {
        if (!unreadable(error)) {
          throw error;
        }
        problems.push(`font ${key} cannot be read: ${error.message}`);
      }
    },
  });
  problems.push(...unread.map(object => object.reason));
  for (const problem of problems) {
    listing.problems.add(page ?? -1, problem);
  }
  return { fonts, problems };
};

const walkPage = (listing: Listing, index: number, page: PageEntry): void => {
  const { document, problems } = listing;
  const { found, dictionary, problem } = resourcesOf(listing, page);
  if (problem !== undefined) {
    listing.held?.inventory.reserve(UNREADABLE_HELD_BYTES + 2 * problem.length);
    listing.resourcesProblems[index] = problem;
    problems.add(index, problem);
  }
  const owner = pageResourcesOwner(found, page);
  const target = { page: index, pageResources: (): PdfDictionaryEntries | undefined => dictionary };
  const resources = found?.value;
  const key = sharedResourcesKey(found);
  if (key === undefined) {
    walkFonts(listing, target, handlers => walkResources(document, page, { ...handlers, owner, resources }));
    return;
  }
  walkFonts(listing, target, handlers => walkAnnotationResources(document, page, { ...handlers, owner }));
  // ISO 32000-1:2008, 7.7.3.4: any number of pages can name or inherit one resource dictionary, which reaches the same fonts from each.
  const known = listing.shared.get(key);
  if (known === undefined) {
    const own = walkFonts(listing, target, handlers => walkPageResources(document, { ...handlers, owner, resources }));
    listing.held?.inventory.reserve(own.fonts.size * SHARED_FONT_HELD_BYTES);
    listing.shared.set(key, own);
    return;
  }
  chargeItems(known.fonts.size + known.problems.length);
  for (const { pages } of known.fonts) {
    addPage(listing, pages, index);
  }
  for (const reason of known.problems) {
    problems.add(index, reason);
  }
};

const walkAcroForm = (listing: Listing): void => {
  walkFonts(listing, { page: undefined, pageResources: () => pageDictionary(listing, 0) }, handlers =>
    walkAcroFormResources(listing.document, { ...handlers, resources: undefined }),
  );
};

// Text of the page, of its printable annotations' appearances, and text a Type 3 glyph procedure shows, which paints the glyph.
const showPage = (listing: Listing, index: number): void => {
  const pageResources = (): PdfDictionaryEntries | undefined => pageDictionary(listing, index);
  const shown = (font: FontModel | undefined): void => {
    if (font === undefined) {
      return;
    }
    try {
      const built = reach(listing, font.key, () => font, pageResources);
      addFontPage(listing, { font: built, pages: built.shownOn }, { page: index, pageResources });
    } catch (error: unknown) {
      if (!unreadable(error)) {
        throw error;
      }
      listing.problems.add(index, `font ${font.key} cannot be read: ${error.message}`);
    }
  };
  interpretPage(listing.document, index, {
    fonts: listing.fonts,
    inheritance: listing.cache,
    ...listing.limits,
    ...INSPECTION_KEPT_CONTENT_LIMITS,
    ...listing.held?.interpretation,
    annotations: 'printable',
    text: event => {
      if (event.string.length > 0) {
        shown(event.font);
      }
    },
    paint: (event, font) => {
      if (event.kind === 'text' && event.context.sources.some(source => source.kind === 'type3-glyph')) {
        shown(font);
      }
    },
    warning: ({ code, detail }) => {
      // The resource walk has already reported the page's Resources.
      if (INCOMPLETE.has(code) && detail !== listing.resourcesProblems[index]) {
        listing.problems.add(index, detail);
      }
    },
  });
};

/**
 * Lists every font dictionary the document's pages reach through their resources, and every one the AcroForm's default resources name, one entry per font dictionary object, with its type, embedding, subset tag, encoding, ToUnicode state, the pages that reach it and the pages that show text with it.
 * A font only the AcroForm names has empty `pages`.
 * When it interprets content, each page can hold at most 65,536 colour values in arrays of more than 4 values created by content across its current and saved graphics states in all open streams, with shared arrays counted once. Past that it throws ResourceLimitError `graphics-state-operands`.
 * Damaged fonts and objects never throw: they become problems and unreadable entries. A value that loadDocument did not return, a `shownOn` that is not a boolean, or a `maxOperations`, `maxContentBytes`, `maxProcessedBytes` or `maxHeldBytes` that is not a non-negative safe integer throws InvalidArgumentError; decoded data past the document's limits or `maxProcessedBytes` and content past `maxOperations`, `maxContentBytes` or the interpreter's fixed limits, among them 1,000,000 glyphs shown per page, text inside Type 3 glyph procedures included, throw ResourceLimitError, as does a reservation that `maxHeldBytes`, the document's `LoadOptions.maxHeldBytes` or the bound of a call on the document this one runs inside refuses once the document's caches and the call's fonts have dropped what they keep, which throws ResourceLimitError `max-held-bytes`.
 */
export const listFonts = (document: LoadedDocument, options: ListFontsOptions = {}): FontInventory => listFontsHeld(document, options, undefined);

/**
 * listFonts with `ledger` as the call's held-bytes ledger in place of the one `maxHeldBytes` makes, which it then does not read, so that a test can read what each holder takes and gives back.
 */
export const listFontsHeld = (document: LoadedDocument, options: ListFontsOptions, ledger: HeldBytes | undefined): FontInventory =>
  withCappedDocumentOperation(document, processedBytesCap('listFonts', options), () => {
    const parts = internals(document);
    // A value outside the type, as a caller without type checking can pass, is refused rather than read as true.
    if (options.shownOn !== undefined && typeof options.shownOn !== 'boolean') {
      throw new InvalidArgumentError(`listFonts: shownOn ${shownValue(options.shownOn)} is not a boolean`);
    }
    const limits = interpreterLimits('listFonts', options);
    const maxHeldBytes = heldBytesCap('listFonts', options, parts);
    const held = ledger ?? new HeldBytes(maxHeldBytes === undefined ? undefined : { maxBytes: maxHeldBytes, reason: 'max-held-bytes', call: 'listFonts' });
    const unnest = nestHeld(parts, held);
    try {
      // The holders take through the ledger only while it has a bound, its own or that of a call it runs inside, so that without one they do no counting work and nothing they decide depends on it.
      const holding = held.limited ? held : undefined;
      const release = holding === undefined ? undefined : holdDocument(parts, holding);
      try {
        return listPages(parts, options, limits, holding);
      } finally {
        release?.();
      }
    } finally {
      unnest();
    }
  });

// Walks the resources of every page and, unless `shownOn` is false, its content through one font cache, with the holders taking through `holding` when it is given and giving everything back before it returns or throws.
const listPages = (parts: DocumentInternals, options: ListFontsOptions, limits: InterpreterLimits, holding: HeldBytes | undefined): FontInventory => {
  const fonts = new FontCache(parts, options.cmapProvider, 'whole-call');
  const releaseFonts =
    holding === undefined
      ? undefined
      : fonts.holdIn(
          holding.elastic(
            'The font cache',
            bytes => {
              fonts.dropHeld(bytes);
            },
            'call',
            FONT_CACHE_HELD,
          ),
        );
  const inventory = holding === undefined ? undefined : new TakenCount(holding.account('The font inventory'));
  const listing: Listing = {
    document: parts,
    fonts,
    cache: createInheritedCache(),
    limits,
    found: new Map(),
    shared: new Map(),
    resourcesProblems: [],
    problems: new UnreadableEntries(inventory),
    held:
      holding === undefined || inventory === undefined
        ? undefined
        : {
            inventory,
            procedures: holding.account('The Type 3 glyph procedures'),
            interpretation: {
              held: holding.account('The content interpretation'),
              kept: {
                clips: holding.account('The clipping paths', CLIP_PATHS_HELD),
                content: holding.account('The kept content'),
                fonts: holding.account('The dropped fonts kept', HELD_FONTS_HELD),
              },
            },
          },
  };
  try {
    for (const [index, page] of parts.pages.entries()) {
      walkPage(listing, index, page);
    }
    walkAcroForm(listing);
    if (options.shownOn !== false) {
      for (const index of parts.pages.keys()) {
        showPage(listing, index);
      }
    }
    const built = [...listing.found.values()];
    reportReusedTags(parts, built);
    return { fonts: built.map(({ entry }) => entry).toSorted(order), unreadable: listing.problems.result() };
  } finally {
    releaseFonts?.();
    inventory?.release(inventory.bytes);
  }
};
