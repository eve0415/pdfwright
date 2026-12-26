import type { OperationLimits } from './operation.ts';

import { describe, expect, it } from 'vitest';

import { internalsOf, withDocumentOperation } from '../document/documentInternals.ts';
import { loadDocument } from '../document/loadDocument.ts';
import { numbersOf } from '../object/objectValues.ts';
import { pdfReference } from '../object/pdfObject.ts';
import { buildPdf } from '../testing/pdfBuilder.ts';

import { chargeItems, operationMemo } from './itemWork.ts';
import { currentMeter, OperationScopeError, stopCheck, withOperation } from './operation.ts';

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

// A reader through a memo of its own that notes each read, whose values are as many bytes long as given.
const counting = (): { readonly read: (object: object, value: string, bytes?: number, revision?: number) => string; readonly reads: Array<string> } => {
  const reads: Array<string> = [];
  const memo = operationMemo<{ readonly text: string; readonly bytes: number }>(({ bytes }) => bytes);
  return {
    reads,
    read: (object, value, bytes = 0, revision = 0) =>
      memo(object, revision, () => {
        reads.push(value);
        return { text: value, bytes };
      }).text,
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
    withOperation([owner], UNLIMITED, () => {
      read(object, 'first');
      withOperation([owner], UNLIMITED, () => read(object, 'nested'));
      read(object, 'edited', 0, 1);
      read(object, 'same edit', 0, 1);
    });
    withOperation([owner], UNLIMITED, () => read(object, 'next call'));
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
        memo(object, 0, () => {
          absent++;
          return undefined;
        });
        expect(() =>
          memo(damaged, 0, () => {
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

  it('refuses to run outside an operation', () => {
    const { read } = counting();
    expect(() => read({}, 'a')).toThrow(OperationScopeError);
  });

  it('charges the items of an array that many objects of a file share once', () => {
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
    const widths = operationMemo<ReadonlyArray<number> | undefined>(numbers => 8 * (numbers?.length ?? 0));
    // Reads object 3 as each of `count` fonts naming it would, and gives what that charged after the first resolution parsed it.
    const readings = (count: number): { readonly charged: number; readonly values: Array<unknown> } =>
      withDocumentOperation(document, () => {
        const shared = pdfReference(3, 0);
        const values: Array<unknown> = [];
        objects?.deref(pdfReference(4, 0));
        objects?.deref(shared);
        const before = currentMeter().used;
        for (let font = 0; font < count; font++) {
          const array = objects?.deref(shared);
          if (objects !== undefined && array?.kind === 'array') {
            values.push(
              widths(array, objects.objectRevision, () => {
                chargeItems(array.items.length);
                return numbersOf({ objects }, array);
              }),
            );
          }
        }
        return { charged: currentMeter().used - before, values };
      });
    expect(readings(3)).toStrictEqual({
      charged: 3 * 128,
      values: [
        [7, 5, 6],
        [7, 5, 6],
        [7, 5, 6],
      ],
    });
  });
});
