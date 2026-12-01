import type { DocumentInternals } from '../document/documentInternals.ts';
import type { PdfFunction, PdfFunctionReader } from '../function/pdfFunction.ts';
import type { PdfObject } from '../object/pdfObject.ts';
import type { ObjectReader } from './defaultColorSpace.ts';

import { ParseError } from '../error/parseError.ts';
import { decodedData } from '../font/fontValues.ts';
import { createPdfFunctionReader } from '../function/pdfFunction.ts';

import { colorSpaceFamily, componentRanges } from './defaultColorSpace.ts';
import { unreadable } from './unreadable.ts';

/** The colour a tint transform gives: the alternate space, as read, and its components. */
export interface AlternateColour {
  readonly space: PdfObject | undefined;
  readonly components: ReadonlyArray<number>;
}

/** Evaluates the tint transforms of Separation and DeviceN colour spaces, building each space's function once. */
export class TintTransforms {
  private readonly read: ObjectReader;
  private readonly functions: PdfFunctionReader;
  private readonly built = new WeakMap<PdfObject, PdfFunction | undefined>();

  constructor(document: DocumentInternals, read: ObjectReader) {
    this.read = read;
    // 7.10.5: a Type 4 function is a stream, whose data is the program; a stream that cannot be decoded is a function that cannot be read.
    this.functions = createPdfFunctionReader(value => {
      const object = document.objects.deref(value);
      if (object?.kind !== 'stream') {
        return object ?? { kind: 'null' };
      }
      const data = decodedData(document, object);
      if (typeof data === 'string') {
        throw new ParseError(`a tint transform cannot be decoded: ${data}`, 0);
      }
      return { kind: 'stream', dictionary: object.dictionary, data };
    });
  }

  // The space's tint transform, built once whether or not it can be read: a function that fails to build is not kept by the function reader, and building it again on every call would count its objects again.
  private transform(space: PdfObject & { readonly kind: 'array' }): PdfFunction | undefined {
    if (this.built.has(space)) {
      return this.built.get(space);
    }
    const value = space.items[3];
    let built: PdfFunction | undefined;
    try {
      built = value === undefined ? undefined : this.functions(value);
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
   * Undefined for another space, a number of tints the space does not take, and a transform that cannot be read or evaluated or gives a number of outputs the alternate space does not take; a transform past the limits of PDF functions throws ResourceLimitError.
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
    let outputs: ReadonlyArray<number>;
    try {
      outputs = transform(tints);
    } catch (error: unknown) {
      if (!unreadable(error)) {
        throw error;
      }
      return undefined;
    }
    if (outputs.length * 2 !== ranges.length) {
      return undefined;
    }
    return {
      space: alternate,
      components: outputs.map((value, index) => Math.min(Math.max(value, ranges[index * 2] ?? 0), ranges[index * 2 + 1] ?? 1)),
    };
  }
}
