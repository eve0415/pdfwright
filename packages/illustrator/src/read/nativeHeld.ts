import type { NativeWork } from './nativeWork.ts';

// What the model keeps, in bytes as measured on V8 and rounded up: an object with its geometry, fill, stroke and place in the model, a line segment, a curve segment, and a spot definition or gradient stop with its place in the maps that compare them, beside its text.
export const OBJECT_BYTES = 768;
export const LINE_BYTES = 144;
export const CURVE_BYTES = 288;
export const SPOT_BYTES = 640;
export const IDENTITY_BYTES = 160;
export const DASH_LENGTH_BYTES = 16;

/** What reading a layer holds, in two parts that are given back at different times. */
export interface LayerHeld {
  readonly work: NativeWork;
  /** What the items read so far hold: an item left out gives back what it added. */
  itemBytes: number;
  /** What the layer's state lines hold: the end of the layer gives it back, except the definitions that kept items use. */
  lineBytes: number;
}

export const holdItem = (held: LayerHeld, bytes: number): void => {
  held.work.hold(bytes);
  held.itemBytes += bytes;
};

// Gives back what the items read since `itemBytes` was `mark` hold, once they are left out.
export const releaseItems = (held: LayerHeld, mark: number): void => {
  held.work.release(held.itemBytes - mark);
  held.itemBytes = mark;
};

export const holdLine = (held: LayerHeld, bytes: number): void => {
  held.work.hold(bytes);
  held.lineBytes += bytes;
};
