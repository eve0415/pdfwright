import type { DocumentInternals } from '../document/documentInternals.ts';
import type { PdfDictionaryEntries, PdfObject } from '../object/pdfObject.ts';

import { ValidationError } from '../error/validationError.ts';
import { decodedData } from '../filter/readStream.ts';
import { evaluationCost } from '../function/functionCost.ts';
import { interpolationBits, pdfFunctionReader } from '../function/pdfFunction.ts';
import { dictionaryOf, numbersOf, referenceKey } from '../object/objectValues.ts';
import { pdfName } from '../object/pdfObject.ts';

import { functionItems, integerIn, numbersIn } from './indirectNumbers.ts';

/** A function of the document that conversion samples, or an array of functions that each give one component. */
export interface FunctionSource {
  readonly evaluate: (input: ReadonlyArray<number>) => Array<number>;
  readonly domain: ReadonlyArray<number>;
  /** The processed bytes that one evaluation is charged. */
  readonly evaluationBytes: number;
  /** For a function of one input, the samples to start with over the interval `over`: as close together as the samples of a sampled function, as the ends of the Domain of an exponential one, which only rises or falls between them, and as 256 over the Domain of any other, of which there are never fewer than 256. */
  readonly minimumGrid: (over: ReadonlyArray<number>) => number;
}

/** Reads a function, given as a reference or as the object itself, or with `channels` also an array of that many functions. */
export type FunctionSources = (value: PdfObject, channels?: number) => FunctionSource;

// `evaluationCost` counts what an evaluation and the same one on bounds take. The evaluation alone took 0.5 to 3 ns for each byte of it on Node 26, against 5 ns for an inflated byte.
const EVALUATION_SHARE = 4;
/** The samples that a function which can take any shape starts with. */
export const UNKNOWN_SHAPE_GRID = 256;
const RANGE = pdfName('Range').bytes;
const FUNCTION_TYPE = pdfName('FunctionType').bytes;
const SIZE = pdfName('Size').bytes;
const ENCODE = pdfName('Encode').bytes;
const ORDER = pdfName('Order').bytes;
// What the rounding of an interval that is a whole number of steps can add to their count.
const STEP_ROUNDING = 1e-9;

const invalid = (detail: string): never => {
  throw new ValidationError(detail, 'color-space');
};

/** The steps between samples that the first input of a sampled function takes over its Domain, which Encode maps to them and by default to all of them (ISO 32000-1:2008, 7.10.2, Table 39), counted twice where it interpolates cubically between them, so that a curve that crosses its chord halfway is seen. */
const sampleSteps = (internals: DocumentInternals, entries: PdfDictionaryEntries | undefined): number => {
  const [low = 0, high] = numbersOf(internals, entries?.get(ENCODE)) ?? [];
  const order = integerIn(internals, entries?.get(ORDER)) ?? 1;
  const [size = 1] = high === undefined || order === 3 ? (numbersOf(internals, entries?.get(SIZE)) ?? []) : [];
  return Math.abs((high ?? size - 1) - low) * interpolationBits(order, size);
};

// ISO 32000-1:2008, 7.10.2 to 7.10.5: a sampled function is linear or a cubic between its samples and an exponential one monotonic, while a stitching or calculator function can take any shape. An input outside the Domain is clipped to it (7.10.1), so over a wider interval all that the function does takes up only a part of it.
const minimumGrid = (internals: DocumentInternals, object: PdfObject, domain: ReadonlyArray<number>, over: ReadonlyArray<number>): number => {
  const [low = 0, high = 1] = domain;
  if (low === high) {
    return 2;
  }
  const entries = dictionaryOf(object);
  const type = integerIn(internals, entries?.get(FUNCTION_TYPE));
  const known = type === 0 || type === 2;
  const steps = known ? (type === 0 ? sampleSteps(internals, entries) : 1) : UNKNOWN_SHAPE_GRID - 1;
  const [from = 0, to = 1] = over;
  return Math.max(known ? 2 : UNKNOWN_SHAPE_GRID, Math.ceil((Math.abs(to - from) / (high - low)) * steps - STEP_ROUNDING) + 1);
};

/** Reads functions through one function reader, which decodes and builds each object once; `what` names them in the ValidationError `color-space` that one that cannot be decoded throws. A reference to a missing object is the null object (ISO 32000-1:2008, 7.3.10). */
export const functionSources = (internals: DocumentInternals, what: string): FunctionSources => {
  const streams = new WeakMap<PdfObject, Uint8Array>();
  const resolved = new Map<string, PdfObject>();
  const decoded = (object: PdfObject): PdfObject => {
    if (object.kind !== 'stream') {
      return object;
    }
    const data = decodedData(internals, object);
    if (typeof data === 'string') {
      return invalid(`${what} cannot be decoded: ${data}`);
    }
    const stream: PdfObject = { kind: 'stream', dictionary: object.dictionary, data };
    streams.set(stream, data);
    return stream;
  };
  const resolve = (value: PdfObject): PdfObject => {
    if (value.kind !== 'reference') {
      return decoded(value);
    }
    const key = referenceKey(value);
    let object = resolved.get(key);
    if (object === undefined) {
      object = decoded(internals.objects.deref(value) ?? { kind: 'null' });
      resolved.set(key, object);
    }
    return object;
  };
  const read = pdfFunctionReader(resolve);
  const costs = new Map<PdfObject, number>();
  const source = (value: PdfObject): FunctionSource => {
    const object = resolve(value);
    const evaluate = read(object);
    const evaluationBytes = Math.ceil(evaluationCost(object, resolve, streams, costs, { bytes: 0 }) / EVALUATION_SHARE);
    return { evaluate, domain: evaluate.domain, evaluationBytes, minimumGrid: over => minimumGrid(internals, object, evaluate.domain, over) };
  };
  return (value, channels) => {
    const items = channels === undefined || value.kind === 'stream' ? undefined : functionItems(internals, value);
    if (items === undefined) {
      return source(value);
    }
    if (items.length !== channels) {
      return invalid(`${what} array disagrees with its colour space`);
    }
    const functions = items.map(item => source(item));
    return {
      evaluate: input => functions.map(({ evaluate }) => evaluate(input)[0] ?? 0),
      domain: functions[0]?.domain ?? [],
      evaluationBytes: functions.reduce((sum, { evaluationBytes }) => sum + evaluationBytes, 0),
      minimumGrid: over => functions.reduce((most, fn) => Math.max(most, fn.minimumGrid(over)), 2),
    };
  };
};

/** What the Range of a stitching function does to the colours that its subfunctions give. */
export interface StitchedRange {
  /** Text that two of them share only when they clip alike. */
  readonly key: string;
  readonly clip: (values: ReadonlyArray<number>) => ReadonlyArray<number>;
}

/**
 * The Range of the stitching function `entries`, which clips each of the `channels` components that a subfunction gives before anything takes them (ISO 32000-1:2008, 7.10.1 and 7.10.4), and then what `outer`, that of a stitching function it is a subfunction of, does.
 * Undefined where no component of a colour from 0 to 1 is clipped, as the colours are clipped to that where they are converted.
 */
export const stitchedRange = (
  internals: DocumentInternals,
  entries: PdfDictionaryEntries,
  channels: number,
  outer?: StitchedRange,
): StitchedRange | undefined => {
  const value = entries.get(RANGE);
  if (value === undefined) {
    return outer;
  }
  const range = numbersIn(internals, value, channels * 2) ?? invalid(`stitching function Range does not hold ${String(channels * 2)} numbers`);
  const [low, high] = [0, 1].map(end => Array.from({ length: channels }, (_, channel) => range[channel * 2 + end] ?? end));
  if (low === undefined || high === undefined || low.some((bound, channel) => bound > (high[channel] ?? 1))) {
    return invalid('stitching function Range has reversed bounds');
  }
  if (low.every(bound => bound <= 0) && high.every(bound => bound >= 1)) {
    return outer;
  }
  // Clipping to one interval and then to another is clipping to the first one's ends as the other clips them.
  const [lowest, highest] = outer === undefined ? [low, high] : [outer.clip(low), outer.clip(high)];
  return {
    key: [...lowest, ...highest].join(' '),
    clip: values => values.map((component, channel) => Math.min(highest[channel] ?? 1, Math.max(lowest[channel] ?? 0, component))),
  };
};
