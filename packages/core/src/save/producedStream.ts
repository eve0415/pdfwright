import type { StreamProducer } from '../document/editedObjects.ts';
import type { PdfObject } from '../object/pdfObject.ts';
import type { PdfEmitter } from './emitter.ts';
import type { MergeContext } from './mergeSerialize.ts';

import { ByteWriter } from '../bytes/byteWriter.ts';
import { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import { pdfName, pdfReference } from '../object/pdfObject.ts';
import { chargeImage } from '../operation/operation.ts';
import { STREAM_END, STREAM_START } from '../serialize/serializeObject.ts';

import { mergeSerialize } from './mergeSerialize.ts';

const LENGTH = pdfName('Length').bytes;

export interface NumberedStream {
  readonly produce: StreamProducer;
  readonly lengthNumber: number;
}

/** Numbers the Length object of each produced stream in ascending object-number order; the streams are generated, and so measured, as they are written. */
export const numberStreams = (streams: ReadonlyMap<number, StreamProducer>, firstNumber: number): ReadonlyMap<number, NumberedStream> => {
  const numbered = new Map<number, NumberedStream>();
  let number = firstNumber;
  for (const [objectNumber, produce] of [...streams].toSorted((left, right) => left[0] - right[0])) {
    numbered.set(objectNumber, { produce, lengthNumber: number++ });
  }
  return numbered;
};

/** Charges the images the streams read at their declared decoded size, in ascending object-number order, so that a save past maxImageBytes is refused before it writes anything; each stream's own charge of an image is then already made. */
export const chargeProducedImages = (streams: ReadonlyMap<number, NumberedStream>): void => {
  for (const { produce } of streams.values()) {
    for (const { image, declared } of produce.images ?? []) {
      chargeImage(image, declared);
    }
  }
};

/** ISO 32000-1:2008, 7.3.10, Example 3: the unknown stream length is an indirect integer object following its data. Returns the length of the data, which the Length object records; `measured` is that length from an earlier layout of the same save. */
export const writeProducedStream = (
  emitter: PdfEmitter,
  value: PdfObject,
  input: { stream: NumberedStream; context: MergeContext; measured?: number | undefined },
): number => {
  if (value.kind !== 'stream') {
    throw new Error('a produced object must be a stream');
  }
  const dictionary = new PdfDictionaryEntries(value.dictionary.entries());
  dictionary.set(LENGTH, pdfReference(input.stream.lengthNumber, 0));
  const writer = new ByteWriter();
  mergeSerialize(writer, { kind: 'dictionary', entries: dictionary }, input.context);
  writer.writeAscii(STREAM_START);
  emitter.view(writer.toUint8Array());
  const length = emitter.produced(input.stream.produce, input.measured);
  emitter.writer.writeAscii(STREAM_END);
  return length;
};

export const writeLengthObject = (emitter: PdfEmitter, stream: NumberedStream, length: number): void => {
  emitter.writer.writeAscii(`${String(stream.lengthNumber)} 0 obj\n${String(length)}\nendobj\n`);
};
