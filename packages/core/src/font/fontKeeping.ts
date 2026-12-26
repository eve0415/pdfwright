import type { EditedObjects } from '../document/editedObjects.ts';
import type { CMapResolver } from './cmap/cmapResolver.ts';
import type { FontDiagnostics } from './fontCache.ts';
import type { FontModel } from './fontModel.ts';
import type { LoadContext, Residency } from './loadContext.ts';

// What the two keepings of a FontCache, BoundedFonts and WholeCallFonts, do alike.

/** A function a FontCache calls with each model it drops and the bytes the model counted then. */
export type FontDropListener = (model: FontModel, bytes: number) => void;

/** The part of a LoadContext that every load of one FontCache shares. */
export type SharedLoadContext = Pick<
  LoadContext,
  'cmaps' | 'includeToUnicodeWarnings' | 'unicodeMaps' | 'chargesCMapProblems' | 'sharesName' | 'tables' | 'origins'
>;

/** The shared part of the loads of a cache of `diagnostics` over `objects`, with stores of its own for the embedded tables and the marks of fonts as written. */
export const sharedLoadContext = (objects: EditedObjects, cmaps: CMapResolver, diagnostics: FontDiagnostics): SharedLoadContext => ({
  cmaps,
  includeToUnicodeWarnings: diagnostics === 'all',
  unicodeMaps: diagnostics === 'glyph-outlines' ? 'skip' : 'read',
  chargesCMapProblems: diagnostics === 'all',
  sharesName: objects.sharesName,
  tables: new Map(),
  origins: new WeakMap(),
});

/** The listeners a cache tells of each model it drops. */
export class DropListeners {
  private readonly listeners = new Set<FontDropListener>();

  /** Calls `listener` with each model dropped from now on, and the bytes it counted then, until the function returned is called. */
  add(listener: FontDropListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Empties what a dropped model kept for reuse and tells the listeners of it. */
  drop(model: FontModel, bytes: number, residency: Residency): void {
    residency.kept = false;
    for (const empty of residency.onDrop) {
      empty();
    }
    for (const listener of this.listeners) {
      listener(model, bytes);
    }
  }
}
