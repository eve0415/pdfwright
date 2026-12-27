import type { EditedObjects } from '../document/editedObjects.ts';
import type { LoadedDocument } from '../document/loadDocument.ts';
import type { RevisedObjects } from './itemWork.ts';
import type { OperationLimits } from './operation.ts';

import { describe, expect, it } from 'vitest';

import { internalsOf, withDocumentOperation } from '../document/documentInternals.ts';
import { loadDocument } from '../document/loadDocument.ts';
import { numbersOf } from '../object/objectValues.ts';
import { pdfInteger, pdfReference } from '../object/pdfObject.ts';
import { buildPdf } from '../testing/pdfBuilder.ts';

import { chargeItems, operationMemo } from './itemWork.ts';
import { currentMeter, OperationScopeError, stopCheck, withOperation, WorkCountError } from './operation.ts';

const UNLIMITED = { maxProcessedBytes: Number.MAX_SAFE_INTEGER, maxImageBytes: 0 } satisfies OperationLimits;

const exhausted: unknown = expect.objectContaining({ name: 'ResourceLimitError', reason: 'max-processed-bytes' });

const inOperation = <T>(run: () => T, limits: OperationLimits = UNLIMITED): T => withOperation([{}], limits, run);

// How often shouldStop is asked during the operation, beside the ask that starts it.
const asked = (counts: ReadonlyArray<number>): number => {
  let asks = 0;
  let before = 0;
  const stops = [
    stopCheck(() => {
      asks++;
      return false;
    }),
  ];
  inOperation(
    () => {
      before = asks;
      for (const count of counts) {
        chargeItems(count);
      }
    },
    { ...UNLIMITED, stops },
  );
  return asks - before;
};

const UNEDITED = { objectRevision: 0 } as const satisfies RevisedObjects;

// A reader through a memo of its own that notes each read, whose values are as many bytes long as given.
const counting = (): {
  readonly read: (object: object, value: string, bytes?: number, objects?: RevisedObjects) => string;
  readonly reads: Array<string>;
} => {
  const reads: Array<string> = [];
  const memo = operationMemo<{ readonly text: string; readonly bytes: number }>(({ bytes }) => bytes);
  return {
    reads,
    read: (object, value, bytes = 0, objects = UNEDITED) =>
      memo(object, objects, () => {
        reads.push(value);
        return { text: value, bytes };
      }).text,
  };
};

// A document whose object 3 is an array that names object 4, the number 7, and its objects.
const sharedArray = (): { readonly document: LoadedDocument; readonly objects: EditedObjects } => {
  const { bytes } = buildPdf([
    {
      xref: 'classic',
      objects: [
        { number: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' },
        { number: 2, body: '<< /Type /Pages /Kids [] /Count 0 >>' },
        { number: 3, body: '[4 0 R 5 6]' },
        { number: 4, body: '7' },
      ],
      trailer: '/Root 1 0 R',
    },
  ]);
  const document = loadDocument(bytes);
  const objects = internalsOf(document)?.objects;
  if (objects === undefined) {
    throw new TypeError('loadDocument registered no internals');
  }
  return { document, objects };
};

const ARRAY = pdfReference(3, 0);
const NUMBER = pdfReference(4, 0);

// Reads object 3 as numbers through a memo of its own, charging its items.
const widthsReader = (): ((objects: EditedObjects) => ReadonlyArray<number> | undefined) => {
  const memo = operationMemo<ReadonlyArray<number> | undefined>(numbers => 8 * (numbers?.length ?? 0));
  return objects => {
    const array = objects.deref(ARRAY);
    if (array?.kind !== 'array') {
      throw new TypeError('object 3 is not an array');
    }
    return memo(array, objects, () => {
      chargeItems(array.items.length);
      return numbersOf({ objects }, array);
    });
  };
};

describe('chargeItems', () => {
  it('charges 128 bytes an item, as parsing one costs, and refuses the walk that passes the limit', () => {
    const limits = { ...UNLIMITED, maxProcessedBytes: 3 * 128 };
    const charged = inOperation(() => {
      chargeItems(1);
      chargeItems(0);
      chargeItems(2);
      return currentMeter().used;
    }, limits);
    expect(charged).toBe(384);
    expect(() => {
      inOperation(() => {
        chargeItems(4);
      }, limits);
    }).toThrow(exhausted);
  });

  it('asks shouldStop once the items charged reach the 65,536 bytes between two asks', () => {
    expect([asked([511]), asked([511, 1]), asked([512, 511]), asked([512, 512])]).toStrictEqual([0, 1, 1, 2]);
  });

  it.each([Number.NaN, -1, 0.5, 2 ** 53])('throws WorkCountError for the count %d and charges nothing, so that the limit still holds', count => {
    const charged = inOperation(
      () => {
        expect(() => {
          chargeItems(count);
        }).toThrow(WorkCountError);
        chargeItems(3);
        expect(() => {
          chargeItems(1);
        }).toThrow(exhausted);
        return currentMeter().used;
      },
      { ...UNLIMITED, maxProcessedBytes: 3 * 128 },
    );
    expect(charged).toBe(4 * 128);
  });

  it('refuses to run outside an operation', () => {
    expect(() => {
      chargeItems(1);
    }).toThrow(OperationScopeError);
  });
});

describe('operationMemo', () => {
  it('reads an object once in an operation, and an equal object apart from it', () => {
    const { read, reads } = counting();
    const [first, second] = [{ kind: 'null' }, { kind: 'null' }];
    const values = inOperation(() => [read(first, 'a'), read(second, 'b'), read(first, 'c'), read(second, 'd')]);
    expect({ values, reads }).toStrictEqual({ values: ['a', 'b', 'a', 'b'], reads: ['a', 'b'] });
  });

  it('reads an object again at another object revision and in another operation, and shares its values with a call nested in the operation', () => {
    const { read, reads } = counting();
    const object = {};
    const owner = {};
    const objects = { objectRevision: 0 };
    withOperation([owner], UNLIMITED, () => {
      read(object, 'first', 0, objects);
      withOperation([owner], UNLIMITED, () => read(object, 'nested', 0, objects));
      objects.objectRevision = 1;
      read(object, 'edited', 0, objects);
      read(object, 'same edit', 0, objects);
    });
    withOperation([owner], UNLIMITED, () => read(object, 'next call', 0, objects));
    expect(reads).toStrictEqual(['first', 'edited', 'next call']);
  });

  it('keeps undefined as a value, and nothing for a read that throws', () => {
    const memo = operationMemo<string | undefined>(() => 0);
    const object = {};
    const damaged = {};
    let absent = 0;
    let failed = 0;
    inOperation(() => {
      for (let time = 0; time < 2; time++) {
        memo(object, UNEDITED, () => {
          absent++;
          return undefined;
        });
        expect(() =>
          memo(damaged, UNEDITED, () => {
            failed++;
            throw new RangeError('damaged');
          }),
        ).toThrow(RangeError);
      }
    });
    expect({ absent, failed }).toStrictEqual({ absent: 1, failed: 2 });
  });

  // The memos of an operation keep 4,194,304 bytes together, and each value counts 128 bytes beside its own.
  it.each([
    { title: 'at the limit', last: 10, reads: [['a'], ['b', 'c']] },
    {
      title: 'one byte past it',
      last: 11,
      reads: [
        ['a', 'a again'],
        ['b', 'c', 'b again'],
      ],
    },
  ])('keeps the values of every memo $title, and past it only the last', ({ last, reads }) => {
    const [one, two] = [counting(), counting()];
    const [a, b, c] = [{}, {}, {}];
    inOperation(() => {
      one.read(a, 'a', 4_194_304 - 3 * 128 - 20);
      two.read(b, 'b', 10);
      two.read(c, 'c', last);
      two.read(c, 'c again');
      two.read(b, 'b again');
      one.read(a, 'a again');
    });
    expect([one.reads, two.reads]).toStrictEqual(reads);
  });

  it('keeps the last value when it is larger than the limit by itself', () => {
    const { read, reads } = counting();
    const [large, small] = [{}, {}];
    inOperation(() => {
      read(large, 'large', 8_000_000);
      read(large, 'large again');
      read(small, 'small');
      read(large, 'large after another');
    });
    expect(reads).toStrictEqual(['large', 'small', 'large after another']);
  });

  // The memos of an operation keep 4,194,304 bytes together, and each value counts 128 bytes beside its own.
  it.each([Number.NaN, -1, 0.5, 2 ** 53])('throws WorkCountError for a value of %d bytes, keeps nothing of it and holds the limit of the others', bytes => {
    const { read, reads } = counting();
    const [bad, first, second] = [{}, {}, {}];
    inOperation(() => {
      expect(() => read(bad, 'bad', bytes)).toThrow(WorkCountError);
      read(bad, 'bad again');
      read(first, 'first', 4_194_304 - 3 * 128);
      read(first, 'first again');
      read(second, 'second', 1);
      read(first, 'first after the limit');
    });
    expect(reads).toStrictEqual(['bad', 'bad again', 'first', 'second', 'first after the limit']);
  });

  it('refuses to run outside an operation', () => {
    const { read } = counting();
    expect(() => read({}, 'a')).toThrow(OperationScopeError);
  });

  it('reads an object again when an edit is made while it is read', () => {
    const { document, objects } = sharedArray();
    const memo = operationMemo<string>(() => 0);
    const reads = withDocumentOperation(document, () => {
      const object = {};
      const first = memo(object, objects, () => {
        objects.set(NUMBER, pdfInteger(8));
        return 'before the edit';
      });
      return [first, memo(object, objects, () => 'after it')];
    });
    expect(reads).toStrictEqual(['before the edit', 'after it']);
  });

  it('charges the items of an array that many objects of a file share once', () => {
    const { document, objects } = sharedArray();
    const widths = widthsReader();
    // Object 3 as each of 3 fonts naming it reads it, and what that charges once the first resolution has parsed it.
    const readings = withDocumentOperation(document, () => {
      objects.deref(NUMBER);
      objects.deref(ARRAY);
      const before = currentMeter().used;
      const values = [widths(objects), widths(objects), widths(objects)];
      return { charged: currentMeter().used - before, values };
    });
    expect(readings).toStrictEqual({
      charged: 3 * 128,
      values: [
        [7, 5, 6],
        [7, 5, 6],
        [7, 5, 6],
      ],
    });
  });

  it('reads an array again through the original once a fork read before its edit is adopted at the same revision', () => {
    const { document, objects } = sharedArray();
    const widths = widthsReader();
    const readings = withDocumentOperation(document, () => {
      const fork = objects.fork();
      const before = { revision: fork.objectRevision, values: widths(fork) };
      fork.set(NUMBER, pdfInteger(99));
      objects.adopt(fork);
      return [before, { revision: objects.objectRevision, values: widths(objects) }];
    });
    expect(readings).toStrictEqual([
      { revision: 1, values: [7, 5, 6] },
      { revision: 1, values: [99, 5, 6] },
    ]);
  });

  it('keeps what an array reads as through a fork apart from what it reads as through the original at the same revision', () => {
    const { document, objects } = sharedArray();
    const widths = widthsReader();
    const readings = withDocumentOperation(document, () => {
      const fork = objects.fork();
      fork.set(NUMBER, pdfInteger(99));
      objects.set(NUMBER, pdfInteger(1));
      objects.set(NUMBER, pdfInteger(2));
      objects.deref(ARRAY);
      const before = currentMeter().used;
      const values = [widths(fork), widths(objects), widths(fork), widths(objects)];
      return { revisions: [fork.objectRevision, objects.objectRevision], values, charged: currentMeter().used - before };
    });
    // Each of the two reads the memo runs charges the 3 items.
    expect(readings).toStrictEqual({
      revisions: [2, 2],
      charged: 2 * 3 * 128,
      values: [
        [99, 5, 6],
        [2, 5, 6],
        [99, 5, 6],
        [2, 5, 6],
      ],
    });
  });
});
