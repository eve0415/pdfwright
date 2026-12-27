import type { EditedObjects } from '../document/editedObjects.ts';
import type { HeldCount } from '../error/heldCount.ts';
import type { PdfDirectObject } from '../object/pdfObject.ts';
import type { FontRead } from './boundedFonts.ts';
import type { CMapProvider } from './cmap/cmapProvider.ts';
import type { DirectFontComparisons } from './directFontValues.ts';
import type { FontDropListener } from './fontKeeping.ts';
import type { FontModel } from './fontModel.ts';
import type { FontSource } from './fontValues.ts';
import type { WholeCallCount } from './wholeCallFonts.ts';

import { BoundedFonts } from './boundedFonts.ts';
import { CMapResolver } from './cmap/cmapResolver.ts';
import { WholeCallFonts } from './wholeCallFonts.ts';

/**
 * What a FontCache keeps (see `FontCache`): `least-recently-used` keeps fonts up to MAX_FONT_CACHE_BYTES counted bytes and drops the least recently read first; `whole-call` keeps every font it reads, for a caller that reads the same fonts across the pages of a document, or keeps the models it reads to the end of the call, unless the held-bytes ledger it is held in asks it to drop some (FontCache `holdIn`).
 */
export type FontRetention = 'least-recently-used' | 'whole-call';

/**
 * What a FontCache's loads read beside the glyphs: `all` reads the ToUnicode CMap and the registry-ordering-UCS2 map and reports their problems; `rendering` reads them without reporting the ToUnicode CMap's problems; `glyph-outlines` reads neither, for a caller that reads no text, so that a model's `toUnicodeText` gives undefined, its `toUnicode` is `absent` and no CMap provider is asked for a `-UCS2` map (ISO 32000-1:2008, 9.10.2 and 9.10.3).
 */
export type FontDiagnostics = 'all' | 'rendering' | 'glyph-outlines';

/** The counts of a held-bytes ledger that a `least-recently-used` FontCache takes what it keeps through, each on its own: the W and W2 lookups of composite fonts, the kept models with the records of dropped fonts, and the decoded programs (see `releaseHeld`). */
export interface FontCacheHeld {
  readonly metrics?: HeldCount | undefined;
  readonly kept?: HeldCount | undefined;
  readonly programs?: HeldCount | undefined;
}

// The fonts a FontCache keeps under its retention: BoundedFonts for `least-recently-used`, WholeCallFonts for `whole-call`.
interface FontKeeping {
  font(value: PdfDirectObject, key: string, read: FontRead): FontModel;
  onDrop(listener: FontDropListener): () => void;
  releaseHeld(): void;
  readonly compared: DirectFontComparisons;
}

/**
 * The fonts of one document, read by key (see `fontKey`), with the CMaps they use resolved through one CMapResolver and the caller's provider.
 * Damage in a font becomes a warning on its model, never an exception; decoded streams past the document's `maxDecodedBytes` and CMaps past their entry limit throw ResourceLimitError.
 * Except in the cache `renderPage` makes, each read of a model's warnings charges the running operation one byte for each UTF-16 code unit of the warning each problem it reads of a CMap the font uses gives, an Encoding CMap's prefix included, so that fonts sharing a CMap each pay for its problems.
 *
 * With `least-recently-used` retention (BoundedFonts) the cache keeps models up to MAX_FONT_CACHE_BYTES counted bytes, and at most its largest model more, dropping the least recently read first; a read of a kept font makes it the most recent.
 * With `whole-call` retention (WholeCallFonts) it drops nothing unless the count `holdIn` attached asks it to, so it records no object a model read and reads no font again after an edit except one dropped, and walks no model's dictionaries for a count unless a count is attached.
 * What a model counts, and the bytes it holds for each byte counted, are with the constants of modelBytes.ts.
 *
 * An indirect font is read as the document holds it at the selection, and a direct font as the resources its content stream's scope resolved hold it: the page's, resolved at the start of the call, a form's at its Do, and a Type 3 glyph's from the Type 3 model drawing it.
 * With `least-recently-used` retention, a read after an edit loads the font again, with a new identity, when the edit changed an object its model read or, for a font written directly, its value differs from the one the model was read from; otherwise it gives the kept model.
 *
 * Beside what loading charges, a dropped font read again is charged, first, the count its model had when it was dropped while the cache keeps its record, unless the read is `released` (FontRead), and so is a font read again because an edit changed it.
 * A record the cache forgets is charged as it is forgotten, and its font is then read as a first read is, charged only what loading charges, and takes a new identity.
 * A read after an edit also charges for the edit log it reads and for a comparison past MAX_COMPARED_FONT_STEPS.
 *
 * A font read again while its record is kept shares the identity and identity serial of the model it replaces, the W and W2 lookups that model built and the program it decoded when no edit was made since that model's last check and, for a font written directly in a resource dictionary, none in the call; its glyphs, widths and warnings are then those of the first load, and its next read after an edit made since that changed an object a model of the identity read, or its value for a font written directly, reads it again with a new identity.
 * Otherwise it reads the objects as they are, as every read of an object does, while the CMaps it uses stay as first resolved, and takes a new identity.
 * A font whose record was forgotten shares the lookups and the program of the models of its key while no edit was made in the call.
 * FontModel `identity` and `identitySerial` give when a model's identity and serial change.
 */
export class FontCache {
  private readonly keeping: FontKeeping;
  private readonly whole: WholeCallFonts | undefined;
  /** The comparisons of direct font values the cache has made, counted so that the work, free up to MAX_COMPARED_FONT_STEPS steps each, can be observed. */
  readonly compared: DirectFontComparisons;

  constructor(
    source: FontSource & { readonly objects: EditedObjects },
    provider: CMapProvider | undefined,
    retention: FontRetention,
    diagnostics?: FontDiagnostics,
  );
  /** Only a `least-recently-used` cache is made with counts; a `whole-call` one takes what it keeps through the count `holdIn` attaches. */
  constructor(
    source: FontSource & { readonly objects: EditedObjects },
    provider: CMapProvider | undefined,
    retention: 'least-recently-used',
    diagnostics: FontDiagnostics,
    held: FontCacheHeld,
  );
  constructor(
    source: FontSource & { readonly objects: EditedObjects },
    provider: CMapProvider | undefined,
    retention: FontRetention,
    diagnostics: FontDiagnostics = 'all',
    held: FontCacheHeld = {},
  ) {
    const cmaps = new CMapResolver(source, provider);
    this.whole = retention === 'whole-call' ? new WholeCallFonts(source, cmaps, diagnostics) : undefined;
    this.keeping = this.whole ?? new BoundedFonts(source, cmaps, diagnostics, held);
    this.compared = this.keeping.compared;
  }

  /**
   * With `whole-call` retention, takes what each font loaded from now on counts, its W and W2 lookups included, through `count`, an elastic count of the call's held-bytes ledger, until the function returned is called, which gives it back; with `least-recently-used` retention, which takes through the counts the cache was made with, it takes nothing.
   * A model is taken at its load and as it grows, making the count's other elastic holders drop what they keep for it and then, past what they can give back, dropping the models read least recently, other than that one; a model that does not fit alone is refused and not kept. The ledger asks the cache to drop models for another holder through `dropHeld`. A model dropped is charged its count to the running operation as it is dropped, then emptied of what it kept for reuse, given to the drop listeners, and read again, charged what loading charges, at its next read.
   */
  holdIn(count: WholeCallCount): () => void {
    return this.whole?.holdIn(count) ?? (() => undefined);
  }

  /** With `whole-call` retention, drops the models read least recently until the count `holdIn` attached holds `bytes` fewer, as it counts them, or none, as `holdIn` says a drop goes. */
  dropHeld(bytes: number): void {
    this.whole?.dropHeld(bytes);
  }

  /**
   * Gives back what the cache took through the counts it was made with (FontCacheHeld `metrics`, `kept` and `programs`), which its maker calls when the call ends.
   * With `least-recently-used` retention it takes, for each successful load of a composite font that builds its W and W2 lookups, the bytes cidMetrics takes for them (ISO 32000-1:2008, 9.7.4.3), and keeps them taken until this is called, since a lookup the cache keeps for the font's identity, or one a dropped model the content still draws with holds, stays held for the call. While a load decodes a CIDToGIDMap stream it takes each buffer the decode writes before it is allocated, and keeps the decoded map taken until the cache takes the model's count, which includes the map, in its place; a load that fails gives back what it took. While a model reads a Type 3 glyph procedure for its summary, it takes the decoded data and what reading it holds, until the procedure is read, through the same count as the lookups. Through `kept` it takes what the kept models and the records of dropped fonts count, once a load or a model's growth has added to them and the models past MAX_FONT_CACHE_BYTES are dropped, so a load is counted once read, since what a load holds is known only as it reads. Through `programs` it takes each embedded TrueType program it decodes as it decodes, each buffer the decode writes before it is allocated, and keeps the decoded program taken until this is called, since its store of embedded tables keeps the program for the call. With `whole-call` retention it gives back what it took through the count `holdIn` attached.
   */
  releaseHeld(): void {
    this.keeping.releaseHeld();
  }

  /** Calls `listener` with each model the cache drops, and the bytes the model counted then, until the function returned is called. */
  onDrop(listener: FontDropListener): () => void {
    return this.keeping.onDrop(listener);
  }

  /** The model of the font `value` gives, kept under `key` (see `fontKey`). */
  font(value: PdfDirectObject, key: string, read: FontRead = 'selection'): FontModel {
    return this.keeping.font(value, key, read);
  }
}
