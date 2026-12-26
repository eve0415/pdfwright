import type { DashPattern, FillRule, Item, LineCap, LineJoin, ObjectTransparency, Paint, ProcessSwatch, SpotColor } from '../model/illustratorDocument.ts';
import type { GradientLibrary, GradientRead } from './nativeGradients.ts';
import type { LayerHeld } from './nativeHeld.ts';
import type { LineRecord } from './nativeOutline.ts';
import type { RegistrationNames } from './nativeRegistration.ts';
import type { NativeWork } from './nativeWork.ts';

import { DASH_LENGTH_BYTES, IDENTITY_BYTES, SPOT_BYTES, holdLine } from './nativeHeld.ts';
import { unsupported } from './nativeUnsupported.ts';

/** A paint or transparency line as read, with an identity that every line of an equal value shares, so that state compares without comparing colorant names. */
interface Tagged<T> {
  readonly value: T;
  readonly id: number;
}

export type Transparency =
  | { readonly kind: 'neutral' }
  | { readonly kind: 'object'; readonly transparency: ObjectTransparency }
  | { readonly kind: 'other'; readonly line: string };

/** The paint, stroke and transparency state a painting operator uses. Each value is unset at the start of a layer, and an operator that uses an unset value is refused. */
interface GraphicState {
  fill: Tagged<Paint> | undefined;
  stroke: Tagged<Paint> | undefined;
  overprintFill: boolean | undefined;
  overprintStroke: boolean | undefined;
  strokeWidth: number | undefined;
  cap: LineCap | undefined;
  join: LineJoin | undefined;
  miterLimit: number | undefined;
  dash: Tagged<DashPattern> | undefined;
  transparency: Tagged<Transparency> | undefined;
}

type GraphicKey = keyof GraphicState;

const GRAPHIC_KEYS = [
  'fill',
  'stroke',
  'overprintFill',
  'overprintStroke',
  'strokeWidth',
  'cap',
  'join',
  'miterLimit',
  'dash',
  'transparency',
] as const satisfies Array<GraphicKey>;

/** The offset of the line that defines a colour, and what a kept item that uses the colour holds of it. */
interface Definition {
  readonly offset: number;
  readonly bytes: number;
}

/**
 * The state one layer's native lines set. Groups and compound paths keep the state last set by their items. A clipping group's `Q` keeps the last fill rule and can leave other values ambiguous when the state at `q` differs. The neutral transparency first set inside a clipping group stays in effect when there was no earlier transparency to restore. Each layer starts with its own unset state.
 */
export interface LayerState extends LayerHeld {
  readonly graphic: GraphicState;
  lock: boolean;
  /** Set by an item-level `1 Xw` and cleared by `0 Xw`: an object that starts while it is set, or a path that has it set between its anchor count and its first point, is hidden. */
  hidden: boolean;
  /** Whether the end of the object read last was followed by a state line other than an art dictionary that belongs to no object. */
  loose: boolean;
  /** Whether the object read last ended with a named appearance. */
  named: boolean;
  fillRule: FillRule | undefined;
  /** The graphic state at each open `q` and the values ambiguous there, innermost last. */
  readonly saved: Array<{ readonly graphic: GraphicState; readonly ambiguous: ReadonlySet<GraphicKey> }>;
  readonly ambiguous: Set<GraphicKey>;
  /** The identity given to each paint and transparency line text. */
  readonly identities: Map<string, number>;
  /** The dash pattern read first with each text, which every path stroked with an equal one shares. */
  readonly dashes: Map<string, Tagged<DashPattern>>;
  /** Spot paint definitions, in native line order, with each gradient a path uses standing for the spots of its stops. */
  readonly spots: Map<SpotColor | GradientRead, Definition>;
  /** The raster declarations of the process swatches rasters tint. */
  readonly swatches: Map<ProcessSwatch, Definition>;
  /** The registration name and the names it shares, for the whole native copy. */
  readonly registration: RegistrationNames;
  /** The setup section's gradient definitions, for the whole native copy. */
  readonly gradients: GradientLibrary;
  /** The transparency line other than the neutral one that set the transparency in effect when no object has used it yet. */
  unusedTransparency: LineRecord | undefined;
  /** A clipping group with opacity adds an ordinary group to the model, so the layer needs a second depth check. */
  wrapsClip: boolean;
  /** The native opening offset of each group kept in the layer. */
  readonly groupOffsets: WeakMap<Item<Uint8Array>, number>;
}

export const initialLayerState = (lock: boolean, registration: RegistrationNames, gradients: GradientLibrary, work: NativeWork): LayerState => ({
  graphic: {
    fill: undefined,
    stroke: undefined,
    overprintFill: undefined,
    overprintStroke: undefined,
    strokeWidth: undefined,
    cap: undefined,
    join: undefined,
    miterLimit: undefined,
    dash: undefined,
    transparency: undefined,
  },
  lock,
  hidden: false,
  loose: false,
  named: false,
  fillRule: undefined,
  saved: [],
  ambiguous: new Set(),
  identities: new Map(),
  dashes: new Map(),
  spots: new Map(),
  swatches: new Map(),
  registration,
  gradients,
  unusedTransparency: undefined,
  wrapsClip: false,
  groupOffsets: new WeakMap(),
  work,
  itemBytes: 0,
  lineBytes: 0,
});

export const tagged = <T>(state: LayerState, text: string, value: T): Tagged<T> => {
  const known = state.identities.get(text);
  const id = known ?? state.identities.size;
  if (known === undefined) {
    holdLine(state, IDENTITY_BYTES + 2 * text.length);
    state.identities.set(text, id);
  }
  return { value, id };
};

// Paths under equal dash lines share one pattern, so that an array of many lengths is kept once.
export const taggedDash = (state: LayerState, dash: DashPattern): Tagged<DashPattern> => {
  const text = JSON.stringify(dash);
  const known = state.dashes.get(text);
  if (known !== undefined) {
    return known;
  }
  holdLine(state, IDENTITY_BYTES + 2 * text.length + DASH_LENGTH_BYTES * dash.array.length);
  const first = { value: dash, id: state.dashes.size };
  state.dashes.set(text, first);
  return first;
};

export const colorDefinition = (state: LayerState, { text, offset }: LineRecord): Definition => {
  const bytes = SPOT_BYTES + 4 * text.length;
  holdLine(state, bytes);
  return { offset, bytes };
};

export const setGraphic = <K extends GraphicKey>(state: LayerState, key: K, value: GraphicState[K]): void => {
  state.graphic[key] = value;
  state.ambiguous.delete(key);
};

// A value that compares in constant time: the identity of a paint, dash or transparency line, or the value itself.
export const identityOf = (graphic: GraphicState, key: GraphicKey): number | string | boolean | undefined => {
  const value = graphic[key];
  return typeof value === 'object' ? value.id : value;
};

export const closeClipState = (state: LayerState): void => {
  const saved = state.saved.pop();
  if (saved === undefined) {
    return;
  }
  // A value ambiguous at q stays ambiguous, since Q may restore it.
  for (const key of GRAPHIC_KEYS) {
    // The first neutral Xy can be shared by later clipping groups: the page paints their objects with full alpha and Normal blending.
    const firstNeutral = key === 'transparency' && saved.graphic.transparency === undefined && state.graphic.transparency?.value.kind === 'neutral';
    if (saved.ambiguous.has(key) || (!firstNeutral && identityOf(saved.graphic, key) !== identityOf(state.graphic, key))) {
      state.ambiguous.add(key);
    }
  }
};

// The value a painting operator uses, refused when it is unset or ambiguous.
export const used = <K extends GraphicKey>(state: LayerState, key: K, offset: number): NonNullable<GraphicState[K]> => {
  const value = state.graphic[key];
  if (key === 'transparency') {
    state.unusedTransparency = undefined;
  }
  if (state.ambiguous.has(key)) {
    throw unsupported(`native ${key} state was last set inside a clipping group that has ended`, offset);
  }
  if (value === undefined) {
    throw unsupported(`native ${key} state is not set in its layer`, offset);
  }
  return value;
};

export const usedFillRule = (state: LayerState, offset: number): FillRule => {
  if (state.fillRule === undefined) {
    throw unsupported('native fill rule is not set in its layer', offset);
  }
  return state.fillRule;
};
