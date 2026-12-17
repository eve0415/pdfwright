import type { LoadWarning } from '../parse/loadWarning.ts';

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

// The heap bytes still held after two collections; the node project starts its workers with --expose-gc.
const heldBytes = (): number => {
  const gc: unknown = Object.getOwnPropertyDescriptor(globalThis, 'gc')?.value;
  // Node defines globalThis.process with a getter.
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'process');
  const node: unknown = descriptor?.get === undefined ? descriptor?.value : descriptor.get.call(globalThis);
  if (!isCollector(gc) || typeof node !== 'object' || node === null || !('memoryUsage' in node) || !isMemoryUsage(node.memoryUsage)) {
    throw new Error('the node project must expose gc and process.memoryUsage');
  }
  gc();
  gc();
  const usage = node.memoryUsage();
  if (!('heapUsed' in usage) || typeof usage.heapUsed !== 'number') {
    throw new Error('process.memoryUsage gives no heapUsed');
  }
  return usage.heapUsed;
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
  reconstructIndex(new ByteSource(latin1Bytes(file)), {
    warn,
    maxTokenBytes: DEFAULT_MAX_TOKEN_BYTES,
    maxObjectBytes: Number.POSITIVE_INFINITY,
    names: new Map(),
    maxNesting: 256,
    maxObjectValues: DEFAULT_MAX_OBJECT_VALUES,
    maxDecodedBytes: 1_048_576,
    maxObjectStreamMembers: 100,
    maxRecoveredObjects: defaultMaxRecoveredObjects(0),
  });
  const grown = (held[12] ?? Number.POSITIVE_INFINITY) - (held[11] ?? 0);
  expect([warnings, grown < 1_048_576]).toStrictEqual([2 * 240_004, true]);
});
