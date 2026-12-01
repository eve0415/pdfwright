import type { DocumentInternals } from '../document/documentInternals.ts';
import type { BoundedFunction } from '../function/boundedFunction.ts';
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

/** A built tint transform, the same on bounds, and the bytes each evaluation charges to the operation: the length of every Type 4 program in it and 2^m × n for every sampled function of m inputs and n outputs, the work an evaluation can do beyond its outputs. */
interface Built {
  readonly evaluate: PdfFunction;
  readonly bounded: BoundedFunction;
  readonly cost: number;
}

const FUNCTION_TYPE = pdfName('FunctionType').bytes;
// How far apart, as a part of a component's range, renderers may compute a component that is reported.
const NEAR = 2 ** -12;
const SIZE = pdfName('Size').bytes;
const RANGE = pdfName('Range').bytes;

/** Evaluates the tint transforms of Separation and DeviceN colour spaces, building each space's function once and charging each evaluation to the operation's processed bytes. */
export class TintTransforms {
  private readonly document: DocumentInternals;
  private readonly read: ObjectReader;
  private readonly built = new WeakMap<PdfObject, Built | undefined>();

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
    let cost = 0;
    const resolved = new Map<string, PdfObject>();
    // 7.10.5: a Type 4 function is a stream whose data is a program without loops, so an evaluation executes at most its operators; 7.10.2: a sampled function interpolates between the 2^m samples around its input for each output. A stream that cannot be decoded is a function that cannot be read.
    const decode = (value: PdfDirectObject): PdfObject => {
      const object = document.objects.deref(value);
      if (object?.kind !== 'stream') {
        return object ?? { kind: 'null' };
      }
      const data = decodedData(document, object);
      if (typeof data === 'string') {
        throw new ParseError(`a tint transform cannot be decoded: ${data}`, 0);
      }
      const type = numberOf(document.objects.deref(object.dictionary.get(FUNCTION_TYPE)));
      if (type === 4) {
        cost += data.length;
      } else if (type === 0) {
        const inputs = document.objects.deref(object.dictionary.get(SIZE));
        const range = document.objects.deref(object.dictionary.get(RANGE));
        cost += 2 ** Math.min(inputs?.kind === 'array' ? inputs.items.length : 0, 8) * (range?.kind === 'array' ? range.items.length / 2 : 0);
      }
      return { kind: 'stream', dictionary: object.dictionary, data };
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
      built = evaluate === undefined || value === undefined ? undefined : { evaluate, bounded: createBoundedFunctionReader(resolve)(value), cost };
    } catch (error: unknown) {
      if (!unreadable(error)) {
        throw error;
      }
    }
    this.built.set(space, built);
    return built;
  }

  /**
   * The colour that `tints` in a Separation or DeviceN space give in its alternate space (ISO 32000-1:2008, 8.6.6.4 and 8.6.6.5): the tint transform "shall be called with a tint value and shall return the corresponding colour component values", one value for each colorant, and its outputs are clipped to the alternate space's ranges.
   * Undefined for another space, a number of tints the space does not take, a transform that cannot be read or evaluated or gives a number of outputs the alternate space does not take, and a colour renderers can compute differently (see `Bounded`): a component they may put at an end of its range unless all put it at the same end, which a renderer computing in single precision, with 32-bit integers or by another rounding of PostScript round, or one that places an input on a stitching bound in the subdomain to its left, could do. A transform past the limits of PDF functions, or evaluations past the operation's processed bytes, throw ResourceLimitError.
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
    currentMeter().charge(transform.cost);
    let outputs: ReadonlyArray<number>;
    try {
      outputs = transform.evaluate(tints);
    } catch (error: unknown) {
      if (!unreadable(error)) {
        throw error;
      }
      return undefined;
    }
    const bounds = tints.map(tint => boundedReal(tint));
    const bounded = bounds.every(value => value !== undefined) ? transform.bounded(bounds) : undefined;
    if (outputs.length * 2 !== ranges.length || bounded?.length !== outputs.length) {
      return undefined;
    }
    const components = outputs.map((value, index) => Math.min(Math.max(value, ranges[index * 2] ?? 0), ranges[index * 2 + 1] ?? 1));
    // A component every arithmetic computes alike, or one they all compute strictly inside its range and within 2^-12 of the range of each other, where they differ by rounding only.
    const agreed = components.every((value, index) => {
      const minimum = ranges[index * 2] ?? 0;
      const maximum = ranges[index * 2 + 1] ?? 1;
      const { low: from = 0, high: to = 0 } = bounded[index] ?? {};
      const low = Math.min(Math.max(from, minimum), maximum);
      const high = Math.min(Math.max(to, minimum), maximum);
      return low <= value && value <= high && (low === high || (low > minimum && high < maximum && high - low <= (maximum - minimum) * NEAR));
    });
    return agreed ? { space: alternate, components } : undefined;
  }
}
