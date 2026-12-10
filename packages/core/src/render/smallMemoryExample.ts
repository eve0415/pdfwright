import type { LoadOptions } from '@pdfwright/core';
import type { RenderedPage, RenderPageOptions } from '@pdfwright/core/render';

import { loadDocument } from '@pdfwright/core';
import { renderPage } from '@pdfwright/core/render';

export const smallMemoryLoadOptions = {
  maxDecodedBytes: 2_097_152,
  parsedObjectCacheBytes: 1_048_576,
  maxNesting: 8,
  maxObjectValues: 16_384,
  maxObjectStreamMembers: 10_000,
  maxProcessedBytes: 67_108_864,
} as const satisfies LoadOptions;

export const smallMemoryRenderOptions = {
  maxPixels: 1_048_576,
  maxRenderBytes: 16_777_216,
  maxKeptBytes: 4_194_304,
  maxFontBytes: 4_194_304,
  maxCoefficientBytes: 4_194_304,
  maxOperations: 65_536,
  maxContentBytes: 2_097_152,
  maxGlyphs: 32_768,
  maxProcessedBytes: 67_108_864,
} as const satisfies RenderPageOptions;

export const renderInLittleMemory = (input: Uint8Array, pageIndex: number): RenderedPage =>
  renderPage(loadDocument(input, smallMemoryLoadOptions), pageIndex, smallMemoryRenderOptions);
