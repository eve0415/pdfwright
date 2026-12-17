import type { EditedObjects } from '../document/editedObjects.ts';
import type { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import type { PdfDirectObject } from '../object/pdfObject.ts';
import type { CMapResolver } from './cmap/cmapResolver.ts';
import type { DirectFontComparisons } from './directFontValues.ts';
import type { FontModel } from './fontModel.ts';
import type { FontSource } from './fontValues.ts';
import type { StoredTables } from './loadFont.ts';

import { instanceKey } from './drawFont.ts';
import { loadFont } from './loadFont.ts';

// What a model reports to `held`, which a whole-call cache does not count, and what stops a drop listener, which it never calls.
const nothing = (): void => undefined;

/** The fonts of a `whole-call` FontCache: every font it reads, kept to the end of the call, read once for each key (see `FontCache`). */
export class WholeCallFonts {
  private readonly source: FontSource & { readonly objects: EditedObjects };
  private readonly cmaps: CMapResolver;
  private readonly includeToUnicodeWarnings: boolean;
  private readonly fonts = new Map<string, FontModel>();
  // The embedded tables of each font, by key.
  private readonly tables = new Map<string, StoredTables>();
  // The mark the models of each font dictionary written with a direct W or W2 array in its descendant share (FontModel `written`).
  private readonly origins = new WeakMap<PdfDictionaryEntries, object>();
  /** No comparison: a whole-call cache reads no font again. */
  readonly compared: DirectFontComparisons = { comparisons: 0, steps: 0 };

  constructor(source: FontSource & { readonly objects: EditedObjects }, cmaps: CMapResolver, includeToUnicodeWarnings: boolean) {
    this.source = source;
    this.cmaps = cmaps;
    this.includeToUnicodeWarnings = includeToUnicodeWarnings;
  }

  /** A whole-call cache drops no model, so it calls no listener. */
  onDrop(): () => void {
    return nothing;
  }

  /** A whole-call cache takes nothing through a HeldCount, so it gives nothing back. */
  releaseHeld(): void {
    nothing();
  }

  font(value: PdfDirectObject, key: string): FontModel {
    const kept = this.fonts.get(key);
    if (kept !== undefined) {
      return kept;
    }
    const identity = {};
    const model = loadFont(
      {
        source: this.source,
        cmaps: this.cmaps,
        warnings: [],
        includeToUnicodeWarnings: this.includeToUnicodeWarnings,
        chargesCMapProblems: this.includeToUnicodeWarnings,
        held: nothing,
        counts: false,
        compares: false,
        sharesName: this.source.objects.sharesName,
        sharedByEdits: [],
        residency: { kept: true, onDrop: [] },
        tables: this.tables,
        tablesKey: instanceKey({ key, identitySerial: 0 }),
        identity,
        origins: this.origins,
        metrics: { kept: undefined, built: undefined },
        metricsHeld: undefined,
        programsHeld: undefined,
        recording: undefined,
      },
      value,
      { key, identity, identitySerial: 0, reads: undefined, loadRevision: this.source.objects.objectRevision },
    );
    this.fonts.set(key, model);
    return model;
  }
}
