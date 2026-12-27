import type { DocumentInternals } from '../document/documentInternals.ts';
import type { LoadedDocument } from '../document/loadDocument.ts';
import type { RenderingIntent } from '../icc/iccStructure.ts';
import type { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import type { PdfDirectObject, PdfReference } from '../object/pdfObject.ts';
import type { SpotSpaces } from './convertSpots.ts';
import type { RewriteColorOptions } from './rewriteContent.ts';
import type { SampledCmykFunction } from './sampleCmykFunction.ts';
import type { SourceSpace } from './sourceSpace.ts';

import { convertedSpace, planSpot } from './convertSpots.ts';
import { convertedIndexedSpace } from './indexedSpace.ts';
import { sampledFunctions } from './stitchCmykFunction.ts';

/** The space that takes the place of the ColorSpace of a shading whose colours, which are tints or indices, stay as they are. */
export interface PlannedSpace {
  readonly write: () => PdfDirectObject;
  readonly discarded: ReadonlyArray<PdfReference>;
  /** The functions sampled for its tint transforms. */
  readonly functions: ReadonlyArray<SampledCmykFunction>;
}

interface ShadingSpaceContext {
  readonly document: LoadedDocument;
  readonly internals: DocumentInternals;
  readonly resources: PdfDictionaryEntries;
  readonly options: RewriteColorOptions;
  readonly spots: SpotSpaces;
}

/** Plans the space in the place of `value`, the ColorSpace entry of a shading painted with `intent`, which resolves to `resolved`: a Separation, DeviceN or Indexed space (ISO 32000-1:2008, 8.7.4.3, Table 78) whose alternate or base is converted, or undefined for one that needs no conversion. */
export const planShadingSpace = (
  { document, internals, resources, options, spots }: ShadingSpaceContext,
  value: PdfDirectObject,
  { resolved, intent }: { readonly resolved: SourceSpace; readonly intent: RenderingIntent },
): PlannedSpace | undefined => {
  if (resolved.kind !== 'indexed' && resolved.kind !== 'separation' && resolved.kind !== 'deviceN') {
    return undefined;
  }
  const indexed = resolved.kind === 'indexed' ? convertedIndexedSpace(options, resolved, intent) : undefined;
  if (indexed !== undefined) {
    return { write: () => indexed, discarded: value.kind === 'reference' ? [value] : [], functions: [] };
  }
  const spot = planSpot({ document, internals, resources, options, memo: spots.memo, painted: () => intent }, new Uint8Array(), value);
  if (spot === undefined) {
    return undefined;
  }
  const functions = [spot, ...spot.colorants].flatMap(({ tint }) => (tint === undefined ? [] : sampledFunctions(tint.converted)));
  return { write: () => convertedSpace(spots.writer, spot), discarded: spot.discarded, functions };
};
