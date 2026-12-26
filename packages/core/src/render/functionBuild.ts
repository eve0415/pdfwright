import type { Counted } from '../content/tintTransform.ts';
import type { WorkMeter } from '../error/workBudget.ts';
import type { FontSource } from '../font/fontValues.ts';
import type { FunctionResolver, PdfFunction } from '../function/pdfFunction.ts';
import type { PdfObject } from '../object/pdfObject.ts';

import { countedObject, EVALUATION_BYTES, evaluationCost } from '../content/tintTransform.ts';
import { ParseError } from '../error/parseError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { UnsupportedFeatureError } from '../error/unsupportedFeatureError.ts';
import { decodeStream } from '../filter/decodeStream.ts';
import { pdfFunctionReader } from '../function/pdfFunction.ts';
import { referenceKey } from '../object/objectValues.ts';
import { pdfName } from '../object/pdfObject.ts';
import { currentMeter } from '../operation/operation.ts';

const FILTER = pdfName('Filter').bytes;

/** The reasons of the limits that bound one PDF function rather than the call, and of the bound on what building the functions of one shading, or one soft mask's transfer function, may count: a function past one cannot be built or evaluated, and the shading that names it is skipped, or the soft mask that names it fails. */
export const FUNCTION_LIMITS: ReadonlySet<string> = new Set([
  'function-cycle',
  'function-depth',
  'function-objects',
  'sampled-function-entries',
  'calculator-procedure-depth',
  'calculator-stack-values',
  'calculator-tokens',
  'shading-function-bytes',
]);

/** Whether `error` means one function cannot be built or evaluated, whatever the call goes on to do: it or what it reads cannot be read or used, or it passes a limit that bounds one function (FUNCTION_LIMITS). */
export const isFunctionFailure = (error: unknown): error is ParseError | UnsupportedFeatureError | ResourceLimitError =>
  error instanceof ParseError || error instanceof UnsupportedFeatureError || (error instanceof ResourceLimitError && FUNCTION_LIMITS.has(error.reason));

/** What building the functions of one shading, or a soft mask's transfer function, has counted, `room` told of each new total so that it can refuse the build or make room for it. */
export class BuildBytes {
  private counted = 0;
  private readonly room: (bytes: number) => void;

  constructor(room: (bytes: number) => void) {
    this.room = room;
  }

  get bytes(): number {
    return this.counted;
  }

  set bytes(value: number) {
    this.counted = value;
    this.room(value);
  }
}

/** Thrown once the functions of a shading count more than `maxBytes` while they are built. */
export const pastBuildBytes = (maxBytes: number): ResourceLimitError =>
  new ResourceLimitError('shading-function-bytes', `the functions of the shading count more than ${String(maxBytes)} bytes while they are built`);

// The meter a function stream's filters charge their output to while a shading's functions, or a soft mask's transfer function, are built: it charges the running operation's meter too, and refuses with `shading-function-bytes` once the output would pass `room`, what the build has left, before a filter writes it, keeping the operation meter's own error where that meter has no more room.
class BuildOutputMeter implements WorkMeter {
  used = 0;
  private readonly room: number;
  private readonly bound: number;
  private readonly operation: WorkMeter;

  constructor(room: number, bound: number, operation: WorkMeter) {
    this.room = room;
    this.bound = bound;
    this.operation = operation;
  }

  get remaining(): number {
    return Math.max(0, Math.min(this.room - this.used, this.operation.remaining));
  }

  charge(bytes: number): void {
    const left = this.room - this.used;
    if (bytes > left && left < this.operation.remaining) {
      throw pastBuildBytes(this.bound);
    }
    this.operation.charge(bytes);
    this.used += bytes;
  }

  refuse(): never {
    if (this.room - this.used < this.operation.remaining) {
      throw pastBuildBytes(this.bound);
    }
    return this.operation.refuse();
  }

  poll(): void {
    this.operation.poll();
  }

  pollWhenDue(pending?: number): void {
    this.operation.pollWhenDue(pending);
  }
}

/** A function stream's decoded data and the bytes its filters wrote, 0 where they wrote none or where their output was not metered. */
export interface DecodedStream {
  readonly data: Uint8Array;
  readonly written: number;
}

/** Throws again what decoding a stream threw, with `prefix` before its message: a ParseError or UnsupportedFeatureError as one of its class with its reason and, for a ParseError, its offset, so that the warning of what the stream fails says why (ISO 32000-1:2008, 7.3.8.2, Table 5, and 7.4); any other error as it was thrown. No cause is kept, since a kept failure is counted as holding one error. */
export const rethrowUndecodable = (prefix: string, error: unknown): never => {
  if (error instanceof ParseError) {
    throw new ParseError(`${prefix}: ${error.message}`, error.offset, error.reason);
  }
  if (error instanceof UnsupportedFeatureError) {
    throw new UnsupportedFeatureError(`${prefix}: ${error.message}`, error.reason);
  }
  throw error;
};

/**
 * A function stream decoded under `document`'s limits, its filters' output charged to the running operation through a meter that refuses with ResourceLimitError `shading-function-bytes`, naming `bound`, once that output would pass `room`, what the build has left of `bound`, before a filter writes it. A stream that cannot be decoded throws the ParseError or UnsupportedFeatureError decoding threw, with its reason and, for a ParseError, its offset, its message after `a function stream cannot be decoded: ` (ISO 32000-1:2008, 7.3.8.2, Table 5, and 7.4).
 */
export const meteredFunctionStream = (document: FontSource, object: PdfObject & { readonly kind: 'stream' }, room: number, bound: number): DecodedStream => {
  const { objects, maxDecodedBytes } = document;
  const meter = currentMeter();
  const outputMeter = new BuildOutputMeter(room, bound, meter);
  try {
    const data = decodeStream(object, {
      maxDecodedBytes,
      joinIdentity: objects.store.joinStream,
      meter,
      outputMeter,
      warn: (): void => {
        // Flate trailer warnings leave the decoded data usable; the function reader reports what it lacks.
      },
      deref: value => objects.deref(value),
    });
    return { data, written: outputMeter.used };
  } catch (error: unknown) {
    return rethrowUndecodable('a function stream cannot be decoded', error);
  }
};

/** What building a function counts for a stream it decoded: an unfiltered stream its own length, and a filtered one every byte its filters wrote, the output of each filter in its chain and of each predictor, so that a chain whose middle output is larger than its last counts both, or the whole buffer its data is a view of where that is more, as where no filter wrote it. */
export const functionStreamBytes = (filtered: boolean, { data, written }: DecodedStream): number =>
  filtered ? Math.max(written, data.buffer.byteLength) : data.byteLength;

/** A function object built by core's function reader, with the processed bytes one evaluation of it charges. */
export interface ChargedFunction {
  readonly fn: PdfFunction;
  /** What one evaluation charges, EVALUATION_BYTES and the function's `evaluationCost`, as the content interpreter charges one; an evaluation that fails charges FAILED_EVALUATION_BYTES more. */
  readonly cost: number;
}

/** How building a function reads its objects: `read` gives the object a value names, undefined for none; `counted` what an object is counted as holding (`countedObject`); `decoded` a stream's data, with the bytes its filters wrote where it meters them and 0 where it does not; `held` gains what the built functions are counted as holding. */
export interface FunctionSource {
  readonly read: (value: PdfObject) => PdfObject | undefined;
  readonly counted: (object: PdfObject) => Counted;
  readonly decoded: (stream: PdfObject & { readonly kind: 'stream' }) => DecodedStream;
  /** What the build charges the running operation for what it reads, besides what decoding a stream charges: `values` one byte for each value of the holder before the build and of each object read through a reference the first time it is read, before the function reader builds from it; `counted` what each read adds to what the build counts, before the build goes on: the holder at what it counts before the build, each object read through a reference at what it counts each time it is read, and each stream's data at what it counts beyond the bytes its filters wrote, which the decode charged as they were written. */
  readonly charges: 'values' | 'counted';
  readonly held: BuildBytes;
}

// How a function's objects are read: `resolve` counts an object each time it is read, `quiet` only the first time.
interface FunctionReads {
  readonly resolve: FunctionResolver;
  readonly quiet: FunctionResolver;
}

// The key an object read through a reference is found again by.
const keyOf = (value: PdfObject): string | undefined => (value.kind === 'reference' ? referenceKey(value) : undefined);

// Reads a function's objects, each once and each stream decoded, so that the function reader builds it and its evaluation cost is found, adding to `source.held` what each object read through a reference is counted as holding (the values the built function copies from it) and its decoded bytes, and recording each stream's data in `streams`. `resolve`, which the function reader uses, counts an object again each time it reads it again, since the reader reads each entry of a function object once and builds an indirect function object once, and a function object built from an array that several of them name copies it for itself; `quiet`, which finding the evaluation cost uses, gives what was read without counting it again.
const functionReads = (source: FunctionSource, streams: WeakMap<PdfObject, Uint8Array>): FunctionReads => {
  const { held } = source;
  const read = new Map<string, { readonly object: PdfObject; readonly bytes: number }>();
  const first = (value: PdfObject, key: string | undefined): PdfObject => {
    const object = source.read(value);
    if (object === undefined) {
      throw new ParseError('a function object cannot be read', 0);
    }
    const counted = key === undefined ? undefined : source.counted(object);
    const bytes = counted?.bytes ?? 0;
    // An object read through a reference is charged as `source.charges` says before the function reader, which builds each such object once, builds from it; a direct object is its holder's.
    if (counted !== undefined) {
      currentMeter().charge(source.charges === 'values' ? counted.values : counted.bytes);
    }
    held.bytes += bytes;
    let result = object;
    if (object.kind === 'stream') {
      const decoded = source.decoded(object);
      const { data } = decoded;
      // An unfiltered stream's data is a view of the document's own bytes, which the document holds whatever the function does, so it counts as its own length; a filtered one counts at least its whole buffer, which is all a decode that does not meter its filters' output gives. An empty Filter array is filtered here: no filter writes its data.
      const filter = object.dictionary.get(FILTER);
      const counts = functionStreamBytes((filter === undefined ? undefined : source.read(filter)) !== undefined, decoded);
      if (source.charges === 'counted') {
        currentMeter().charge(counts - decoded.written);
      }
      held.bytes += counts;
      result = { kind: 'stream', dictionary: object.dictionary, data };
      streams.set(result, data);
    }
    if (key !== undefined) {
      read.set(key, { object: result, bytes });
    }
    return result;
  };
  return {
    resolve: value => {
      const key = keyOf(value);
      const known = key === undefined ? undefined : read.get(key);
      if (known === undefined) {
        return first(value, key);
      }
      if (source.charges === 'counted') {
        currentMeter().charge(known.bytes);
      }
      held.bytes += known.bytes;
      return known.object;
    },
    quiet: value => {
      const key = keyOf(value);
      return (key === undefined ? undefined : read.get(key)?.object) ?? first(value, key);
    },
  };
};

/**
 * The function objects `values` (ISO 32000-1:2008, 7.10) built through `source`, each with what one evaluation of it charges. `holder` is the object that holds them and is not read through `source`, a function given directly or the array of a shading's functions, charged and counted before the build as `source.charges` says; `source.held` gains it, the objects read through references, the decoded streams, and the function objects and calculator programs built, as the content interpreter's tint transforms count them.
 * One reader builds every function, so that the limits on function objects bound them together and an object two of them name is read and built once. What reading or building throws propagates.
 */
export const builtFunctions = (values: ReadonlyArray<PdfObject>, holder: PdfObject | undefined, source: FunctionSource): Array<ChargedFunction> => {
  const streams = new WeakMap<PdfObject, Uint8Array>();
  const { resolve, quiet } = functionReads(source, streams);
  if (holder !== undefined) {
    const counted = source.counted(holder);
    currentMeter().charge(source.charges === 'values' ? counted.values : counted.bytes);
    source.held.bytes += counted.bytes;
  }
  const reader = pdfFunctionReader(resolve);
  return values.map(value => ({ fn: reader(value), cost: EVALUATION_BYTES + evaluationCost(value, quiet, streams, new Map(), source.held) }));
};

/**
 * The function object `value` (ISO 32000-1:2008, 7.10) built by core's function reader from `document`'s objects, charging the running operation what the build counts toward its bound as it counts it, each read before the build goes on: `value`, when it is not an indirect object, at what it is counted as holding (`countedObject`) before the build, each object read through a reference at what it is counted as holding each time a function object reads it, before the reader builds from it, and the data of each stream at what it counts, the bytes its filters write charged as they are written; besides that, decoding a stream charges what it charges.
 * The build counts the reads above, an unfiltered stream at its own length and a filtered one at every byte its filters wrote, or its whole decoded buffer where that is more (`functionStreamBytes`), and each function object at 3,072 bytes and each byte of a calculator program at 23 once the function reader has built them, which is not charged, as the colour resolver counts a tint transform. It refuses the function with ResourceLimitError `shading-function-bytes` once that count passes `buildBytes`, the bound a shading's functions are built under, 4 MiB at the default keptStateScaleBytes: as each object is read, before a filter writes output that would pass what the build has left (`meteredFunctionStream`, the document's maxDecodedBytes still applying), once the function objects are counted, and, for a `value` that is not an indirect object and alone counts more, before the build. A refused build has so paid for every read it counted, and is charged nothing more when it is refused.
 * `cost` is what one evaluation charges. What reading or building throws propagates: a ParseError or UnsupportedFeatureError for an object that cannot be read or used, a ResourceLimitError for a function limit, the bound above or the operation's budget.
 */
export const chargedFunction = (document: FontSource, value: PdfObject, buildBytes: number): ChargedFunction => {
  const held = new BuildBytes(bytes => {
    if (bytes > buildBytes) {
      throw new ResourceLimitError('shading-function-bytes', `the function counts more than ${String(buildBytes)} bytes while it is built`);
    }
  });
  const [built] = builtFunctions([value], value.kind === 'reference' ? undefined : value, {
    read: object => {
      const read = object.kind === 'reference' ? document.objects.deref(object) : object;
      return read?.kind === 'null' ? undefined : read;
    },
    counted: countedObject,
    decoded: stream => meteredFunctionStream(document, stream, buildBytes - held.bytes, buildBytes),
    charges: 'counted',
    held,
  });
  if (built === undefined) {
    throw new RangeError('A function was not built.');
  }
  return built;
};
