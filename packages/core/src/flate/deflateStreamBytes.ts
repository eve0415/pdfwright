import type { StreamBytes } from '../object/streamBytes.ts';

import { streamSpans } from '../object/streamBytes.ts';

import { deflateSpans } from './deflate.ts';

/** Compresses a PDF stream's decoded bytes in span order. */
export const deflateStreamBytes = (data: StreamBytes): Uint8Array => deflateSpans(streamSpans(data));
