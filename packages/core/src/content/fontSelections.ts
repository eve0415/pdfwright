import type { HeldCount, HeldMultiplier } from '../error/heldCount.ts';
import type { FontModel } from '../font/fontModel.ts';
import type { PdfReference } from '../object/pdfObject.ts';

import { HeldMirror } from '../error/heldCount.ts';

/** The counted bytes of dropped font models that graphics states still select, which a page interpretation keeps drawable: 16 MiB, the bound of the font cache itself. */
export const MAX_HELD_FONT_BYTES: number = 16 * 1024 * 1024;

/** What a held-bytes ledger with a bound of its own counts the reserve of dropped fonts at: 1.03 times what it takes, the 16.5 MiB the dropped models graphics states keep were measured to hold at MAX_HELD_FONT_BYTES counted (docs/rendering.md, Memory). */
export const HELD_FONTS_HELD: HeldMultiplier = { numerator: 103, denominator: 100 };

/**
 * A font as graphics states selected it: what the states read of it without its model, and the model while the font cache or the reserve of `FontSelections` keeps it.
 * One selection is made for each model, so every state that selects a model shares its selection.
 */
export interface FontSelection {
  readonly key: string;
  /** The font's reference, for a font that is an indirect object; undefined for a font written directly in a resource dictionary or a Font array. */
  readonly reference: PdfReference | undefined;
  /** The identity of the model the selection was made from. */
  readonly identity: object;
  /** Whether the font is a Type 3 font, and its writing mode, as the model last read for the selection gives them: a font read again after an edit can differ. */
  isType3: boolean;
  writingMode: 0 | 1;
  /** The model, until the reserve releases it; a released selection reads its font again at its next use. */
  model: FontModel | undefined;
  /** What draws in the selection can be told apart by: the identity of the model it was made from, and a new object each time the reserve releases it, since a released selection reads its font again and an edit made since can change what that gives. */
  drawnAs: object;
  /** The processed bytes the Tf or gs that made the selection charged finding and reading its font. */
  readonly charged: number;
  /** Whether the font was read again since the reserve first released the selection: the first such read repeats the reads of the Tf or gs that made the selection, and is charged only past `charged`, without the count the font cache charges a dropped font read again; each later one is charged in full, since a read again is itself a load that can push the font of another selection out. */
  readAgain: boolean;
  /** The graphics state slots holding the selection: the current state, each state q saved and each stream's initial state, in every stream being interpreted. */
  holders: number;
}

// Releases a selection's model: its next use reads the font again.
const releaseModel = (selection: FontSelection): void => {
  selection.model = undefined;
  selection.drawnAs = {};
};

/**
 * The selections of one page interpretation and the reserve of dropped models they keep.
 * A model the font cache drops while a state holds its selection enters the reserve, which keeps at most MAX_HELD_FONT_BYTES counted bytes, releasing the oldest dropped first, and always the newest; a selection that no state holds any longer leaves the reserve, which releases its model. A model dropped while no state holds it is not kept.
 * With `held`, the reserve takes through it what it counts once a model has entered and the oldest past its bound are released, the model being held already, and gives back what it releases, and everything at `releaseHeld`.
 */
export class FontSelections {
  private readonly selections = new WeakMap<FontModel, FontSelection>();
  // The selections whose models the cache dropped, in the order it dropped them, oldest first, with their counted bytes.
  private readonly reserve = new Map<FontSelection, number>();
  private reserved = 0;
  private readonly held: HeldMirror;

  constructor(held?: HeldCount) {
    this.held = new HeldMirror(held);
  }

  /** Gives back what the reserve took through `held`, when the interpretation ends. */
  releaseHeld(): void {
    this.held.to(0);
  }

  /** The counted bytes of the models the reserve keeps. */
  get reservedBytes(): number {
    return this.reserved;
  }

  /** The selection of a model the font cache gave, made by a Tf or gs that charged `charged` processed bytes finding and reading the font when the model has none yet. */
  of(model: FontModel, charged: number): FontSelection {
    const known = this.selections.get(model);
    if (known !== undefined) {
      return known;
    }
    const selection: FontSelection = {
      key: model.key,
      reference: model.reference,
      identity: model.identity,
      isType3: model.type3 !== undefined,
      writingMode: model.writingMode,
      model,
      drawnAs: model.identity,
      charged,
      readAgain: false,
      holders: 0,
    };
    this.selections.set(model, selection);
    return selection;
  }

  /** Counts one more graphics state slot holding `selection`. */
  addHolder(selection: FontSelection | undefined): void {
    if (selection !== undefined) {
      selection.holders++;
    }
  }

  /** Counts one fewer graphics state slot holding `selection`; once none holds it, the reserve releases the model it keeps for it. */
  removeHolder(selection: FontSelection | undefined): void {
    if (selection === undefined) {
      return;
    }
    selection.holders--;
    if (selection.holders === 0) {
      const bytes = this.reserve.get(selection);
      if (bytes !== undefined) {
        this.reserve.delete(selection);
        this.reserved -= bytes;
        this.held.to(this.reserved);
        releaseModel(selection);
      }
    }
  }

  /** Called with each model the font cache drops and the bytes it counted. */
  dropped(model: FontModel, bytes: number): void {
    const selection = this.selections.get(model);
    if (selection?.model !== model) {
      return;
    }
    if (selection.holders === 0) {
      releaseModel(selection);
      return;
    }
    this.reserve.set(selection, bytes);
    this.reserved += bytes;
    for (const [oldest, counted] of this.reserve) {
      if (this.reserved <= MAX_HELD_FONT_BYTES || this.reserve.size === 1) {
        break;
      }
      this.reserve.delete(oldest);
      this.reserved -= counted;
      releaseModel(oldest);
    }
    this.held.to(this.reserved);
  }

  /** Gives a released selection `model` as its model again, when `model` is the font the selection was made from, read again with no edit since, and no other selection has it. */
  rebind(selection: FontSelection, model: FontModel): void {
    if (selection.model === undefined && model.identity === selection.identity && !this.selections.has(model)) {
      selection.model = model;
      this.selections.set(model, selection);
    }
  }
}
