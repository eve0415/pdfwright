import type { IllustratorUnsupportedFeatureReason } from '../error/illustratorUnsupportedFeatureError.ts';

import { IllustratorUnsupportedFeatureError } from '../error/illustratorUnsupportedFeatureError.ts';

import { clippedMessage } from './nativeMessage.ts';

/**
 * A kind of native content that `IllustratorDocument` cannot hold:
 *
 * - `'appearance'`: an object with a named appearance, the `n (name) XW` line written after it, together with the commented-out source art written between the object and that line when the appearance has an effect.
 * - `'emptied-group'`: a group or clipping group all of whose items were left out.
 * - `'filled-clip'`: a clipping group whose clipping path, or every member of whose compound clipping path, also fills, ended with `h W f`.
 * - `'guide'`: a guide, a path ended with `(op) *`.
 * - `'hidden-object'`: an object, group or clipping group after an item-level `1 Xw`, until `0 Xw`.
 * - `'object-transparency'`: an unconfirmed blend code or unsupported transparency operands on an object, group or layer. Painted paths and rasters accept known blend modes, opacity and alpha as shape with zero third and fourth operands.
 * - `'plugin-art'`: plugin art, `(name) a b c XP` after `0 Ae`, with its source art commented out with `%_` as a group and the group of art it draws before it when it is kept with its source art; a clipping group whose clipping path that group holds is left out whole.
 * - `'point-path'`: a path, or a compound path with a member, whose subpath is a single point, a move with no segment.
 * - `'raster-colour'`: a raster in a named process colour, `1 [c m y k /DeviceCMYK (name) /Process] XC`, that the model cannot hold as a tint of one plate.
 * - `'raster-overprint'`: a spot raster drawn with overprint, after `1 O`.
 * - `'raster-transform'`: a raster whose placement has no area, for want of pixels or with its matrix singular as its tokens give it or as the matrix read would be written.
 * - `'text'`: a text object, `/AI11Text :`.
 * - `'unpainted-path'`: a path ended with `n`, `N` or `H` that neither paints nor clips.
 */
export type SkippedNativeKind =
  | 'appearance'
  | 'emptied-group'
  | 'filled-clip'
  | 'guide'
  | 'hidden-object'
  | 'object-transparency'
  | 'plugin-art'
  | 'point-path'
  | 'raster-colour'
  | 'raster-overprint'
  | 'raster-transform'
  | 'text'
  | 'unpainted-path';

/** One kind of native content left out of `IllustratorPdfContents.document`. */
export interface SkippedNativeContent {
  readonly kind: SkippedNativeKind;
  /** How many constructs of this kind were left out; a group or compound path left out counts once, whatever it holds. */
  readonly count: number;
  /** The byte offset in the native data of the first line of the first construct of this kind left out. */
  readonly firstOffset: number;
}

/** What the reader does with native content `IllustratorDocument` cannot hold: `'skip'` leaves it out and reports it, `'refuse'` raises `UnsupportedFeatureError`. */
export type UnsupportedNativeContent = 'refuse' | 'skip';

/** A kind that can be refused; a group is emptied only by content skipped before it, so `'emptied-group'` never is. */
export type RefusedNativeKind = Exclude<SkippedNativeKind, 'emptied-group'>;

const REFUSAL_REASONS = {
  appearance: 'native-appearance',
  'filled-clip': 'native-filled-clip',
  guide: 'native-guide',
  'hidden-object': 'native-hidden-object',
  'object-transparency': 'native-object-transparency',
  'plugin-art': 'native-plugin-art',
  'point-path': 'native-point-path',
  'raster-colour': 'native-raster-colour',
  'raster-overprint': 'native-raster-overprint',
  'raster-transform': 'native-raster-transform',
  text: 'native-text',
  'unpainted-path': 'native-unpainted-path',
} as const satisfies Record<RefusedNativeKind, IllustratorUnsupportedFeatureReason>;

interface Tally {
  readonly count: number;
  readonly firstOffset: number;
}

/** The tally of each kind counted so far. */
type SkipTallies = ReadonlyMap<SkippedNativeKind, Tally>;

/** The per-kind tally of skipped content, which a construct left out whole can roll back to the position before it was read. */
export interface SkipLog {
  /** The position to roll back to, the same object until another construct is counted. */
  readonly mark: () => SkipTallies;
  /** Raises `UnsupportedFeatureError` for content of `kind` at `offset` when the caller refuses such content, and does nothing otherwise. */
  readonly refuse: (kind: RefusedNativeKind, offset: number, description: string) => void;
  /** Counts one construct of `kind` starting at `offset`, after refusing it when the caller refuses such content. */
  readonly skip: (kind: SkippedNativeKind, offset: number, description: string) => void;
  /** Forgets every construct counted since `mark`, because a construct around them is left out whole. */
  readonly rollback: (mark: SkipTallies) => void;
  /** One entry per kind counted, ordered by first offset. */
  readonly report: () => Array<SkippedNativeContent>;
}

/** A log whose size is bounded by the number of kinds, whatever number of constructs it counts. */
export const skipLog = (unsupportedContent: UnsupportedNativeContent): SkipLog => {
  // Replaced rather than changed by each count, so that a position is the tallies it was taken at.
  let tallies: SkipTallies = new Map();
  const refuse = (kind: RefusedNativeKind, offset: number, description: string): void => {
    if (unsupportedContent === 'refuse') {
      throw new IllustratorUnsupportedFeatureError(`${clippedMessage(description)} at native byte ${String(offset)}`, REFUSAL_REASONS[kind]);
    }
  };
  return {
    mark: () => tallies,
    refuse,
    skip: (kind, offset, description) => {
      if (kind !== 'emptied-group') {
        refuse(kind, offset, description);
      }
      const { count, firstOffset } = tallies.get(kind) ?? { count: 0, firstOffset: offset };
      tallies = new Map(tallies).set(kind, { count: count + 1, firstOffset: Math.min(firstOffset, offset) });
    },
    rollback: mark => {
      tallies = mark;
    },
    report: () => [...tallies].map(([kind, { count, firstOffset }]) => ({ kind, count, firstOffset })).toSorted((a, b) => a.firstOffset - b.firstOffset),
  };
};
