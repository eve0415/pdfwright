import type { ColorTransform } from '../color/createColorTransform.ts';
import type { DocumentInternals } from '../document/documentInternals.ts';
import type { LoadedDocument } from '../document/loadDocument.ts';
import type { PdfDirectObject } from '../object/pdfObject.ts';
import type { FunctionSource, StitchedRange } from './functionSource.ts';
import type { RewriteColorOptions } from './rewriteContent.ts';
import type { SampledCmykFunction } from './sampleCmykFunction.ts';
import type { ConvertedCmykFunction, StitchedChildren } from './stitchCmykFunction.ts';

import { ValidationError } from '../error/validationError.ts';
import { pdfArray, pdfReal } from '../object/pdfObject.ts';

import { functionSources, UNKNOWN_SHAPE_GRID } from './functionSource.ts';
import { numbersIn } from './indirectNumbers.ts';
import { sampleCmykFunction } from './sampleCmykFunction.ts';
import { isStitchingFunction, stitchCmykFunction } from './stitchCmykFunction.ts';

/** The samples along each input of a function of two. */
const PLANE_GRID = 65;

const invalid = (detail: string): never => {
  throw new ValidationError(detail, 'color-space');
};

const cmyk = (transform: ColorTransform, components: ReadonlyArray<number>): Float64Array => {
  const output = new Float64Array(4);
  transform.convert(Float64Array.from(components), output);
  return output;
};

/** The Background of a shading or mesh, which holds one number for each of the `channels` of its colour space (ISO 32000-1:2008, Table 78), in DeviceCMYK, or undefined for one that has none. */
export const convertedBackground = (
  internals: DocumentInternals,
  value: PdfDirectObject | undefined,
  { what, channels, transform }: { readonly what: 'shading' | 'mesh'; readonly channels: number; readonly transform: ColorTransform },
): PdfDirectObject | undefined => {
  if (value === undefined) {
    return undefined;
  }
  const components = numbersIn(internals, value, channels) ?? invalid(`${what} Background does not hold ${String(channels)} numbers`);
  return pdfArray([...cmyk(transform, components)].map(component => pdfReal(component)));
};

/** Samples the Function entry `value` of a shading or mesh as one function that gives DeviceCMYK over `domain`, or, for a stitching function of one input, each of its subfunctions over their own Domain, so that a step at a Bound stays one (ISO 32000-1:2008, 7.10.4). */
export const convertedShadingFunction = (
  context: { readonly document: LoadedDocument; readonly options: RewriteColorOptions; readonly children: StitchedChildren },
  internals: DocumentInternals,
  config: {
    readonly value: PdfDirectObject;
    /** What the function belongs to, for the errors that one that cannot be read throws. */
    readonly what: 'shading' | 'mesh';
    readonly channels: number;
    readonly transform: ColorTransform;
    readonly dimensions: number;
    readonly domain: ReadonlyArray<number>;
    /** Text that two transforms share exactly when they are one. */
    readonly key: string;
    /** The error, in ΔE2000, above which a function of one input is sampled more finely. */
    readonly tolerance: number;
    /** The fewest samples that a function of one input is given at first. */
    readonly leastGrid: number;
  },
): ConvertedCmykFunction => {
  const { value, what, channels, transform, dimensions, domain, key, tolerance, leastGrid } = config;
  const read = functionSources(internals, `${what} Function`);
  const sampled = (fn: FunctionSource, over: ReadonlyArray<number>, range?: StitchedRange): SampledCmykFunction =>
    sampleCmykFunction({
      dimensions,
      domain: over,
      evaluate: input => cmyk(transform, range === undefined ? fn.evaluate(input) : range.clip(fn.evaluate(input))),
      evaluationBytes: fn.evaluationBytes,
      destination: context.options.outputProfile,
      lut8LabEncoding: context.options.lut8LabEncoding,
      grid: PLANE_GRID,
      // A Range that clips can put a corner anywhere.
      minimumGrid: Math.max(leastGrid, fn.minimumGrid(over), range === undefined ? 0 : UNKNOWN_SHAPE_GRID),
      midpointTolerance: tolerance,
    });
  const original = internals.objects.deref(value);
  if (dimensions === 1 && original !== undefined && isStitchingFunction(internals, original)) {
    return stitchCmykFunction(context.document, original, { children: context.children, key, channels }, (child, range) => {
      if (child.kind !== 'dictionary' && child.kind !== 'stream') {
        return invalid(`${what} stitching subfunction is invalid`);
      }
      const fn = read(child);
      return fn.domain.length === 2 ? sampled(fn, fn.domain, range) : invalid(`${what} stitching subfunction must take one input`);
    });
  }
  return sampled(read(value, channels), domain);
};
