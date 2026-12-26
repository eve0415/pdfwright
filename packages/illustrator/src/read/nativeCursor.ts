import type { LayerSpan, LineRecord } from './nativeOutline.ts';
import type { NativeRecord, RasterPlanes } from './nativeTokenizer.ts';
import type { NativeWork } from './nativeWork.ts';

import { NativeScanner } from './nativeTokenizer.ts';
import { unsupported } from './nativeUnsupported.ts';

export interface Cursor {
  peek: () => NativeRecord | undefined;
  /** The record `ahead` records past the next one, for a look-ahead of a fixed few. */
  peekAhead: (ahead: number) => NativeRecord | undefined;
  /** The next record, which must be a line, and the lines after it up to the first record that is not one, read again as they are asked for and not kept. */
  linesAhead: () => Generator<LineRecord, void, undefined>;
  takeRecord: () => LineRecord;
  takeLine: () => string;
  takeData: () => RasterPlanes;
  done: () => boolean;
  /** Byte offset of the next record, or of the last record once every record is taken. */
  at: () => number;
  /** Converts a native x coordinate to the model's, undoing the first artboard's shift from the native origin. */
  modelX: (nativeX: number, offset: number) => number;
  /** Converts a native y coordinate to the model's, undoing the first artboard's shift from the native origin. */
  modelY: (nativeY: number, offset: number) => number;
  /** The first artboard's lower-left corner in native coordinates, which a model coordinate is measured from. */
  readonly corner: readonly [x: number, y: number];
  readonly work: NativeWork;
}

/** The native data and the count of what reading it does. */
export interface NativeSource {
  readonly native: Uint8Array;
  readonly work: NativeWork;
}

export type ModelAxes = Pick<Cursor, 'modelX' | 'modelY' | 'corner'>;

// The charge of parsing one line of artwork, beside that of finding it: a line of a few numbers costs about as much as inflating a hundred bytes.
export const LAYER_LINE_WEIGHT = 112;

// Holds the next record and the few looked at past it, and no more, so that a layer of any number of lines is read in the same memory.
export const cursorFrom = ({ native, work }: NativeSource, { start, end }: LayerSpan, { modelX, modelY, corner }: ModelAxes): Cursor => {
  const scanner = new NativeScanner(native, work, start, end);
  const next: Array<NativeRecord> = [];
  let last = start;
  const peekAhead = (ahead: number): NativeRecord | undefined => {
    while (next.length <= ahead) {
      const record = scanner.next();
      if (record === undefined) {
        return undefined;
      }
      work.charge(LAYER_LINE_WEIGHT);
      next.push(record);
    }
    return next[ahead];
  };
  const at = (): number => peekAhead(0)?.offset ?? last;
  const take = (): NativeRecord | undefined => {
    last = at();
    return next.shift();
  };
  const takeRecord = (): LineRecord => {
    const record = take();
    if (record?.kind !== 'line') {
      throw unsupported('expected a native text line', last);
    }
    return record;
  };
  return {
    peek: () => peekAhead(0),
    peekAhead,
    *linesAhead() {
      if (peekAhead(0)?.kind !== 'line') {
        return;
      }
      const ahead = new NativeScanner(native, work, at(), end);
      for (let record = ahead.next(); record?.kind === 'line'; record = ahead.next()) {
        yield record;
      }
    },
    takeRecord,
    takeLine: () => takeRecord().text,
    takeData: () => {
      const record = take();
      if (record?.kind !== 'rasterData') {
        throw unsupported('expected a raster payload', last);
      }
      return record;
    },
    done: () => peekAhead(0) === undefined,
    at,
    modelX,
    modelY,
    corner,
    work,
  };
};

export const peekLine = (cursor: Cursor): string | undefined => {
  const record = cursor.peek();
  return record?.kind === 'line' ? record.text : undefined;
};

export const expectLine = (cursor: Cursor, expected: string): void => {
  const { text, offset } = cursor.takeRecord();
  if (text !== expected) {
    throw unsupported(`expected native line ${expected}, got ${text}`, offset);
  }
};
