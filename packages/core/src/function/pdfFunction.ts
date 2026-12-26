import type { PdfDictionaryEntries, PdfDirectObject, PdfObject, PdfReference } from '../object/pdfObject.ts';
import type { PdfObject as PublicPdfObject } from '../object/publicObject.ts';
import type { FunctionResolver as PublicFunctionResolver, PdfFunctionReader as PublicPdfFunctionReader } from './publicFunction.ts';

import { largestValue, readBits } from '../bytes/readBits.ts';
import { ParseError } from '../error/parseError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { UnsupportedFeatureError } from '../error/unsupportedFeatureError.ts';
import { VALUE_WEIGHT } from '../error/workBudget.ts';
import { deterministicPow } from '../number/deterministicMath.ts';
import { entryNamed } from '../object/pdfDictionaryEntries.ts';
import { heldContiguousBytes } from '../object/streamBytes.ts';
import { optionalCurrentMeter } from '../operation/operation.ts';

import { createCalculatorFunction } from './calculatorFunction.ts';

/** Evaluates a parsed PDF function from components in its Domain to output components constrained by its Range; malformed functions raise ParseError under ISO 32000-1:2008, 7.10. */
export interface PdfFunction {
  (input: ReadonlyArray<number>): Array<number>;
  /** The function's Domain, a minimum and a maximum for each input. */
  readonly domain: ReadonlyArray<number>;
}
/** Turns an indirect reference in a function graph into the object it names, with a stream's data decoded; a function reader applies it to every reference it meets. */
export type FunctionResolver = (value: PdfDirectObject) => PdfObject;

/** Reads one entry of a function dictionary, named in ASCII, following an indirect reference. */
export type EntryReader = (name: string) => PdfObject | undefined;

const direct = (value: PdfDirectObject | undefined, resolve: FunctionResolver): PdfObject | undefined => {
  // ISO 32000-1:2008, 7.3.10: any value may be an indirect reference; 7.3.7: a null value is the same as an absent entry.
  const object = value?.kind === 'reference' ? resolve(value) : value;
  return object?.kind === 'null' ? undefined : object;
};

/** The resolver of one reader, which charges the running operation, if there is one, for each item of an array the reader reached before: parsing charges an array once, but any number of functions can name it, and each reads all of it and keeps what it reads. */
export const chargingRereads = (resolve: FunctionResolver): FunctionResolver => {
  const reached = new WeakSet<PdfObject>();
  return value => {
    const object = resolve(value);
    if (object.kind === 'array') {
      if (reached.has(object)) {
        optionalCurrentMeter()?.charge(object.items.length * VALUE_WEIGHT);
      }
      reached.add(object);
    }
    return object;
  };
};

export const entryReader =
  (entries: PdfDictionaryEntries, resolve: FunctionResolver): EntryReader =>
  name =>
    direct(entryNamed(entries, name), resolve);

export const numeric = (value: PdfObject | undefined, name: string): number => {
  if (value?.kind === 'integer') {
    return value.value;
  }
  if (value?.kind === 'real') {
    return typeof value.value === 'number' ? value.value : Number(value.value.numerator) / Number(value.value.denominator);
  }
  throw new ParseError(`function ${name} must be a number`, 0);
};

export const numberArray = (value: PdfObject | undefined, name: string, resolve: FunctionResolver): Array<number> => {
  if (value?.kind !== 'array') {
    throw new ParseError(`function ${name} must be an array`, 0);
  }
  return value.items.map(item => numeric(direct(item, resolve), name));
};

const pairs = (values: ReadonlyArray<number>, name: string): void => {
  if (values.length === 0 || values.length % 2 !== 0) {
    throw new ParseError(`function ${name} needs pairs`, 0);
  }
  for (let index = 0; index < values.length; index += 2) {
    if ((values[index] ?? 0) > (values[index + 1] ?? 0)) {
      throw new ParseError(`function ${name} has reversed bounds`, 0);
    }
  }
};

const clip = (value: number, low: number, high: number): number => Math.min(high, Math.max(low, value));
const interpolate = (value: number, source: readonly [number, number], target: readonly [number, number]): number =>
  source[0] === source[1] ? target[0] : target[0] + ((value - source[0]) * (target[1] - target[0])) / (source[1] - source[0]);

const finite = (value: number): number => clip(value, -Number.MAX_VALUE, Number.MAX_VALUE);

type Evaluate = (input: ReadonlyArray<number>) => Array<number>;

interface FunctionEntries {
  readonly entry: EntryReader;
  readonly array: (name: string) => Array<number>;
  readonly optionalArray: (name: string, fallback: Array<number>) => Array<number>;
}

/** The most inputs a sampled function can have for one evaluation to be charged beforehand for all the samples its inputs can weigh, 2 or 4 for each (`functionEvaluationCost`); one of more inputs, whose samples can be millions, charges as it is evaluated for the samples that evaluation weighs. */
export const PRECHARGED_INPUTS = 8;

/** The processed bytes each of the samples an output interpolates charges for each of its bits and of the inputs it is weighed by. */
export const SAMPLE_BYTES = 3;

/** The bits that number the samples an evaluation weighs on an axis of `size` samples where the input lies between two: 1 for the 2 samples of linear interpolation, 2 for the 4 of cubic interpolation, which Order 3 asks for and an axis of fewer than 4 samples ignores (ISO 32000-1:2008, 7.10.2). */
export const interpolationBits = (order: number, size: number): 1 | 2 => (order === 3 && size >= 4 ? 2 : 1);

/** An axis on which an input lies between two samples: which bits of a corner's number pick its sample, how far each sample is from the one at or below the input, and its weight. */
interface WeighedAxis {
  readonly shift: number;
  readonly mask: number;
  readonly offsets: ReadonlyArray<number>;
  readonly weights: ReadonlyArray<number>;
}

// The samples and weights at `t` of the way from sample `floor` of an axis to the next, `stride` samples of the table on.
// ISO 32000-1:2008, 7.10.2, Table 39: Order is 1 for linear or 3 for cubic spline interpolation, which spline it does not say: this is the one Ghostscript 10.05.1 draws, the Catmull-Rom spline, whose slope at a sample is half the difference of the samples beside it, an end sample standing for the one past it. MuPDF 1.25.1 and Poppler 25.03 interpolate linearly for either.
const weighedAxis = (order: number, size: number, floor: number, t: number, stride: number, shift: number): WeighedAxis => {
  if (interpolationBits(order, size) === 1) {
    return { shift, mask: 1, offsets: [0, stride], weights: [1 - t, t] };
  }
  return {
    shift,
    mask: 3,
    offsets: [floor === 0 ? 0 : -stride, 0, stride, floor + 2 < size ? 2 * stride : stride],
    weights: [(t * (t * (2 - t) - 1)) / 2, (t * t * (3 * t - 5) + 2) / 2, (t * (t * (4 - 3 * t) + 1)) / 2, (t * t * (t - 1)) / 2],
  };
};

const evaluateSampled = (entries: FunctionEntries, data: Uint8Array, limits: { domain: Array<number>; range: Array<number> }): Evaluate => {
  // ISO 32000-1:2008, 7.10.2 and Table 39: samples are a high-bit-first continuous stream, with the first input varying fastest.
  const { entry, array, optionalArray } = entries;
  const sizes = array('Size');
  const bits = numeric(entry('BitsPerSample'), 'BitsPerSample');
  const orderValue = entry('Order');
  const order = orderValue === undefined ? 1 : numeric(orderValue, 'Order');
  // ISO 32000-1:2008, 7.10.2, Table 39: "Valid values shall be 1 and 3".
  if (order !== 1 && order !== 3) {
    throw new ParseError('sampled function Order must be 1 or 3', 0);
  }
  if (sizes.length !== limits.domain.length / 2 || ![1, 2, 4, 8, 12, 16, 24, 32].includes(bits)) {
    throw new ParseError('invalid sampled function dimensions', 0);
  }
  const outputs = limits.range.length / 2;
  let count = outputs;
  for (const size of sizes) {
    // ISO 32000-1:2008, 7.10.2, Table 39: Size is an array of positive integers, so a zero or fractional Size is a malformed function rather than one over the table limit below.
    if (!Number.isInteger(size) || size < 1) {
      throw new ParseError('sampled function Size must be a positive integer', 0);
    }
    if (count * size > 16_777_216) {
      throw new ResourceLimitError('sampled-function-entries', 'sampled function table is too large');
    }
    count *= size;
  }
  if (Math.ceil((count * bits) / 8) > data.length) {
    throw new ParseError('truncated sampled function', 0);
  }
  const encode = optionalArray(
    'Encode',
    sizes.flatMap(size => [0, size - 1]),
  );
  const decode = optionalArray('Decode', limits.range);
  if (encode.length !== limits.domain.length || decode.length !== limits.range.length) {
    throw new ParseError('sampled function mapping has wrong dimensions', 0);
  }
  const sample = (index: number): number => readBits(data, index * bits, bits);
  const maximum = largestValue(bits);
  return input => {
    // The sample at or below the input on every axis, and the axes on which the input lies between two samples: only their other samples have a weight, so that 2 or 4 samples are read for each of them, not for each of the m inputs. Each has at least so many samples, so that the corners, one for each choice of a sample on every such axis, are within the table's limit.
    let origin = 0;
    let stride = 1;
    let cornerBits = 0;
    const between: Array<WeighedAxis> = [];
    for (const [axis, size] of sizes.entries()) {
      const base = axis * 2;
      const source: [number, number] = [limits.domain[base] ?? 0, limits.domain[base + 1] ?? 0];
      const target: [number, number] = [encode[base] ?? 0, encode[base + 1] ?? 0];
      const position = clip(interpolate(clip(input[axis] ?? 0, source[0], source[1]), source, target), 0, size - 1);
      const floor = Math.floor(position);
      origin += floor * stride;
      if (position > floor) {
        between.push(weighedAxis(order, size, floor, position - floor, stride, cornerBits));
        cornerBits += interpolationBits(order, size);
      }
      stride *= size;
    }
    const corners = 1 << cornerBits;
    if (sizes.length > PRECHARGED_INPUTS) {
      optionalCurrentMeter()?.charge(SAMPLE_BYTES * outputs * corners * (bits + between.length));
    }
    // Each corner's place and weight are the same for every output, so they are found once and the outputs are summed corner by corner.
    const weighted = Array.from({ length: outputs }, () => 0);
    for (let corner = 0; corner < corners; corner++) {
      let offset = origin;
      let weight = 1;
      for (const { shift, mask, offsets, weights } of between) {
        const choice = (corner >> shift) & mask;
        offset += offsets[choice] ?? 0;
        weight *= weights[choice] ?? 0;
      }
      for (let channel = 0; channel < outputs; channel++) {
        weighted[channel] = (weighted[channel] ?? 0) + sample(offset * outputs + channel) * weight;
      }
    }
    const result: Array<number> = [];
    for (let channel = 0; channel < outputs; channel++) {
      const decoded = interpolate(weighted[channel] ?? 0, [0, maximum], [decode[channel * 2] ?? 0, decode[channel * 2 + 1] ?? 0]);
      result.push(clip(decoded, limits.range[channel * 2] ?? 0, limits.range[channel * 2 + 1] ?? 0));
    }
    return result;
  };
};

const evaluateExponential = (entries: FunctionEntries, domain: Array<number>): Evaluate => {
  // ISO 32000-1:2008, 7.10.3 and Table 40.
  if (domain.length !== 2) {
    throw new ParseError('exponential function needs one input', 0);
  }
  const c0 = entries.optionalArray('C0', [0]);
  const c1 = entries.optionalArray('C1', [1]);
  const exponent = numeric(entries.entry('N'), 'N');
  if (c0.length !== c1.length) {
    throw new ParseError('exponential function output dimensions differ', 0);
  }
  const [low = 0, high = 0] = domain;
  // ISO 32000-1:2008, 7.10.3: if N is not an integer, every x in the Domain is non-negative, and if N is negative, no x in the Domain is 0.
  if (low < 0 && !Number.isInteger(exponent)) {
    throw new ParseError('exponential function with a negative Domain needs an integer N', 0);
  }
  if (exponent < 0 && low <= 0 && high >= 0) {
    throw new ParseError('exponential function with a negative N must not have 0 in its Domain', 0);
  }
  return input => {
    // A power past the largest double is taken as that double, so that a component whose C0 equals its C1 keeps it whatever the power, and no output is NaN or infinite.
    const power = finite(deterministicPow(clip(input[0] ?? 0, domain[0] ?? 0, domain[1] ?? 0), exponent));
    return c0.map((start, index) => finite(start + power * finite((c1[index] ?? 0) - start)));
  };
};

const evaluateStitched = (entries: FunctionEntries, domain: Array<number>, recurse: (item: PdfDirectObject) => PdfFunction): Evaluate => {
  // ISO 32000-1:2008, 7.10.4 and Table 41: intervals are half-open except the last.
  const functions = entries.entry('Functions');
  if (domain.length !== 2 || functions?.kind !== 'array' || functions.items.length === 0) {
    throw new ParseError('invalid stitching function', 0);
  }
  const bounds = entries.array('Bounds');
  const encode = entries.array('Encode');
  if (bounds.length !== functions.items.length - 1 || encode.length !== functions.items.length * 2) {
    throw new ParseError('invalid stitching intervals', 0);
  }
  const subfunctions = functions.items.map(item => recurse(item));
  // 7.10.4 asks for "Domain0 < Bounds0 < Bounds1 < … < Boundsk–2 < Domain1", with the last bound also allowed at Domain1, where x′ is Encode2i; Bounds that break it are read as written, the first subfunction whose bound is past x applying, as Poppler 25.03 reads them.
  return input => {
    const x = clip(input[0] ?? 0, domain[0] ?? 0, domain[1] ?? 0);
    const index = bounds.findIndex(bound => x < bound);
    const segment = index === -1 ? subfunctions.length - 1 : index;
    const start = segment === 0 ? (domain[0] ?? 0) : (bounds[segment - 1] ?? 0);
    const end = segment === bounds.length ? (domain[1] ?? 0) : (bounds[segment] ?? 0);
    const mapped = interpolate(x, [start, end], [encode[segment * 2] ?? 0, encode[segment * 2 + 1] ?? 0]);
    return subfunctions[segment]?.([mapped]) ?? [];
  };
};

const buildFunction = (object: PdfObject, resolve: FunctionResolver, recurse: (item: PdfDirectObject) => PdfFunction): PdfFunction => {
  if (object.kind !== 'dictionary' && object.kind !== 'stream') {
    throw new ParseError('PDF function must be a dictionary or stream', 0);
  }
  const entry = entryReader(object.kind === 'stream' ? object.dictionary : object.entries, resolve);
  const array = (name: string): Array<number> => numberArray(entry(name), name, resolve);
  const entries: FunctionEntries = {
    entry,
    array,
    optionalArray: (name, fallback) => {
      const value = entry(name);
      return value === undefined ? fallback : numberArray(value, name, resolve);
    },
  };
  const type = numeric(entry('FunctionType'), 'FunctionType');
  const domain = array('Domain');
  const rangeEntry = entry('Range');
  const range = rangeEntry === undefined ? undefined : numberArray(rangeEntry, 'Range', resolve);
  pairs(domain, 'Domain');
  if (range !== undefined) {
    pairs(range, 'Range');
  }
  const evaluate: Evaluate = (() => {
    if (type === 2) {
      return evaluateExponential(entries, domain);
    }
    if (type === 3) {
      return evaluateStitched(entries, domain, recurse);
    }
    if (type !== 0 && type !== 4) {
      throw new UnsupportedFeatureError(`unsupported PDF function type ${String(type)}`);
    }
    // ISO 32000-1:2008, 7.10.1, Table 38: Range is required for type 0 and type 4 functions; 7.10.2 and 7.10.5: both are stream functions.
    if (object.kind !== 'stream') {
      throw new ParseError(`PDF function type ${String(type)} must be a stream`, 0);
    }
    if (range === undefined) {
      throw new ParseError(`PDF function type ${String(type)} needs a Range`, 0);
    }
    const data = heldContiguousBytes(object.data, optionalCurrentMeter());
    return type === 0 ? evaluateSampled(entries, data, { domain, range }) : createCalculatorFunction(data, domain.length / 2, range.length / 2);
  })();
  const evaluateClipped: Evaluate = input => {
    if (input.length !== domain.length / 2) {
      throw new ParseError('PDF function input dimension mismatch', 0);
    }
    const output = evaluate(input.map((value, index) => clip(value, domain[index * 2] ?? 0, domain[index * 2 + 1] ?? 0)));
    if (range === undefined) {
      return output;
    }
    if (output.length !== range.length / 2) {
      throw new ParseError('PDF function output dimension mismatch', 0);
    }
    return output.map((value, index) => clip(value, range[index * 2] ?? 0, range[index * 2 + 1] ?? 0));
  };
  return Object.assign(evaluateClipped, { domain });
};

const referenceKey = (reference: PdfReference): string => `${String(reference.objectNumber)} ${String(reference.generation)}`;

/**
 * Lists each indirect object a function graph is made of once: its function objects, indirect Functions arrays and indirect entry values.
 * The resolver is applied to every reference the graph reaches, as a reader would apply it, so the list is what replacing the function leaves unused.
 */
export const pdfFunctionReferences = (value: PdfDirectObject, resolve: FunctionResolver): Array<PdfReference> => {
  const found = new Map<string, PdfReference>();
  const pending: Array<PdfObject> = [value];
  for (let item = pending.pop(); item !== undefined; item = pending.pop()) {
    if (item.kind === 'reference') {
      // ISO 32000-1:2008, 7.3.10: references to one object name the same object, so it is listed and walked once.
      const id = referenceKey(item);
      if (found.has(id)) {
        continue;
      }
      found.set(id, item);
      pending.push(resolve(item));
    } else if (item.kind === 'array') {
      for (const entry of item.items) {
        pending.push(entry);
      }
    } else if (item.kind === 'dictionary') {
      for (const [, entry] of item.entries.entries()) {
        pending.push(entry);
      }
    } else if (item.kind === 'stream') {
      for (const [, entry] of item.dictionary.entries()) {
        pending.push(entry);
      }
    }
  }
  return [...found.values()];
};

const MAX_NESTING = 16;
const MAX_FUNCTIONS = 65_536;
const BUILDING = 'building';

/** A built function and the number of stitching levels below it. */
interface Built {
  readonly fn: PdfFunction;
  readonly height: number;
}

/** Builds PDF functions from function objects or references to them, sharing one resolver, and builds each indirect function once however many functions refer to it. */
export type PdfFunctionReader = (value: PdfObject) => PdfFunction;

/**
 * Creates a reader whose functions share every function object they reach, so a function graph costs one build per object.
 * A reader throws ResourceLimitError when its functions nest deeper than 16, refer to themselves, or need more than 65,536 function objects in all.
 * An array read again is charged for its items (`chargingRereads`), except with `rereads` `charged`, for a resolver that charges each read itself.
 */
export const pdfFunctionReader = (resolver: FunctionResolver = value => value, rereads: 'uncharged' | 'charged' = 'uncharged'): PdfFunctionReader => {
  const resolve = rereads === 'charged' ? resolver : chargingRereads(resolver);
  const byReference = new Map<string, Built | typeof BUILDING>();
  const shared = new WeakMap<PdfObject, Built>();
  let count = 0;
  const reuse = (built: Built, depth: number): Built => {
    if (depth + built.height > MAX_NESTING) {
      throw new ResourceLimitError('function-depth', `PDF function nesting exceeds ${String(MAX_NESTING)}`);
    }
    return built;
  };
  const read = (value: PdfObject, depth: number): Built => {
    if (depth > MAX_NESTING) {
      throw new ResourceLimitError('function-depth', `PDF function nesting exceeds ${String(MAX_NESTING)}`);
    }
    if (value.kind === 'reference') {
      // ISO 32000-1:2008, 7.3.10: an indirect object is one object however many references name it, so its function is built once.
      const id = referenceKey(value);
      const known = byReference.get(id);
      if (known === BUILDING) {
        throw new ResourceLimitError('function-cycle', 'PDF function refers to itself');
      }
      if (known !== undefined) {
        return reuse(known, depth);
      }
      const object = resolve(value);
      if (object.kind === 'reference') {
        throw new ParseError('PDF function reference does not resolve to an object', 0);
      }
      byReference.set(id, BUILDING);
      try {
        const built = read(object, depth);
        byReference.set(id, built);
        return built;
      } catch (error) {
        byReference.delete(id);
        throw error;
      }
    }
    const known = shared.get(value);
    if (known !== undefined) {
      return reuse(known, depth);
    }
    count += 1;
    if (count > MAX_FUNCTIONS) {
      throw new ResourceLimitError('function-objects', `PDF function graph needs more than ${String(MAX_FUNCTIONS)} function objects`);
    }
    let height = 0;
    const fn = buildFunction(value, resolve, item => {
      const child = read(item, depth + 1);
      height = Math.max(height, child.height + 1);
      return child.fn;
    });
    const built = { fn, height };
    shared.set(value, built);
    return built;
  };
  return value => read(value, 0).fn;
};

/**
 * Creates a reader whose functions share every function object they reach, so a function graph costs one build per object.
 * A reader throws ResourceLimitError when its functions nest deeper than 16, refer to themselves, or need more than 65,536 function objects in all.
 */
export const createPdfFunctionReader: (resolve?: PublicFunctionResolver) => PublicPdfFunctionReader = resolve => pdfFunctionReader(resolve);

/** Parses and evaluates a PDF function object, a decoded function stream, or a reference that the resolver turns into one. */
export const createPdfFunction = (object: PublicPdfObject, resolve: PublicFunctionResolver = value => value): PdfFunction => pdfFunctionReader(resolve)(object);
