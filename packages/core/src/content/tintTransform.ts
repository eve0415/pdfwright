import type { DocumentInternals } from '../document/documentInternals.ts';
import type { Bounded, BoundedFunction } from '../function/boundedFunction.ts';
import type { FunctionResolver, PdfFunction } from '../function/pdfFunction.ts';
import type { PdfDirectObject, PdfObject } from '../object/pdfObject.ts';
import type { ObjectReader } from './defaultColorSpace.ts';

import { currentMeter } from '../document/operation.ts';
import { ParseError } from '../error/parseError.ts';
import { decodedData, numberOf } from '../font/fontValues.ts';
import { boundedReal, createBoundedFunctionReader } from '../function/boundedFunction.ts';
import { createPdfFunctionReader } from '../function/pdfFunction.ts';
import { pdfName } from '../object/pdfObject.ts';

import { colorSpaceFamily, componentRanges } from './defaultColorSpace.ts';
import { unreadable } from './unreadable.ts';

/** The colour a tint transform gives: the alternate space, as read, and its components. */
export interface AlternateColour {
  readonly space: PdfObject | undefined;
  readonly components: ReadonlyArray<number>;
}

/** What a tint transform gives for one set of tints: its outputs and the same on bounds, or undefined for a transform that cannot be evaluated at them. */
interface Evaluation {
  readonly outputs: ReadonlyArray<number>;
  readonly bounded: ReadonlyArray<Bounded> | undefined;
}

/** A built tint transform, the same on bounds, the bytes each evaluation charges to the operation (`evaluationCost`), and its evaluations so far by their tints. */
interface Built {
  readonly evaluate: PdfFunction;
  readonly bounded: BoundedFunction;
  readonly cost: number;
  readonly evaluations: Map<string, Evaluation | undefined>;
}

const FUNCTION_TYPE = pdfName('FunctionType').bytes;
// How far apart, as a part of a component's range, renderers may compute a component that is reported.
const NEAR = 2 ** -12;
const SIZE = pdfName('Size').bytes;
const RANGE = pdfName('Range').bytes;
const BITS_PER_SAMPLE = pdfName('BitsPerSample').bytes;
const C0 = pdfName('C0').bytes;
const FUNCTIONS = pdfName('Functions').bytes;
const DOMAIN = pdfName('Domain').bytes;
const ROLL = new TextEncoder().encode('roll');
// The processed bytes an evaluation charges, measured to give about the same time for each byte whatever the functions' types: for the work of an evaluation besides its functions; for each output of a sampled function, each of the 2^m samples it interpolates and each bit and input of each; for each output of an exponential function; for a stitching function, and for each of its subfunctions, whose Bounds it searches; for each byte of a calculator program, for each roll in it, which moves up to the 100 values a stack holds, and for each of its inputs and outputs, which it clips and copies.
const EVALUATION_BYTES = 128;
const SAMPLE_BYTES = 3;
const EXPONENTIAL_OUTPUT_BYTES = 64;
const STITCHING_BYTES = 16;
const SUBFUNCTION_BYTES = 1;
const PROGRAM_BYTES = 3;
const ROLL_BYTES = 256;
const PROGRAM_VALUE_BYTES = 16;
// The evaluations one instance keeps, and the numbers they hold in all: their tints, outputs and the two bounds of each output.
const MAX_EVALUATIONS = 4096;
const MAX_EVALUATION_NUMBERS = 65_536;

// The tints exactly, -0 apart from 0, since String gives each other number its own shortest round-trip spelling.
const tintsKey = (tints: ReadonlyArray<number>): string => tints.map(tint => (Object.is(tint, -0) ? '-0' : String(tint))).join(' ');

// How many times `word` occurs in `data`.
const occurrences = (data: Uint8Array, word: Uint8Array): number => {
  let count = 0;
  for (let index = 0; index + word.length <= data.length; index++) {
    if (word.every((byte, offset) => data[index + offset] === byte)) {
      count++;
    }
  }
  return count;
};

/**
 * The processed bytes one evaluation of a function that a function reader has built charges, besides EVALUATION_BYTES: n × 2^m × (BitsPerSample + m) samples for a sampled function of m inputs and n outputs (ISO 32000-1:2008, 7.10.2), each output of an exponential function (7.10.3), a stitching function and each of its subfunctions plus its costliest subfunction, the one an evaluation evaluates (7.10.4), and each byte, roll, input and output of a calculator program, `streams` giving each stream's decoded data (7.10.5).
 * Each object is costed once, since a stitching function's subfunctions may share objects.
 */
const evaluationCost = (value: PdfObject, resolve: FunctionResolver, streams: WeakMap<PdfObject, Uint8Array>, known: Map<PdfObject, number>): number => {
  const object = value.kind === 'reference' ? resolve(value) : value;
  const cached = known.get(object);
  if (cached !== undefined) {
    return cached;
  }
  const dictionary = object.kind === 'stream' ? object.dictionary : object.kind === 'dictionary' ? object.entries : undefined;
  const entry = (key: Uint8Array): PdfObject | undefined => {
    const item = dictionary?.get(key);
    return item?.kind === 'reference' ? resolve(item) : item;
  };
  const items = (key: Uint8Array): ReadonlyArray<PdfDirectObject> => {
    const item = entry(key);
    return item?.kind === 'array' ? item.items : [];
  };
  let cost = 0;
  const type = numberOf(entry(FUNCTION_TYPE));
  if (type === 0) {
    const inputs = items(SIZE).length;
    cost = SAMPLE_BYTES * (items(RANGE).length / 2) * 2 ** inputs * ((numberOf(entry(BITS_PER_SAMPLE)) ?? 0) + inputs);
  } else if (type === 2) {
    cost = EXPONENTIAL_OUTPUT_BYTES * (entry(C0) === undefined ? 1 : items(C0).length);
  } else if (type === 3) {
    const functions = items(FUNCTIONS);
    cost =
      STITCHING_BYTES +
      SUBFUNCTION_BYTES * functions.length +
      functions.reduce((most, item) => Math.max(most, evaluationCost(item, resolve, streams, known)), 0);
  } else if (type === 4) {
    const program = streams.get(object);
    cost =
      (program === undefined ? 0 : program.length * PROGRAM_BYTES + occurrences(program, ROLL) * ROLL_BYTES) +
      PROGRAM_VALUE_BYTES * ((items(DOMAIN).length + items(RANGE).length) / 2);
  }
  known.set(object, cost);
  return cost;
};

/**
 * Whether a component of an alternate colour is the one every renderer computes, within what the walk reports: its bounds lie within the component's range, so that no renderer clamps it, and either every arithmetic gives the same value, or every one gives a value strictly inside the range within NEAR × the range of the others, which differ by rounding only.
 */
export const agrees = (value: number, bounds: Bounded | undefined, minimum: number, maximum: number): boolean =>
  bounds !== undefined &&
  bounds.low >= minimum &&
  bounds.high <= maximum &&
  bounds.low <= value &&
  value <= bounds.high &&
  (bounds.low === bounds.high || (bounds.low > minimum && bounds.high < maximum && bounds.high - bounds.low <= (maximum - minimum) * NEAR));

/**
 * Evaluates the tint transforms of Separation and DeviceN colour spaces, building each space's function once and charging each evaluation to the operation's processed bytes.
 * Each space's function is evaluated once for each set of tints: the instance keeps up to 4,096 evaluations, holding up to 65,536 numbers in all, and evaluates and charges the others each time.
 */
export class TintTransforms {
  private readonly document: DocumentInternals;
  private readonly read: ObjectReader;
  private readonly built = new WeakMap<PdfObject, Built | undefined>();
  private evaluations = 0;
  private numbers = 0;

  constructor(document: DocumentInternals, read: ObjectReader) {
    this.document = document;
    this.read = read;
  }

  // The space's tint transform, built once whether or not it can be read: a function that fails to build is not kept by a function reader, and building it again on every call would count its objects again.
  private transform(space: PdfObject & { readonly kind: 'array' }): Built | undefined {
    if (this.built.has(space)) {
      return this.built.get(space);
    }
    const { document } = this;
    const streams = new WeakMap<PdfObject, Uint8Array>();
    const resolved = new Map<string, PdfObject>();
    // A stream that cannot be decoded is a function that cannot be read.
    const decode = (value: PdfDirectObject): PdfObject => {
      // A function object a renderer fails to read makes it refuse the whole function, as Ghostscript 10.05.1 does for a number of 256 characters or more.
      if (value.kind === 'reference' && !document.objects.spelling(value.objectNumber).regular) {
        throw new ParseError('an object of a tint transform is not regularly written', 0);
      }
      const object = document.objects.deref(value);
      if (object?.kind !== 'stream') {
        return object ?? { kind: 'null' };
      }
      const data = decodedData(document, object);
      if (typeof data === 'string') {
        throw new ParseError(`a tint transform cannot be decoded: ${data}`, 0);
      }
      const decoded: PdfObject = { kind: 'stream', dictionary: object.dictionary, data };
      streams.set(decoded, data);
      return decoded;
    };
    // Each object is read and decoded once, for the function and for its bounds.
    const resolve: FunctionResolver = value => {
      const key = value.kind === 'reference' ? `${String(value.objectNumber)} ${String(value.generation)}` : undefined;
      const known = key === undefined ? undefined : resolved.get(key);
      if (known !== undefined) {
        return known;
      }
      const object = decode(value);
      if (key !== undefined) {
        resolved.set(key, object);
      }
      return object;
    };
    const value = space.items[3];
    let built: Built | undefined;
    try {
      const evaluate = value === undefined ? undefined : createPdfFunctionReader(resolve)(value);
      built =
        evaluate === undefined || value === undefined
          ? undefined
          : {
              evaluate,
              bounded: createBoundedFunctionReader(resolve)(value),
              cost: EVALUATION_BYTES + evaluationCost(value, resolve, streams, new Map()),
              evaluations: new Map(),
            };
    } catch (error: unknown) {
      if (!unreadable(error)) {
        throw error;
      }
    }
    this.built.set(space, built);
    return built;
  }

  /**
   * The colour that `tints` in a Separation or DeviceN space give in its alternate space (ISO 32000-1:2008, 8.6.6.4 and 8.6.6.5): the tint transform "shall be called with a tint value and shall return the corresponding colour component values", one value for each colorant.
   * Undefined for another space, a number of tints the space does not take, a transform that cannot be read or evaluated or gives a number of outputs the alternate space does not take, a transform outside the regular class of `createBoundedFunctionReader` or a tint it does not admit, a transform with an indirect object that is not regularly written, and a component that `agrees` does not accept. A transform past the limits of PDF functions, or evaluations past the operation's processed bytes, throw ResourceLimitError.
   */
  alternate(space: PdfObject | undefined, tints: ReadonlyArray<number>): AlternateColour | undefined {
    const family = colorSpaceFamily(this.read, space);
    if (space?.kind !== 'array' || (family !== 'Separation' && family !== 'DeviceN')) {
      return undefined;
    }
    const colorants = this.read(space.items[1]);
    const inputs = family === 'Separation' ? 1 : colorants?.kind === 'array' ? colorants.items.length : 0;
    const alternate = this.read(space.items[2]);
    const ranges = componentRanges(this.read, alternate);
    const transform = this.transform(space);
    if (tints.length !== inputs || ranges === undefined || transform === undefined) {
      return undefined;
    }
    const evaluation = this.evaluation(transform, tints);
    if (evaluation === undefined) {
      return undefined;
    }
    const { outputs, bounded } = evaluation;
    if (outputs.length * 2 !== ranges.length || bounded?.length !== outputs.length) {
      return undefined;
    }
    const components = [...outputs];
    const agreed = components.every((value, index) => agrees(value, bounded[index], ranges[index * 2] ?? 0, ranges[index * 2 + 1] ?? 1));
    return agreed ? { space: alternate, components } : undefined;
  }

  // The transform's evaluation at the tints: the one kept, or a new one, charged to the operation and kept while the instance holds fewer than its limits; a function is the same for the same tints, so a kept evaluation is the one evaluating again gives.
  private evaluation(transform: Built, tints: ReadonlyArray<number>): Evaluation | undefined {
    const key = tintsKey(tints);
    const known = transform.evaluations.get(key);
    if (known !== undefined || transform.evaluations.has(key)) {
      return known;
    }
    currentMeter().charge(transform.cost);
    let outputs: ReadonlyArray<number> | undefined;
    try {
      outputs = transform.evaluate(tints);
    } catch (error: unknown) {
      if (!unreadable(error)) {
        throw error;
      }
    }
    let evaluation: Evaluation | undefined;
    if (outputs !== undefined) {
      const bounds = tints.map(tint => boundedReal(tint));
      evaluation = { outputs, bounded: bounds.every(value => value !== undefined) ? transform.bounded(bounds) : undefined };
    }
    const numbers = tints.length + (evaluation === undefined ? 0 : evaluation.outputs.length + 2 * (evaluation.bounded?.length ?? 0));
    if (this.evaluations < MAX_EVALUATIONS && this.numbers + numbers <= MAX_EVALUATION_NUMBERS) {
      this.evaluations++;
      this.numbers += numbers;
      transform.evaluations.set(key, evaluation);
    }
    return evaluation;
  }
}
