import type { PdfDirectObject } from '../object/pdfObject.ts';
import type { TestObject } from '../testing/pdfBuilder.ts';

import { describe, expect, it } from 'vitest';

import { pdfReference } from '../object/pdfObject.ts';
import { inOperation } from '../testing/inOperation.ts';
import { textPdf } from '../testing/textPdf.ts';

import { OptionalContent } from './optionalContent.ts';

const isCollector = (value: unknown): value is () => void => typeof value === 'function';

// Node's process.memoryUsage takes no arguments and returns an object.
const isMemoryUsage = (value: unknown): value is () => object => typeof value === 'function';

// The heap and ArrayBuffer bytes still held after two collections; the node project starts its workers with --expose-gc.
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
  if (!('heapUsed' in usage) || !('arrayBuffers' in usage)) {
    throw new Error('process.memoryUsage gives no heapUsed or arrayBuffers');
  }
  const { heapUsed, arrayBuffers } = usage;
  if (typeof heapUsed !== 'number' || typeof arrayBuffers !== 'number') {
    throw new Error('process.memoryUsage gives no heapUsed or arrayBuffers');
  }
  return heapUsed + arrayBuffers;
};

const COUNT = 4000;
const FIRST = 10_000;
const GROUP = '10 0 R';

const references = (count: number): string => Array.from({ length: count }, (_, index) => `${String(FIRST + index)} 0 R`).join(' ');

const numberedFrom = (body: (index: number) => string, count: number): Array<TestObject> =>
  Array.from({ length: count }, (_, index) => ({ number: FIRST + index, body: body(index) }));

interface Shape {
  readonly catalog: string;
  readonly objects: ReadonlyArray<TestObject>;
  readonly values: ReadonlyArray<PdfDirectObject>;
}

// What one reader holds for each of `count` entries once it has read every value of the shape: the bytes held with the reader, less those held once it is released, which leaves the document and the objects it keeps parsed; the least of three samples, since collection only ever adds to what a sample reads.
const heldPerEntry = ({ catalog, objects, values }: Shape, count: number): number => {
  const document = textPdf({ pages: [{}], objects: [{ number: 10, body: '<</Type/OCG/Name(A)>>' }, ...objects], catalog });
  // The bytes held while a reader that has read every value is still held; it is released when this returns.
  const heldWithReader = (): number => {
    const reader = new OptionalContent(document);
    const visibilities = inOperation(() => values.map(value => reader.membership(value).visibility));
    const held = heldBytes();
    return visibilities.length === values.length && reader.membership(undefined).visibility === 'none' ? held : Number.NaN;
  };
  const sample = (): number => heldWithReader() - heldBytes();
  sample();
  return Math.min(sample(), sample(), sample()) / count;
};

const listed = (groups: string, configuration = ''): string => `/OCProperties<</OCGs[${groups}]/D<<${configuration}>>>>`;

describe('what an optional content reader keeps for the call', () => {
  it('keeps the message of an object that cannot be read, not the error raised for it', () => {
    // Keeping the error, whose stack it keeps too, held about 1,690 bytes an object; the key, the message and the map entry hold about 55.
    const held = heldPerEntry(
      {
        catalog: listed(GROUP),
        objects: [...numberedFrom(() => '<</Type/OCG', COUNT), { number: 20, body: `<</Type/OCMD/OCGs[${references(COUNT)}]>>` }],
        values: [pdfReference(20, 0)],
      },
      COUNT,
    );
    expect(held).toBeLessThan(150);
  });

  it('keeps each group read as one integer beside its listed state', () => {
    // A record and a set of notes for each group held about 275 bytes a group with the configuration's state; one integer holds about 80.
    const held = heldPerEntry(
      {
        catalog: listed(references(COUNT)),
        objects: [...numberedFrom(() => '<</Type/OCG/Name(G)>>', COUNT), { number: 20, body: `<</Type/OCMD/OCGs[${references(COUNT)}]>>` }],
        values: [pdfReference(20, 0)],
      },
      COUNT,
    );
    expect(held).toBeLessThan(140);
  });

  it('keeps each visibility expression read as one integer', () => {
    // A record and a set of notes for each expression held about 280 bytes; one integer holds about 55.
    const held = heldPerEntry(
      {
        catalog: listed(GROUP),
        objects: [...numberedFrom(() => `[/And ${GROUP}]`, COUNT), { number: 20, body: `<</Type/OCMD/VE[/And ${references(COUNT)}]>>` }],
        values: [pdfReference(20, 0)],
      },
      COUNT,
    );
    expect(held).toBeLessThan(100);
  });

  it('keeps each membership dictionary that raises no warning as a reference to a membership it shares', () => {
    // A membership object of its own with a copy of the configuration's warnings held about 150 bytes a dictionary; a shared one leaves the key and the map entry, about 60.
    const held = heldPerEntry(
      {
        catalog: listed(GROUP),
        objects: numberedFrom(() => `<</Type/OCMD/OCGs ${GROUP}>>`, COUNT),
        values: Array.from({ length: COUNT }, (_, index) => pdfReference(FIRST + index, 0)),
      },
      COUNT,
    );
    expect(held).toBeLessThan(100);
  });

  it('keeps the print categories of each group as one integer', () => {
    // A set of categories for each group held about 235 bytes a group with the configuration's state; one integer holds about 75.
    const groups = references(COUNT);
    const held = heldPerEntry(
      {
        catalog: listed(groups, `/AS[<</Event/Print/Category[/Print/View]/OCGs[${groups}]>>]`),
        objects: numberedFrom(() => '<</Type/OCG/Usage<</Print<</PrintState/ON>>>>>>', COUNT),
        values: [pdfReference(FIRST, 0)],
      },
      COUNT,
    );
    expect(held).toBeLessThan(130);
  });
});
