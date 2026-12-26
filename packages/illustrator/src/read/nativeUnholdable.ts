import type { RefusedNativeKind } from './skippedNativeContent.ts';

/** A construct the model cannot hold and, for a path, the drawing signature a compound path compares across its members. */
export interface Unholdable {
  readonly skip: RefusedNativeKind;
  readonly description: string;
  readonly signature?: string;
}

export const HIDDEN: Unholdable = { skip: 'hidden-object', description: 'hidden native object' };
