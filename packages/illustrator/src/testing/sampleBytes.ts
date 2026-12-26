import type { RasterSamples } from '../model/illustratorDocument.ts';

import { contiguousStreamBytes } from '@pdfwright/core';
import { inflateZlib, isUint8Array, joinFlateRuns } from '@pdfwright/core/codec';

/** The samples in one array, decompressed when they are a plane. */
export const sampleBytes = (samples: RasterSamples): Uint8Array =>
  isUint8Array(samples) ? samples : inflateZlib(contiguousStreamBytes(joinFlateRuns([samples.run])), { maxOutputBytes: samples.run.byteLength }).data;
