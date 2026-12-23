export { OUTPUT_REVISION } from './outputRevision.ts';
export { saveIllustratorPdf, writeIllustratorPdf } from './writeIllustratorPdf.ts';
export type { WriteIllustratorPdfOptions } from './writeIllustratorPdf.ts';
export { attachIllustratorData } from './attachIllustratorData.ts';
export type { AttachIllustratorDataOptions, AttachIllustratorDataResult } from './attachIllustratorData.ts';
export { readIllustratorPdf } from './read/readIllustratorPdf.ts';
export { convertPageToItems } from './convert/convertPageToItems.ts';
export type { Approximation, ConvertPageToItemsOptions, PageItems, PagePlacement, PlacedItems, RefusedConstruct } from './convert/convertPageToItems.ts';
export { outlineText } from './text/outlineText.ts';
export type { OutlineTextOptions } from './text/outlineText.ts';
export { IllustratorContainerError } from './read/illustratorContainerError.ts';
export type { IllustratorContainerReason } from './read/illustratorContainerError.ts';
export type { IllustratorPdfContents, ReadIllustratorPdfOptions } from './read/readIllustratorPdf.ts';
export type { NativePayloadCompression, ZstandardDecompressor } from './read/readContainer.ts';
export type { SkippedNativeContent, SkippedNativeKind, UnsupportedNativeContent } from './read/skippedNativeContent.ts';
export type { NativeCompatibility } from './native/nativeCompatibility.ts';
export type { NativeOrigin } from './native/nativeOrigin.ts';
export type {
  Anchor,
  Artboard,
  Bleed,
  ClipGroup,
  Coordinate,
  DashPattern,
  Fill,
  FillRule,
  Gradient,
  GradientPaint,
  GradientStop,
  GradientStopColor,
  Group,
  IllustratorDocument,
  Item,
  Layer,
  LineCap,
  LineJoin,
  LinearGradient,
  ObjectTransparency,
  Paint,
  PathGeometry,
  PathItem,
  Point,
  ProcessSwatch,
  RadialGradient,
  RasterBounds,
  RasterItem,
  RasterMatrix,
  RasterPlacement,
  RasterSamples,
  Segment,
  SpotColor,
  Stroke,
  Subpath,
} from './model/illustratorDocument.ts';
export { coordinateNumber } from './model/coordinateNumber.ts';
export type { NativeCompression, ZstandardCompressor } from './zstd/frame.ts';
