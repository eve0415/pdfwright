import type { HeldCount } from '../error/heldCount.ts';
import type { WorkMeter } from '../error/workBudget.ts';
import type { Dereferencer, PdfStream } from '../object/objectValues.ts';
import type { StreamBytes } from '../object/streamBytes.ts';
import type { DecodeContext } from './decodeStream.ts';

import { ParseError } from '../error/parseError.ts';
import { UnsupportedFeatureError } from '../error/unsupportedFeatureError.ts';
import { currentMeter } from '../operation/operation.ts';

import { decodeStream, decodeStreamBytes, decodeToImageFilter } from './decodeStream.ts';

/** What decoding a stream needs of its document: the reads of the objects its dictionary names, the join of its spans and the limit of its decoded data. */
export interface StreamSource {
  readonly maxDecodedBytes: number;
  readonly objects: Dereferencer['objects'] & { readonly store: { readonly joinStream: NonNullable<DecodeContext['joinIdentity']> } };
}

const decode = <Data extends StreamBytes>(
  source: StreamSource,
  stream: PdfStream,
  decoder: (value: PdfStream, context: DecodeContext) => Data,
  meter: WorkMeter = currentMeter(),
  held?: HeldCount,
): Data | ParseError | UnsupportedFeatureError => {
  try {
    return decoder(stream, {
      maxDecodedBytes: source.maxDecodedBytes,
      joinIdentity: source.objects.store.joinStream,
      meter,
      warn: (): void => {
        // Flate trailer warnings leave the decoded data usable; the reader of the data reports what it lacks.
      },
      deref: value => source.objects.deref(value),
      held,
    });
  } catch (error) {
    if (error instanceof ParseError || error instanceof UnsupportedFeatureError) {
      return error;
    }
    throw error;
  }
};

const messageOf = <Data extends StreamBytes>(data: Data | ParseError | UnsupportedFeatureError): Data | string =>
  data instanceof ParseError || data instanceof UnsupportedFeatureError ? data.message : data;

/**
 * A stream's decoded data, or the reason it cannot be decoded; decoded data past `maxDecodedBytes` throws ResourceLimitError.
 * Given `held`, the decode takes through it what DecodeContext `held` takes, each buffer before it is allocated, and leaves the decoded data taken; what a decode that throws or cannot be read took stays taken too, for the caller to give back.
 */
export const decodedData = (source: StreamSource, stream: PdfStream, held?: HeldCount): Uint8Array | string =>
  messageOf(decode(source, stream, decodeStream, undefined, held));

/** A stream's decoded data as decodedData decodes it, `held` included, or the error that stopped the decoding, for a reader that reports the error's reason; decoded data past `maxDecodedBytes` throws ResourceLimitError. */
export const decodedDataOrError = (source: StreamSource, stream: PdfStream, held?: HeldCount): Uint8Array | ParseError | UnsupportedFeatureError =>
  decode(source, stream, decodeStream, undefined, held);

/** Decoded bytes for readers that can read an unfiltered stream directly from its spans; `meter`, the operation's by default, is charged the raw data and each filter's output, and the objects Filter and DecodeParms name are read under the operation's. `held` takes what decodedData takes through it, and nothing for an unfiltered stream, whose data is the document's. */
export const decodedBytes = (source: StreamSource, stream: PdfStream, meter?: WorkMeter, held?: HeldCount): StreamBytes | string =>
  messageOf(decode(source, stream, decodeStreamBytes, meter, held));

/** The data that a stream's first image filter decodes, which the filters before that one give, or the reason they cannot; charged as `decodedBytes` charges. */
export const imageFilterBytes = (source: StreamSource, stream: PdfStream): StreamBytes | string =>
  messageOf(decode(source, stream, (value, context): StreamBytes => decodeToImageFilter(value, context).data));

/** Decoded bytes as decodedBytes reads them, or the error that stopped the decoding, for a reader that reports the error's reason. */
export const decodedBytesOrError = (source: StreamSource, stream: PdfStream, meter?: WorkMeter): StreamBytes | ParseError | UnsupportedFeatureError =>
  decode(source, stream, decodeStreamBytes, meter);
