import type { LoadWarning } from '../parse/loadWarning.ts';
import type { RandomAccessSource } from '../parse/sourcePages.ts';

import { expect, it } from 'vitest';

import { ByteSource } from '../parse/byteSource.ts';
import { DEFAULT_MAX_TOKEN_BYTES } from '../parse/lexer.ts';
import { DEFAULT_MAX_OBJECT_VALUES } from '../parse/parseObject.ts';
import { inOperationOf } from '../testing/inOperation.ts';
import { latin1Bytes, streamBody } from '../testing/pdfBuilder.ts';

import { defaultMaxRecoveredObjects, reconstructIndex as reconstructIndexRaw } from './recover.ts';

const reconstructIndex = inOperationOf(reconstructIndexRaw);

const isCollector = (value: unknown): value is () => void => typeof value === 'function';

// Node's process.memoryUsage takes no arguments and returns an object.
const isMemoryUsage = (value: unknown): value is () => object => typeof value === 'function';

// The heap bytes, or the bytes of array buffers, still held after two collections; the node project starts its workers with --expose-gc.
const heldBytes = (figure: 'heapUsed' | 'arrayBuffers' = 'heapUsed'): number => {
  const gc: unknown = Object.getOwnPropertyDescriptor(globalThis, 'gc')?.value;
  // Node defines globalThis.process with a getter.
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'process');
  const node: unknown = descriptor?.get === undefined ? descriptor?.value : descriptor.get.call(globalThis);
  if (!isCollector(gc) || typeof node !== 'object' || node === null || !('memoryUsage' in node) || !isMemoryUsage(node.memoryUsage)) {
    throw new Error('the node project must expose gc and process.memoryUsage');
  }
  gc();
  gc();
  const bytes: unknown = Object.getOwnPropertyDescriptor(node.memoryUsage(), figure)?.value;
  if (typeof bytes !== 'number') {
    throw new TypeError(`process.memoryUsage gives no ${figure}`);
  }
  return bytes;
};

const context = {
  warn: (): void => {
    // The files here are read whatever they report.
  },
  maxTokenBytes: DEFAULT_MAX_TOKEN_BYTES,
  maxObjectBytes: Number.POSITIVE_INFINITY,
  names: new Map<string, Uint8Array>(),
  maxNesting: 256,
  maxObjectValues: DEFAULT_MAX_OBJECT_VALUES,
  maxDecodedBytes: 1_048_576,
  maxObjectStreamMembers: 100,
  maxRecoveredObjects: defaultMaxRecoveredObjects(0),
};

it('holds at most about the first 1,024 warnings of a member span that a later member shares, however many its parse gave', () => {
  // Members 11 and 12 share one array of four names of 60,000 bytes, each NUMBER SIGN of which is a malformed escape: 240,000 warnings, which held whole take several MiB.
  const data = `[${Array.from({ length: 4 }, () => `/${'#'.repeat(60_000)}`).join(' ')}]`;
  const file = `%PDF-1.5\n3 0 obj\n${streamBody('/Type/ObjStm/N 2/First 10', `11 0 12 0 ${data}`)}\nendobj\n`;
  const held: Partial<Record<number, number>> = {};
  let warnings = 0;
  const warn = (warning: LoadWarning): void => {
    warnings++;
    // The heap at the first warning of member 11's parse, and at the first warning member 12 repeats, while the reading of the span is all that the warnings are held in.
    if (warning.objectNumber !== undefined && held[warning.objectNumber] === undefined) {
      held[warning.objectNumber] = heldBytes();
    }
  };
  reconstructIndex(new ByteSource(latin1Bytes(file)), { ...context, warn });
  const grown = (held[12] ?? Number.POSITIVE_INFINITY) - (held[11] ?? 0);
  expect([warnings, grown < 1_048_576]).toStrictEqual([2 * 240_004, true]);
});

it('lets go of the spans it keeps of an object stream once every pair of copies that reads them is compared', () => {
  // Eight object streams, each sharing one object with the stream before it: the span of a copy in the earlier stream is kept until the later stream is decoded.
  const count = 8;
  const value = `(${'a'.repeat(1_048_576)}) `;
  const streams = Array.from({ length: count }, (_, stream) => {
    const members = [stream - 1, stream].filter(shared => shared >= 0 && shared < count - 1);
    const header = members.map((shared, index) => `${String(100 + shared)} ${String(index * value.length)} `).join('');
    const dictionary = `/Type/ObjStm/N ${String(members.length)}/First ${String(header.length)}`;
    return `${String(10 + stream)} 0 obj\n${streamBody(dictionary, header + value.repeat(members.length))}\nendobj\n`;
  });
  const bytes = latin1Bytes(`%PDF-1.5\n${streams.join('')}`);
  const last = bytes.length - (streams.at(-1)?.length ?? 0);
  // The array buffers held each time the last stream is read from its start; the final such read is the one that decodes it again to compare its copy.
  const held: Array<number> = [];
  const source: RandomAccessSource = {
    byteLength: bytes.length,
    read: (offset, target) => {
      if (offset <= last && last < offset + target.length) {
        held.push(heldBytes('arrayBuffers'));
      }
      target.set(bytes.subarray(offset, offset + target.length));
      return target.length;
    },
  };
  const before = heldBytes('arrayBuffers');
  const { index, ambiguous } = reconstructIndex(new ByteSource(source, { pageBytes: 65_536, cacheBytes: 0 }), {
    ...context,
    maxDecodedBytes: 4_194_304,
  });
  // Kept for all seven streams before the last, the spans alone would take 7 MiB.
  const grown = (held.at(-1) ?? Number.POSITIVE_INFINITY) - before;
  expect([ambiguous, [...index.inUse()].length, grown < 5_242_880]).toStrictEqual([[], count * 2 - 1, true]);
});
