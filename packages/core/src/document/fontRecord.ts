import type { EncodedGlyphRun, GlyphCluster } from '../font/embed/glyphRun.ts';
import type { PreparedText } from '../font/embed/textRun.ts';
import type { TrueTypeFont } from '../font/fontFile/parseTrueTypeFont.ts';
import type { PdfObject } from '../object/pdfObject.ts';
import type { LoadedDocument } from './loadDocument.ts';
import type { PdfDocument } from './pdfDocument.ts';

/** A TrueType font embedded in one document by `embedFont`; opaque, like PdfImage, and accepted only by content drawn in that document. */
export interface PdfFont {
  readonly kind: 'PdfFont';
}

/** The six objects of an embedded font, in the order Type 0 font, CIDFont, font descriptor, font program, ToUnicode CMap, CIDToGIDMap, and the subset tag its names carry. */
export interface FontObjects {
  readonly tag: string | undefined;
  readonly objects: readonly [PdfObject, PdfObject, PdfObject, PdfObject, PdfObject, PdfObject];
}

/** An embedded font as a document holds it; the code that writes its objects lives with `embedFont`, so a document that embeds no font never loads it. */
export interface FontRecord {
  /** Whether recorded glyphs require PDF 1.4 replacement text. */
  readonly needsActualText: () => boolean;
  /** Prepares validated glyph clusters without recording their CIDs until commit. */
  readonly prepareGlyphs: (clusters: ReadonlyArray<GlyphCluster>) => EncodedGlyphRun;
  /** Prepares a string's codes and mark positions without recording the CIDs until commit. */
  readonly prepareText: (text: string, placeMarks: boolean) => PreparedText;
  /** The number of distinct units recorded so far, which is also the highest CID. */
  readonly unitCount: () => number;
  /** Forgets every unit recorded after the first `unitCount`, as when the content that recorded them is undone. */
  readonly restore: (unitCount: number) => void;
  /** The font's objects, numbered with `numbers` in the order of FontObjects, with a subset tag no other font holds in `taken`. */
  readonly build: (numbers: readonly [number, number, number, number, number, number], taken: ReadonlySet<string>, fractionDigits: number) => FontObjects;
}

/** The fonts a document embeds: the records behind its handles, the records in embedding order, the handle already issued for each parsed font, and the subset tags a loaded document's own fonts hold. */
export interface FontHost {
  readonly records: WeakMap<PdfFont, FontRecord>;
  readonly fonts: Array<FontRecord>;
  readonly handles: WeakMap<TrueTypeFont, PdfFont>;
  readonly existingTags: Set<string>;
  /** How often content has shown text, and how many draws or groups and appends that showed text have been committed. */
  readonly commits: { uses: number; draws: number; appends: number };
}

/**
 * Runs `run`, content that may show text with the document's fonts, and when it throws, forgets the units every font recorded while it ran, so that content which failed leaves nothing on the fonts it showed.
 * A run that returns and showed text commits: a draw or a group, which nothing undoes, or an append, which an append around it undoes when it fails.
 * When a run fails after content inside it committed text that outlives the failure (a draw or a group, or, unless the failing run is an append, an append), the units stay, since that content may show them.
 */
export const undoUnitsOnFailure = <T>(host: FontHost, kind: 'draw' | 'append', run: () => T): T => {
  const units = host.fonts.map(font => font.unitCount());
  const { uses, draws, appends } = host.commits;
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
    const outlives = host.commits.draws !== draws || (kind === 'draw' && host.commits.appends !== appends);
    if (!outlives) {
      for (const [index, font] of host.fonts.entries()) {
        font.restore(units[index] ?? 0);
      }
    }
    throw error;
  }
};

export const createFontHost = (): FontHost => ({
  records: new WeakMap(),
  fonts: [],
  handles: new WeakMap(),
  existingTags: new Set(),
  commits: { uses: 0, draws: 0, appends: 0 },
});

// Keyed by the document objects createDocument and loadDocument return, as registerInternals keys loaded documents.
const hosts = new WeakMap<PdfDocument | LoadedDocument, FontHost>();

export const registerFontHost = (document: PdfDocument | LoadedDocument, host: FontHost): void => {
  hosts.set(document, host);
};

/** The fonts of a document this library created or loaded, or undefined for any other value. */
export const fontHostOf = (document: PdfDocument | LoadedDocument): FontHost | undefined => hosts.get(document);
