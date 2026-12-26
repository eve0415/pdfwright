import type { OperationLimits } from '../operation/operation.ts';
import type { EmittedPart } from '../save/emitter.ts';
import type { SaveWarning } from '../save/saveWarning.ts';

import { checkByteLength } from '../bytes/fixedBytes.ts';
import { isUint8Array } from '../bytes/isUint8Array.ts';
import { allocate, copiedBytes } from '../error/allocation.ts';
import { readInSteps, withRead } from '../operation/operation.ts';
import { emittedChunks } from '../save/emitter.ts';

/**
 * Reads a save as a stream of its bytes, from the start at every call.
 * With `owned: true` each chunk is a copy in a buffer of its own, which the reader may change or transfer, as a readable byte stream or `postMessage` does; without it a chunk can share memory with the save and its document and must stay unchanged, with its buffer attached.
 */
export interface SavedPdfStream {
  (options: { readonly owned: true }): ReadableStream<Uint8Array<ArrayBuffer>>;
  (options?: { readonly owned?: boolean }): ReadableStream<Uint8Array>;
}

// The stream of a save's chunks, `next` giving undefined after the last one.
const streamOf = (open: () => () => Uint8Array | undefined): SavedPdfStream => {
  const stream = <Chunk extends Uint8Array>(own: (chunk: Uint8Array) => Chunk): ReadableStream<Chunk> => {
    const next = open();
    return new ReadableStream<Chunk>({
      pull: controller => {
        const chunk = next();
        if (chunk === undefined) {
          controller.close();
        } else {
          controller.enqueue(own(chunk));
        }
      },
    });
  };
  function toStream(options: { readonly owned: true }): ReadableStream<Uint8Array<ArrayBuffer>>;
  function toStream(options?: { readonly owned?: boolean }): ReadableStream<Uint8Array>;
  function toStream(options?: { readonly owned?: boolean }): ReadableStream<Uint8Array> {
    return options?.owned === true ? stream(chunk => copiedBytes(chunk, 'an owned chunk')) : stream(chunk => chunk);
  }
  return toStream;
};

/**
 * A saved PDF held as ordered chunks with views of the source file, segmented stream spans, contiguous stream data of 16,384 bytes or more, and new buffers.
 * Views can share memory with later saves and with other documents that attach the same prepared image.
 * Do not change the chunks or transfer their buffers. A later save that reaches a detached buffer throws InvalidArgumentError with reason `detached-input`.
 */
export interface BufferedSavedPdf {
  readonly kind: 'buffered';
  readonly chunks: ReadonlyArray<Uint8Array>;
  readonly byteLength: number;
  /** How the file was written: as an update appended to the source, or in full. */
  readonly mode: 'incremental' | 'full';
  readonly warnings: ReadonlyArray<SaveWarning>;
  /** Joins the chunks into one new array, which doubles the memory a large file needs; an array the engine refuses to allocate throws ResourceLimitError reason `allocation-failed`. */
  toBytes: () => Uint8Array<ArrayBuffer>;
  /** Reads the same chunks, which must remain unchanged with their buffers attached, or with `owned: true` copies of them. */
  toStream: SavedPdfStream;
}

/**
 * A repeatable save whose Flate image bytes are generated, and whose bytes still in a RandomAccessSource are read from it, while `toStream` is read; `toBytes` and `chunks` materialize output, while no fixed output-size limit is imposed by this type under ISO 32000-1:2008, 7.5.
 * Bytes still in a RandomAccessSource, such as the original file of an incremental update or the unchanged objects of a full rewrite, are read again at every read, past the source's page cache, so the source must keep returning the same bytes for as long as the save is read.
 * Each read (`chunks`, `byteLength`, `toBytes`, `measureByteLength`, or one `toStream` stream) generates the output again under its own budget of the document's maxProcessedBytes, and of its maxSourceReadBytes for the bytes the read asks of a RandomAccessSource, which `byteLength` and `measureByteLength` never ask.
 * A read other than `toStream` made inside an entry of a budget on the document (`createBudget`) is charged to the budget instead.
 * The save holds its document weakly: it keeps the document alive only through a generated stream that reads the document as it is written, such as a converted image XObject. Once the document has been collected, every later read still generates the same output, under budgets of its own.
 */
export interface StreamedSavedPdf extends SaveDetails {
  readonly kind: 'streamed';
  /** Generates the whole output again on every read, as one array of chunks, which share memory with the document as a buffered save's chunks do, except bytes read from a RandomAccessSource, which are new arrays. */
  readonly chunks: ReadonlyArray<Uint8Array>;
  readonly byteLength: number;
  /** Joins newly generated chunks into one new array; an array the engine refuses to allocate throws ResourceLimitError reason `allocation-failed`. */
  readonly toBytes: () => Uint8Array<ArrayBuffer>;
  readonly toStream: SavedPdfStream;
  readonly measureByteLength: () => number;
}

/** Either buffered chunks or a repeatable streamed save, with mode and warnings; `toStream` reads the result and `toBytes` joins it under ISO 32000-1:2008, 7.5. */
export type SavedPdf = BufferedSavedPdf | StreamedSavedPdf;

/** How a file was saved, and what the save reports. */
export interface SaveDetails {
  readonly mode: 'incremental' | 'full';
  readonly warnings: ReadonlyArray<SaveWarning>;
}

const WRITTEN: SaveDetails = { mode: 'full', warnings: [] };

export const savedPdf = (input: ReadonlyArray<Uint8Array>, details: SaveDetails = WRITTEN): BufferedSavedPdf => {
  const chunks = Object.freeze([...input]);
  const byteLength = chunks.reduce((sum, chunk) => sum + checkByteLength(chunk).length, 0);
  return {
    kind: 'buffered',
    chunks,
    byteLength,
    mode: details.mode,
    warnings: Object.freeze([...details.warnings]),
    toBytes: (): Uint8Array<ArrayBuffer> => {
      const bytes = allocate(Uint8Array, byteLength, 'the saved PDF');
      let offset = 0;
      for (const chunk of chunks) {
        bytes.set(checkByteLength(chunk), offset);
        offset += chunk.length;
      }
      return bytes;
    },
    toStream: streamOf(() => {
      let index = 0;
      return () => {
        const chunk = chunks[index++];
        return chunk === undefined ? undefined : checkByteLength(chunk);
      };
    }),
  };
};

/** What a streamed save reads with: its document, whose running budget entry a synchronous read charges, and the limits each read has outside one, among them the document's maxSourceReadBytes, which every byte a read asks of the source counts against. */
export interface StreamedReads extends OperationLimits {
  readonly owner: object;
  readonly maxSourceReadBytes: number;
}

/**
 * A repeatable save of `parts` whose output is generated as the reader consumes it; it holds its document weakly, so that the save itself does not keep the document alive.
 * Each read generates the produced parts again and reads the source parts again from the source; `byteLength` and `measureByteLength` generate the produced parts and add the lengths of the others without reading the source.
 */
export const streamedPdf = (parts: ReadonlyArray<EmittedPart>, details: SaveDetails & StreamedReads): StreamedSavedPdf => {
  // No closure below may hold `details`, which holds the document.
  const owner = new WeakRef(details.owner);
  const limits = {
    maxProcessedBytes: details.maxProcessedBytes,
    maxImageBytes: details.maxImageBytes,
    maxSourceReadBytes: details.maxSourceReadBytes,
    stops: details.stops,
  };
  const generate = (): Generator<Uint8Array> => emittedChunks(parts);
  // A synchronous read generates the whole output in one step, charged to an entry of a budget on the document when one is running. Every running entry or cap holds its documents, so a document that has been collected has none, and the read has budgets of its own, as it would outside an entry.
  const read = <T>(run: () => T): T => {
    const held = owner.deref();
    return withRead(held === undefined ? [] : [held], limits, run);
  };
  const length = (): number =>
    read(() => {
      let total = 0;
      for (const part of parts) {
        if (isUint8Array(part) || !('produce' in part)) {
          total += part.length;
        } else {
          for (const chunk of part.produce()) {
            total += chunk.length;
          }
        }
      }
      return total;
    });
  return {
    kind: 'streamed',
    mode: details.mode,
    warnings: Object.freeze([...details.warnings]),
    get chunks(): ReadonlyArray<Uint8Array> {
      return read(() => [...generate()]);
    },
    get byteLength(): number {
      return length();
    },
    toBytes: (): Uint8Array<ArrayBuffer> => {
      const chunks = read(() => [...generate()]);
      const bytes = allocate(
        Uint8Array,
        chunks.reduce((sum, chunk) => sum + chunk.length, 0),
        'the saved PDF',
      );
      let offset = 0;
      for (const chunk of chunks) {
        bytes.set(checkByteLength(chunk), offset);
        offset += chunk.length;
      }
      return bytes;
    },
    toStream: streamOf(() => {
      const iterator = readInSteps(generate, [], limits);
      return () => {
        const next = iterator.next();
        return next.done === true ? undefined : checkByteLength(next.value);
      };
    }),
    measureByteLength: length,
  };
};
