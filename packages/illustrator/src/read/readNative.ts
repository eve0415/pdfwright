import type { IllustratorDocument } from '../model/illustratorDocument.ts';
import type { NativeOrigin } from '../native/nativeOrigin.ts';
import type { SpotAlternates } from './nativeKeptDefinitions.ts';
import type { NativeOutline } from './nativeOutline.ts';
import type { RegistrationNames } from './nativeRegistration.ts';
import type { NativeWork } from './nativeWork.ts';
import type { SkippedNativeContent, UnsupportedNativeContent } from './skippedNativeContent.ts';
import type { PdfDate } from '@pdfwright/core';

import { ParseError } from '@pdfwright/core';

import { parseArtboards } from './nativeArtboards.ts';
import { cursorFrom } from './nativeCursor.ts';
import { gradientLibrary } from './nativeGradients.ts';
import { parseLayer } from './nativeLayer.ts';
import { outlineNative } from './nativeOutline.ts';
import { keptRegistrationName } from './nativeRegistration.ts';
import { parseNativeLiteral } from './nativeTokenizer.ts';
import { unsupported } from './nativeUnsupported.ts';
import { unboundedWork } from './nativeWork.ts';
import { skipLog } from './skippedNativeContent.ts';

export interface NativeReadResult {
  readonly document: IllustratorDocument<Uint8Array>;
  readonly nativeOrigin: NativeOrigin | undefined;
  readonly header: ReadonlyMap<string, string>;
  readonly unknownBlocks: ReadonlyArray<string>;
  readonly skipped: ReadonlyArray<SkippedNativeContent>;
}

// The setup section's markers of blocks the reader does not read. Gradient definitions are read only when a path uses them, so their marker is reported while any is unused.
const unknownSetupBlocks = (markers: ReadonlySet<string>, gradientsUsed: boolean): Array<string> =>
  [...markers].filter(marker => marker !== '%AI5_BeginPalette' && marker !== '%AI9_BeginDocumentData' && (marker !== '%AI5_BeginGradient:' || !gradientsUsed));

// The page's artwork lies between %%EndSetup and %%PageTrailer, all of it in top-level layers, as in this package's output and as observed in files saved by Illustrator 28 to 31; a record there other than a comment would be artwork no layer holds, so it is refused rather than left out unreported.
const refuseOutsideLayers = ({ layers: [first], setupEnd, outsideLayers }: NativeOutline): void => {
  // Without %%EndSetup before the first layer nothing tells setup from artwork, so the data is refused rather than read with what lies before the layer unchecked.
  if (setupEnd === undefined || (first !== undefined && setupEnd > first.start)) {
    throw unsupported('native data has no %%EndSetup before its layers', first?.start ?? 0);
  }
  if (outsideLayers !== undefined) {
    throw unsupported('native content outside a layer', outsideLayers);
  }
};

/**
 * Reads the supported native layer grammar into model coordinates, measured from the first artboard's lower-left corner wherever the native data puts it; the full PDF page date supplies the seconds and zone the native header drops.
 *
 * Content the model cannot hold is left out and counted in `skipped` by kind, or raises `IllustratorUnsupportedFeatureError` with the reason that names its kind when `unsupportedContent` is `'refuse'`. Malformed bytes, numbers and strings raise `ParseError` with their offset in the native data, other grammar outside what the reader supports raises `UnsupportedFeatureError`, groups and clipping groups nested deeper than the writer allows, more than `ARTBOARD_LIMIT` artboards and a line longer than `NATIVE_LINE_LIMIT` raise `ResourceLimitError`, as does a read past the limits of `work`, which counts the bytes and lines read and what the document read holds.
 */
export const readNative = (
  native: Uint8Array,
  lastModified: PdfDate,
  unsupportedContent: UnsupportedNativeContent = 'skip',
  work: NativeWork = unboundedWork(),
): NativeReadResult => {
  const source = { native, work };
  const outline = outlineNative(native, work);
  const { header } = outline;
  const frame = parseArtboards(source, outline);
  const { artboards, bleed } = frame;
  if (outline.openLayer !== undefined) {
    throw new ParseError('native layer is unterminated', outline.openLayer);
  }
  refuseOutsideLayers(outline);
  const log = skipLog(unsupportedContent);
  const spots: SpotAlternates = new Map();
  const registration: RegistrationNames = { first: undefined, painted: false, keptSpots: new Map(), keptSwatches: new Map(), keptGradients: new Set() };
  const gradients = gradientLibrary(source, outline);
  const layers = outline.layers.map(span => parseLayer(cursorFrom(source, span, frame), log, spots, registration, gradients));
  const title = header.get('%%Title');
  const registrationName = keptRegistrationName(registration);
  const read: IllustratorDocument<Uint8Array> = {
    artboards,
    bleed,
    layers,
    lastModified,
    title: parseNativeLiteral(title?.text ?? '()', title?.offset ?? 0),
  };
  const document = registrationName === undefined ? read : { ...read, registrationName };
  const values = new Map([...header].map(([key, line]) => [key, line.text]));
  return {
    document,
    nativeOrigin: frame.origin,
    header: values,
    unknownBlocks: unknownSetupBlocks(outline.setupMarkers, gradients.allUsed()),
    skipped: log.report(),
  };
};
