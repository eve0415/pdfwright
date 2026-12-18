import type { TextString } from '../metadata/documentInfo.ts';
import type { PdfDirectObject, PdfObject } from '../object/pdfObject.ts';
import type { OrderReading } from './optionalContentOrder.ts';

import { describe, expect, it } from 'vitest';

import { decodeTextString } from '../metadata/documentInfo.ts';
import { pdfArray, pdfInteger, pdfReference, pdfString } from '../object/pdfObject.ts';

import { readOptionalContentOrder } from './optionalContentOrder.ts';

// A reading over `objects`, keyed by object number, with groups 10 and 11 listed, that records what it counts and what it leaves out.
const reading = (objects: ReadonlyMap<number, PdfObject>) => {
  const counted: Array<number> = [];
  const decoded: Array<Uint8Array> = [];
  const leftOut: Array<'cycle' | 'not-array'> = [];
  const read: OrderReading = {
    read: (value: PdfDirectObject) => (value.kind === 'reference' ? objects.get(value.objectNumber) : value),
    count: entries => {
      counted.push(entries);
    },
    listed: reference => reference.objectNumber === 10 || reference.objectNumber === 11,
    decode: (bytes: Uint8Array): TextString => {
      decoded.push(bytes);
      return decodeTextString(bytes, 17);
    },
    leftOut: why => {
      leftOut.push(why);
    },
  };
  return { read, counted, decoded, leftOut };
};

const ten = pdfReference(10, 0);
const eleven = pdfReference(11, 0);

describe('readOptionalContentOrder', () => {
  it('keeps the bytes of each label as parsed beside its text, so that a writer can copy it', () => {
    const label = pdfString(Uint8Array.of(0xfe, 0xff, 0x5c, 0x71), 'hex');
    const { read, decoded } = reading(new Map());
    const [node] = readOptionalContentOrder(pdfArray([pdfArray([label, ten])]), read) ?? [];
    expect(node).toStrictEqual({
      kind: 'collection',
      label: { text: { text: '山', encoding: 'utf-16be', languages: [], replaced: 0 }, bytes: label.bytes },
      children: [{ kind: 'group', reference: ten, children: [] }],
    });
    expect(node?.kind === 'collection' ? node.label?.bytes : undefined).toBe(label.bytes);
    expect(decoded).toStrictEqual([label.bytes]);
  });

  it('counts the entries of each array once, a shared array included', () => {
    const shared = pdfArray([ten, eleven, pdfInteger(1)]);
    const { read, counted } = reading(new Map([[20, shared]]));
    readOptionalContentOrder(pdfArray([pdfReference(20, 0), pdfArray([pdfReference(20, 0)]), pdfReference(20, 0)]), read);
    expect(counted).toStrictEqual([3, 3, 1]);
  });

  it('tells of an array reached again while it is read and of an Order that is not an array', () => {
    const cyclic = reading(new Map([[20, pdfArray([ten, pdfReference(20, 0)])]]));
    expect(readOptionalContentOrder(pdfReference(20, 0), cyclic.read)).toStrictEqual([{ kind: 'group', reference: ten, children: [] }]);
    expect(cyclic.leftOut).toStrictEqual(['cycle']);
    const integer = reading(new Map());
    expect(readOptionalContentOrder(pdfInteger(1), integer.read)).toBeUndefined();
    expect(integer.leftOut).toStrictEqual(['not-array']);
    const absent = reading(new Map());
    expect(readOptionalContentOrder(pdfReference(30, 0), absent.read)).toBeUndefined();
    expect(absent.leftOut).toStrictEqual([]);
  });
});
