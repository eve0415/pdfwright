export { OUTPUT_REVISION } from './outputRevision.ts';
export { saveIllustratorPdf, writeIllustratorPdf } from './writeIllustratorPdf.ts';
export type { WriteIllustratorPdfOptions } from './writeIllustratorPdf.ts';
export { attachIllustratorData } from './attachIllustratorData.ts';
export type { AttachIllustratorDataOptions, AttachIllustratorDataResult } from './attachIllustratorData.ts';
export { readIllustratorPdf } from './read/readIllustratorPdf.ts';
export type { AffineMatrix } from './geometry/transform.ts';
export { convertPageToItems } from './convert/convertPageToItems.ts';
export type { Approximation, ConvertPageToItemsOptions, PageItems, PagePlacement, PlacedItems, RefusedConstruct } from './convert/pageItems.ts';
export { outlineText } from './text/outlineText.ts';
export type { OutlineTextOptions } from './text/outlineText.ts';
export { IllustratorUnsupportedFeatureError } from './error/illustratorUnsupportedFeatureError.ts';
export type { IllustratorUnsupportedFeatureReason } from './error/illustratorUnsupportedFeatureError.ts';
export { IllustratorValidationError } from './error/illustratorValidationError.ts';
export type { IllustratorValidationReason } from './error/illustratorValidationError.ts';
export { IllustratorParseError } from './error/illustratorParseError.ts';
export type { IllustratorParseReason } from './error/illustratorParseError.ts';
export { IllustratorResourceLimitError } from './error/illustratorResourceLimitError.ts';
export type { IllustratorResourceLimitReason } from './error/illustratorResourceLimitError.ts';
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
  LinearGradient,
  LineCap,
  LineJoin,
  ObjectTransparency,
  PageText,
  Paint,
  PathGeometry,
  PathItem,
  Point,
  ProcessSwatch,
  RadialGradient,
  RasterBounds,
  RasterFields,
  RasterItem,
  RasterMatrix,
  RasterPlacement,
  RasterSamples,
  Segment,
  SpotColor,
  Stroke,
  Subpath,
} from './model/illustratorDocument.ts';
export { coordinateNumber } from './geometry/coordinateNumber.ts';
export type { NativeCompression, ZstandardCompressor } from './zstd/frame.ts';
