import type { EncodedGlyphRun, GlyphCluster } from '../font/embed/glyphRun.ts';
import type { PreparedText } from '../font/embed/textRun.ts';
import type { VerticalSelections } from '../font/embed/verticalText.ts';
import type { MissingGlyph } from '../font/fontFile/horizontalRun.ts';
import type { OpenTypeFont } from '../font/fontFile/parseOpenTypeFont.ts';
import type { PdfObject } from '../object/pdfObject.ts';
import type { LoadedDocument } from './loadDocument.ts';
import type { PdfDocument } from './pdfDocument.ts';

/** A font embedded in one document by `embedFont`; opaque, like PdfImage, and accepted only by content drawn in that document. */
export interface PdfFont {
  readonly kind: 'PdfFont';
}

/** The writing mode of a font handle: horizontal with Identity-H, or vertical with Identity-V (ISO 32000-1:2008, 9.7.5.2, Table 118). */
export type WritingMode = 'horizontal' | 'vertical';

/**
 * The object numbers of an embedded font: `first` starts the block of `objectCount` objects whose first holds the Type 0 font of the writing mode numbered first and whose others hold the objects both modes share, and each written mode's Type 0 font is at its number, one of them `first` and the other a single object outside the block.
 * Replaced, never changed, when a writing mode is added, so that a copy of a map of them restores the numbers it held.
 */
export interface FontNumbers {
  readonly first: number;
  readonly horizontal: number | undefined;
  readonly vertical: number | undefined;
}

/** The objects of an embedded font: its block in number order from `first`, starting with a Type 0 font, the other writing mode's Type 0 font at its own number when both are written, and the subset tag its names carry. */
export interface FontObjects {
  readonly tag: string | undefined;
  readonly objects: readonly [PdfObject, ...Array<PdfObject>];
  readonly second: { readonly number: number; readonly value: PdfObject } | undefined;
}

/** An embedded font as a document holds it, shared by its handles of both writing modes; the code that writes its objects lives with `embedFont`, so a document that embeds no font never loads it. */
export interface FontRecord {
  /** The number of objects in the font's block, the first Type 0 font included. */
  readonly objectCount: number;
  /** Whether recorded glyphs require PDF 1.4 replacement text. */
  readonly needsActualText: () => boolean;
  /** The number of distinct units recorded so far, which is also the highest CID. */
  readonly unitCount: () => number;
  /** Forgets every unit recorded after the first `unitCount`, as when the content that recorded them is undone. */
  readonly restore: (unitCount: number) => void;
  /** Builds the objects at `numbers`, a Type 0 font for each writing mode they number, with a subset tag no other font holds in `taken`. */
  readonly build: (numbers: FontNumbers, taken: ReadonlySet<string>, fractionDigits: number) => FontObjects;
}

/** The font behind one handle: a font record and the writing mode its Type 0 font shows text in. Both handles of a font record their codes in the font's one record, so they share its CIDs and limits. */
export interface FontFace {
  readonly font: FontRecord;
  readonly writingMode: WritingMode;
  /** Prepares validated glyph clusters without recording their CIDs until commit. */
  readonly prepareGlyphs: (clusters: ReadonlyArray<GlyphCluster>) => EncodedGlyphRun;
  /** Prepares a string's codes and mark positions without recording the CIDs until commit. */
  readonly prepareText: (text: string, placeMarks: boolean, missingGlyph: MissingGlyph) => PreparedText;
}

/**
 * Numbers the Type 0 fonts the faces drawn need and do not have yet, `reserve` giving the first of `count` new object numbers.
 * A font's block is reserved once, in the order of its first face, its first object for the Type 0 font of its horizontal handle when the faces hold that, else of its vertical one; a Type 0 font of the other writing mode, drawn then or later, is one object reserved after the blocks. A font's CIDFont and program are never reserved twice.
 */
export const numberFonts = (
  numbers: Map<FontRecord, FontNumbers>,
  faces: ReadonlyArray<Pick<FontFace, 'font' | 'writingMode'>>,
  reserve: (count: number) => number,
): void => {
  const horizontal = new Set<FontRecord>();
  for (const face of faces) {
    if (face.writingMode === 'horizontal') {
      horizontal.add(face.font);
    }
  }
  for (const { font } of faces) {
    if (!numbers.has(font)) {
      const first = reserve(font.objectCount);
      numbers.set(font, horizontal.has(font) ? { first, horizontal: first, vertical: undefined } : { first, horizontal: undefined, vertical: first });
    }
  }
  for (const face of faces) {
    const own = numbers.get(face.font);
    if (own !== undefined && own[face.writingMode] === undefined) {
      numbers.set(face.font, { ...own, [face.writingMode]: reserve(1) });
    }
  }
};

/** The handles issued for one parsed font in a document, at most one per writing mode, and the language system of the vertical one. */
export interface FontHandles {
  readonly record: FontRecord;
  /** Makes the face of a handle: a vertical one applies `selections`, the font's vertical alternates by script tag. */
  readonly face: (writingMode: WritingMode, selections: VerticalSelections | undefined) => FontFace;
  horizontal: PdfFont | undefined;
  vertical: { readonly handle: PdfFont; readonly language: string | undefined } | undefined;
}

/** The fonts a document embeds: the face behind each handle, the records in embedding order, the handles already issued for each parsed font, and the subset tags a loaded document's own fonts hold. */
export interface FontHost {
  readonly records: WeakMap<PdfFont, FontFace>;
  readonly fonts: Array<FontRecord>;
  readonly handles: WeakMap<OpenTypeFont, FontHandles>;
  readonly existingTags: Set<string>;
  /** How often content has named or shown a font, and how many draws or groups and appends that did have been committed. */
  readonly commits: FontCommits;
}

/** The counts undoUnitsOnFailure decides by, and the runs in progress, each inside the one before, with how often the content of each has named or shown a font. */
export interface FontCommits {
  uses: number;
  draws: number;
  appends: number;
  readonly runs: Array<{ uses: number }>;
}

/**
 * Runs `run`, content that may name and show the document's fonts, and when it throws, forgets the units every font recorded while it ran, so that content which failed leaves nothing on the fonts it showed, and calls `undone`.
 * A run that returns and named or showed a font commits: a draw or a group, which nothing undoes, or an append, which an append around it undoes when it fails.
 * When a run fails after content that outlives the failure named or showed a font during it, the units stay, since that content may show them, and `undone` is not called. Such content is what a draw or a group committed, or, unless the failing run is an append, an append, and that of a run around the failing one, which can be drawn on while the failing one runs and goes on after it.
 */
export const undoUnitsOnFailure = <T>(host: FontHost, kind: 'draw' | 'append', run: () => T, undone?: () => void): T => {
  const units = host.fonts.map(font => font.unitCount());
  const { uses, draws, appends, runs } = host.commits;
  const around = runs.map(outer => ({ outer, uses: outer.uses }));
  runs.push({ uses: 0 });
  try {
    const result = run();
    if (host.commits.uses !== uses) {
      if (kind === 'append') {
        host.commits.appends++;
      } else {
        host.commits.draws++;
      }
    }
    return result;
  } catch (error: unknown) {
    const outlives =
      host.commits.draws !== draws || (kind === 'draw' && host.commits.appends !== appends) || around.some(({ outer, uses: before }) => outer.uses !== before);
    if (!outlives) {
      for (const [index, font] of host.fonts.entries()) {
        font.restore(units[index] ?? 0);
      }
      undone?.();
    }
    throw error;
  } finally {
    runs.pop();
  }
};

export const createFontHost = (): FontHost => ({
  records: new WeakMap(),
  fonts: [],
  handles: new WeakMap(),
  existingTags: new Set(),
  commits: { uses: 0, draws: 0, appends: 0, runs: [] },
});

// Keyed by the document objects createDocument and loadDocument return, as registerInternals keys loaded documents.
const hosts = new WeakMap<PdfDocument | LoadedDocument, FontHost>();

export const registerFontHost = (document: PdfDocument | LoadedDocument, host: FontHost): void => {
  hosts.set(document, host);
};

/** The fonts of a document this library created or loaded, or undefined for any other value. */
export const fontHostOf = (document: PdfDocument | LoadedDocument): FontHost | undefined => hosts.get(document);
