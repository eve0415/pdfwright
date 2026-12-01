import { describe, expect, it } from 'vitest';

import { isUint8Array } from '../bytes/isUint8Array.ts';
import { compareDocuments } from '../compare/compareDocuments.ts';
import { pt } from '../length/length.ts';
import { PdfDictionaryEntries, pdfInteger, pdfName } from '../object/pdfObject.ts';
import { contiguousStreamBytes } from '../object/streamBytes.ts';
import { comparison } from '../testing/byteComparison.ts';
import { inOperation } from '../testing/inOperation.ts';
import { largeFile } from '../testing/largePdf.ts';

import { internalsOf } from './documentInternals.ts';
import { loadDocument } from './loadDocument.ts';
import { createDocument } from './pdfDocument.ts';
import { rect } from './rect.ts';

const copiedBytes = (chunks: ReadonlyArray<Uint8Array>, source: Uint8Array): number =>
  chunks.filter(chunk => chunk.buffer !== source.buffer).reduce((sum, chunk) => sum + chunk.length, 0);

describe('large files', () => {
  const source = largeFile(20, 1_000_000);

  it('saves an edit of a large file incrementally without copying it', () => {
    const document = loadDocument(source);
    document.page(7).setBox('TrimBox', rect(pt(10), pt(10), pt(600), pt(780)));
    const saved = document.save();
    const reloaded = loadDocument(saved.chunks);
    expect([saved.chunks[0] === source, copiedBytes(saved.chunks, source) < 4096, reloaded.pageCount]).toStrictEqual([true, true, 20]);
    expect(compareDocuments(loadDocument(source), reloaded).differences.map(difference => difference.kind)).toStrictEqual(['page-box']);
  });

  it('saves new stream data as a view in both modes, and a reload reads it as a view of that chunk', () => {
    const data = Uint8Array.from({ length: 100_000 }, (_, index) => (index * 7) % 256);
    for (const mode of ['incremental', 'full'] as const) {
      const document = loadDocument(source);
      const reference = document.object({ kind: 'stream', dictionary: new PdfDictionaryEntries(), data });
      const saved = document.save({ mode });
      const value = inOperation(() => internalsOf(loadDocument(saved.chunks))?.objects.resolve(reference.objectNumber, reference.generation));
      const read = value?.kind === 'stream' ? value.data : undefined;
      expect([
        saved.chunks.includes(data),
        (read !== undefined && isUint8Array(read) ? read.buffer : undefined) === data.buffer,
        read !== undefined && isUint8Array(read) ? read.byteOffset : undefined,
        read?.byteLength,
      ]).toStrictEqual([true, true, 0, data.length]);
    }
  });

  it('reads a created stream back from a view of its saved chunk and rewrites it without copying it', () => {
    const data = Uint8Array.from({ length: 100_000 }, (_, index) => (index * 7) % 256);
    const created = createDocument();
    const reference = created.object({ kind: 'stream', dictionary: new PdfDictionaryEntries(), data });
    created.addPage({ mediaBox: rect(pt(0), pt(0), pt(100), pt(100)) });
    const saved = created.save();
    const reloaded = loadDocument(saved.chunks);
    const value = inOperation(() => internalsOf(reloaded)?.objects.resolve(reference.objectNumber, reference.generation));
    const rewritten = reloaded.save({ mode: 'full' });
    const viewed = rewritten.chunks.filter(chunk => chunk.buffer === data.buffer).map(chunk => [chunk.byteOffset, chunk.length]);
    expect([value?.kind === 'stream' && isUint8Array(value.data) && value.data.buffer === data.buffer, viewed]).toStrictEqual([true, [[0, data.length]]]);
    const stream = loadDocument(rewritten.chunks).get(reference);
    expect(stream.kind === 'stream' ? { ...stream, data: comparison(contiguousStreamBytes(stream.data), data) } : stream).toStrictEqual({
      kind: 'stream',
      dictionary: new PdfDictionaryEntries([[pdfName('Length').bytes, pdfInteger(data.length)]]),
      data: [data.byteLength, -1],
    });
  });

  it('rewrites a large file from views of its source', () => {
    const saved = loadDocument(source).save({ mode: 'full' });
    // Only the cross-reference data shrinks: the source's 1.3 KB classic table becomes a compressed stream.
    expect([saved.byteLength > source.length - 2048, copiedBytes(saved.chunks, source) < 8192, saved.chunks.length < 16]).toStrictEqual([true, true, true]);
  });
});
