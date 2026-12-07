import type { PdfDirectObject } from '../../object/pdfObject.ts';
import type { TestObject } from '../../testing/pdfBuilder.ts';
import type { TransferReading } from './transfer.ts';

import { describe, expect, it } from 'vitest';

import { countedObject, FAILED_EVALUATION_BYTES } from '../../content/tintTransform.ts';
import { internalsOf } from '../../document/documentInternals.ts';
import { loadDocument } from '../../document/loadDocument.ts';
import { currentMeter, withOperation } from '../../document/operation.ts';
import { ParseError } from '../../error/parseError.ts';
import { ResourceLimitError } from '../../error/resourceLimitError.ts';
import { UnsupportedFeatureError } from '../../error/unsupportedFeatureError.ts';
import { PdfDictionaryEntries } from '../../object/pdfDictionaryEntries.ts';
import { pdfArray, pdfDictionary, pdfInteger, pdfLiteralString, pdfName, pdfReference, pdfString } from '../../object/pdfObject.ts';
import { inOperation } from '../../testing/inOperation.ts';
import { streamBody } from '../../testing/pdfBuilder.ts';
import { textPdfBytes } from '../../testing/textPdf.ts';
import { chargedFunction } from '../colour/renderColour.ts';

import { KEPT_TRANSFER_TABLES, TransferTables } from './transfer.ts';

// A document of `objects`, each of them parsed already, so that no reading charges for parsing.
const documentOver = (objects: ReadonlyArray<TestObject>) => {
  const internals = internalsOf(loadDocument(textPdfBytes({ pages: [{ content: '' }], objects })));
  if (internals === undefined) {
    throw new Error('the document has no internals');
  }
  inOperation(() => {
    for (const { number } of objects) {
      internals.objects.deref(pdfReference(number, 0));
    }
  });
  return internals;
};

// Reads `value` in an operation of its own, and gives the reading with the processed bytes it charged.
const charged = (tables: TransferTables, value: PdfDirectObject | undefined): { readonly reading: TransferReading; readonly bytes: number } =>
  inOperation(() => {
    const reading = tables.read(value);
    return { reading, bytes: currentMeter().used };
  });

const tableOf = (reading: TransferReading): Array<number> => {
  if (reading.kind !== 'table') {
    throw new Error(`refused: ${reading.why}`);
  }
  return [...reading.table];
};

const byByte = (output: (unit: number) => number): Array<number> => Array.from({ length: 256 }, (_, byte) => Math.round(output(byte / 255) * 255));

const IDENTITY = Array.from({ length: 256 }, (_, byte) => byte);

// 1 - x.
const INVERT = '<</FunctionType 2/Domain[0 1]/C0[1]/C1[0]/N 1>>';
// 0.2 + 0.7 x squared.
const QUADRATIC = '<</FunctionType 2/Domain[0 1]/C0[0.2]/C1[0.9]/N 2>>';
// Two outputs, 0.31 + 0.6 x and 1 - x.
const TWO_OUTPUTS = '<</FunctionType 2/Domain[0 1]/C0[0.31 1]/C1[0.91 0]/N 1>>';
// -0.3 + 1.8 x, which is below 0 for x under 1/6 and above 1 from 13/18.
const OVERSHOOT = '<</FunctionType 2/Domain[0 1]/C0[-0.3]/C1[1.5]/N 1>>';
// A sampled function of three samples, 0, 200 and 255, of a single input.
const SAMPLED = streamBody('/FunctionType 0/Domain[0 1]/Range[0 1]/Size[3]/BitsPerSample 8/Filter/ASCIIHexDecode', '00C8FF>');
// 0.4 (1 - x) as a calculator program.
const PROGRAM = streamBody('/FunctionType 4/Domain[0 1]/Range[0 1]', '{ 1 exch sub 0.4 mul }');

const functions: ReadonlyArray<TestObject> = [
  { number: 100, body: INVERT },
  { number: 101, body: QUADRATIC },
  { number: 102, body: TWO_OUTPUTS },
  { number: 103, body: OVERSHOOT },
  { number: 104, body: SAMPLED },
  { number: 105, body: PROGRAM },
];

// The refusal that names `why` and the `reason` of the error behind it.
const refusedFor = (why: string, reason: string | undefined) => {
  const named: unknown = expect.stringContaining(why);
  return { kind: 'refused', why: named, reason };
};

const dictionaryAt = (internals: ReturnType<typeof documentOver>, number: number): PdfDirectObject => {
  const object = inOperation(() => internals.objects.deref(pdfReference(number, 0)));
  if (object?.kind !== 'dictionary') {
    throw new Error(`object ${String(number)} is not a dictionary`);
  }
  return object;
};

describe('TransferTables.read of a name or of nothing', () => {
  it('reads an absent TR, a null, Identity and Default as the identity, and any other name as it with named set', () => {
    const internals = documentOver([]);
    const tables = new TransferTables(internals);
    const readings = [undefined, { kind: 'null' } as const, pdfName('Identity'), pdfName('Default'), pdfName('Foo'), pdfReference(999, 0)].map(value =>
      charged(tables, value),
    );
    expect(readings.map(({ reading }) => reading.kind === 'table' && [tableOf(reading), reading.named])).toStrictEqual([
      [IDENTITY, false],
      [IDENTITY, false],
      [IDENTITY, false],
      [IDENTITY, false],
      [IDENTITY, true],
      [IDENTITY, false],
    ]);
    expect(readings.map(({ bytes }) => bytes)).toStrictEqual([0, 0, 0, 0, 0, 0]);
    expect(tables.size).toBe(0);
  });

  it('reads a name given by a reference as the name', () => {
    const tables = new TransferTables(documentOver([{ number: 100, body: '/Foo' }]));
    const { reading } = charged(tables, pdfReference(100, 0));
    expect(reading.kind === 'table' && [tableOf(reading), reading.named]).toStrictEqual([IDENTITY, true]);
  });
});

const functionTables = () => new TransferTables(documentOver(functions));

const read = (number: number): Array<number> => tableOf(charged(functionTables(), pdfReference(number, 0)).reading);

describe('TransferTables.read of a function', () => {
  it('evaluates an exponential function at each byte over 255', () => {
    expect(read(100)).toStrictEqual(Array.from({ length: 256 }, (_, byte) => 255 - byte));
    expect(read(101)).toStrictEqual(byByte(unit => 0.2 + 0.7 * unit * unit));
  });

  it('takes the first output of a function of two outputs', () => {
    expect(read(102)).toStrictEqual(byByte(unit => 0.31 + 0.6 * unit));
  });

  it('clamps an output to 0 to 1 on both sides', () => {
    const table = read(103);
    expect(table).toStrictEqual(byByte(unit => Math.min(1, Math.max(0, -0.3 + 1.8 * unit))));
    expect([table[0], table[42], table[43], table[183], table[185], table[255]]).toStrictEqual([0, 0, 1, 253, 255, 255]);
  });

  it('evaluates a sampled function by interpolating its samples over the domain', () => {
    const samples = [0, 200, 255];
    expect(read(104)).toStrictEqual(
      Array.from({ length: 256 }, (_, byte) => {
        const position = (byte / 255) * 2;
        const below = Math.min(Math.floor(position), 1);
        const sample = samples[below] ?? 0;
        return Math.round(sample + (position - below) * ((samples[below + 1] ?? 0) - sample));
      }),
    );
  });

  it('evaluates a calculator function', () => {
    expect(read(105)).toStrictEqual(byByte(unit => 0.4 * (1 - unit)));
  });

  it('reads a direct function dictionary as it reads the same function through a reference', () => {
    const internals = documentOver(functions);
    expect(tableOf(charged(new TransferTables(internals), dictionaryAt(internals, 101)).reading)).toStrictEqual(read(101));
  });

  it('gives a table that is not named', () => {
    const { reading } = charged(functionTables(), pdfReference(100, 0));
    expect(reading.kind === 'table' && reading.named).toBe(false);
  });
});

const refusal = (objects: ReadonlyArray<TestObject>, value: PdfDirectObject): TransferReading =>
  charged(new TransferTables(documentOver(objects)), value).reading;

// What a kept error counts: 256 bytes and two for each character of its message and stack.
const errorBytes = (error: unknown): number => (error instanceof Error ? 256 + 2 * (error.message.length + (error.stack?.length ?? 0)) : Number.NaN);

// Reads `value`, which must throw, in an operation of its own, and gives the error with the processed bytes the read charged.
const thrownBy = (tables: TransferTables, value: PdfDirectObject): { readonly error: unknown; readonly bytes: number } =>
  inOperation(() => {
    try {
      tables.read(value);
    } catch (error: unknown) {
      return { error, bytes: currentMeter().used };
    }
    throw new Error('the read did not throw');
  });

describe('TransferTables.read of what cannot be a transfer function', () => {
  it('refuses a number, a string and an array, keeping nothing', () => {
    const tables = new TransferTables(documentOver([]));
    const readings = [pdfInteger(1), pdfLiteralString('Identity'), pdfArray([pdfName('Identity')])].map(value => charged(tables, value).reading);
    expect(readings).toStrictEqual(Array.from({ length: 3 }, () => refusedFor('neither a name nor a function', undefined)));
    expect(tables.size).toBe(0);
  });

  it('refuses a function of two inputs, with no reason, after charging only its build, and keeps the refusal', () => {
    const twoInputs = { number: 100, body: streamBody('/FunctionType 4/Domain[0 1 0 1]/Range[0 1]', '{ add 2 div }') };
    const internals = documentOver([twoInputs]);
    const tables = new TransferTables(internals);
    const { reading, bytes } = charged(tables, pdfReference(100, 0));
    expect(reading).toStrictEqual(refusedFor('2 inputs', undefined));
    expect(bytes).toBe(inOperation(() => (chargedFunction(internals, pdfReference(100, 0)), currentMeter().used)));
    expect(tables.size).toBe(1);
    const again = charged(tables, pdfReference(100, 0));
    expect(again).toStrictEqual({ reading, bytes: 0 });
  });

  it('refuses a function whose first evaluation fails, with the reason of its error, and charges the failure on top of all 256 evaluations, once', () => {
    const underflow = { number: 100, body: streamBody('/FunctionType 4/Domain[0 1]/Range[0 1]', '{ pop pop }') };
    const internals = documentOver([underflow]);
    const tables = new TransferTables(internals);
    const { reading, bytes } = charged(tables, pdfReference(100, 0));
    expect(reading).toStrictEqual(refusedFor('stack underflow', 'calculator-stack-underflow'));
    const build = inOperation(() => {
      const { cost } = chargedFunction(internals, pdfReference(100, 0));
      return { cost, bytes: currentMeter().used };
    });
    // The 256 evaluations are charged before the first runs, so that a function failing at its first pays for the whole table.
    expect(bytes).toBe(build.bytes + 256 * build.cost + FAILED_EVALUATION_BYTES);
    // The refusal is kept, counted at 256 bytes and two for each character of its text and reason, so that reading again builds and charges nothing.
    expect([tables.size, tables.keptBytes]).toStrictEqual([
      1,
      256 + 2 * ((reading.kind === 'refused' ? reading.why.length : 0) + 'calculator-stack-underflow'.length),
    ]);
    expect(charged(tables, pdfReference(100, 0))).toStrictEqual({ reading, bytes: 0 });
  });

  it('refuses a function whose output has the wrong dimension', () => {
    const none = { number: 100, body: streamBody('/FunctionType 4/Domain[0 1]/Range[0 1]', '{ pop }') };
    expect(refusal([none], pdfReference(100, 0))).toStrictEqual(refusedFor('evaluated', 'calculator-dimension'));
  });

  it('lets what building the function throws propagate, and throws it again from a read of the function again without building it', () => {
    const tables = new TransferTables(
      documentOver([
        { number: 100, body: '<</FunctionType 7/Domain[0 1]>>' },
        { number: 101, body: streamBody('/FunctionType 4/Domain[0 1]/Range[0 1]', '{ 1 } }') },
        // A stitching function that names itself.
        { number: 102, body: '<</FunctionType 3/Domain[0 1]/Functions[102 0 R]/Bounds[]/Encode[0 1]>>' },
      ]),
    );
    const unsupported = thrownBy(tables, pdfReference(100, 0));
    expect(unsupported.error).toBeInstanceOf(UnsupportedFeatureError);
    expect(unsupported.bytes).toBeGreaterThan(0);
    const syntax = thrownBy(tables, pdfReference(101, 0));
    expect(syntax.error).toBeInstanceOf(ParseError);
    expect(syntax.error).toStrictEqual(expect.objectContaining({ reason: 'calculator-syntax' }));
    const cycle = thrownBy(tables, pdfReference(102, 0));
    expect(cycle.error).toBeInstanceOf(ResourceLimitError);
    expect(cycle.error).toStrictEqual(expect.objectContaining({ reason: 'function-cycle' }));
    expect(tables.size).toBe(3);
    expect(tables.keptBytes).toBe(errorBytes(unsupported.error) + errorBytes(syntax.error) + errorBytes(cycle.error));
    expect([100, 101, 102].map(number => thrownBy(tables, pdfReference(number, 0)))).toStrictEqual([
      { error: unsupported.error, bytes: 0 },
      { error: syntax.error, bytes: 0 },
      { error: cycle.error, bytes: 0 },
    ]);
  });

  it('keeps nothing for a read the operation budget ends', () => {
    const tables = new TransferTables(documentOver(functions));
    const ended = withOperation([], { maxProcessedBytes: 100, maxImageBytes: Number.MAX_SAFE_INTEGER }, () => {
      try {
        tables.read(pdfReference(100, 0));
      } catch (error: unknown) {
        return error;
      }
      return undefined;
    });
    expect(ended).toBeInstanceOf(ResourceLimitError);
    expect(ended).toStrictEqual(expect.objectContaining({ reason: 'max-processed-bytes' }));
    expect(tables.size).toBe(0);
    expect(charged(tables, pdfReference(100, 0)).bytes).toBe(11 + 256 * 288);
  });
});

describe('what TransferTables.read charges', () => {
  it('charges a direct exponential function its 11 values and 256 evaluations of 288 bytes, and a second reading nothing', () => {
    const internals = documentOver(functions);
    const tables = new TransferTables(internals);
    const direct = dictionaryAt(internals, 100);
    const first = charged(tables, direct);
    const second = charged(tables, direct);
    // INVERT's dictionary, FunctionType, Domain and its 2 numbers, C0 and C1 and a number each, and N, are 10 values and the walk of its evaluation cost one more; an evaluation charges 192 and 96 for the one output.
    expect(first.bytes).toBe(11 + 256 * 288);
    expect(second.bytes).toBe(0);
    expect(tableOf(second.reading)).toStrictEqual(tableOf(first.reading));
    expect(second.reading.kind === 'table' && first.reading.kind === 'table' && second.reading.table === first.reading.table).toBe(true);
    expect(tables.size).toBe(1);
  });

  it('charges a function read through a reference the values of its object once and its evaluations, and a second reading nothing', () => {
    const tables = new TransferTables(documentOver(functions));
    const first = charged(tables, pdfReference(100, 0));
    expect(first.bytes).toBe(11 + 256 * 288);
    expect(charged(tables, pdfReference(100, 0)).bytes).toBe(0);
  });

  it('charges a name, a null and an absent TR nothing, and a refused TR kind nothing', () => {
    const tables = new TransferTables(documentOver([]));
    expect([undefined, pdfName('Identity'), pdfInteger(2)].map(value => charged(tables, value).bytes)).toStrictEqual([0, 0, 0]);
  });
});

const readAll = (tables: TransferTables, from: number, to: number): void => {
  for (let number = 100 + from; number < 100 + to; number++) {
    expect(charged(tables, pdfReference(number, 0)).bytes).toBeGreaterThan(0);
  }
};

// A direct function dictionary of `entries` and an entry the function reader ignores, a string of `pad` bytes, so that its object counts `pad` bytes more.
const padded = (entries: ReadonlyArray<readonly [string, PdfDirectObject]>, pad: number) =>
  pdfDictionary(
    new PdfDictionaryEntries([...entries.map(([key, value]) => [pdfName(key).bytes, value] as const), [pdfName('Pad').bytes, pdfString(new Uint8Array(pad))]]),
  );
const INVERT_ENTRIES = [
  ['FunctionType', pdfInteger(2)],
  ['Domain', pdfArray([pdfInteger(0), pdfInteger(1)])],
  ['C0', pdfArray([pdfInteger(1)])],
  ['C1', pdfArray([pdfInteger(0)])],
  ['N', pdfInteger(1)],
] as const;
// INVERT as a direct dictionary padded with `pad` bytes.
const paddedInvert = (pad: number) => padded(INVERT_ENTRIES, pad);
// A padded INVERT whose entry counts `bytes` in all: 512 and what its object counts.
const directCounting = (bytes: number) => paddedInvert(bytes - 512 - countedObject(paddedInvert(0)).bytes);

// A calculator function that leaves no output, so that its first evaluation fails.
const NO_OUTPUT: TestObject = { number: 200, body: streamBody('/FunctionType 4/Domain[0 1]/Range[0 1]', '{ pop }') };
// A direct stitching function of NO_OUTPUT alone, padded with `pad` bytes, which is refused at its first evaluation.
const failingStitch = (pad: number) =>
  padded(
    [
      ['FunctionType', pdfInteger(3)],
      ['Domain', pdfArray([pdfInteger(0), pdfInteger(1)])],
      ['Functions', pdfArray([pdfReference(200, 0)])],
      ['Bounds', pdfArray([])],
      ['Encode', pdfArray([pdfInteger(0), pdfInteger(1)])],
    ],
    pad,
  );

describe('the transfer tables kept', () => {
  const COUNT = KEPT_TRANSFER_TABLES + 1;
  // Object 100 + n is 0.5 + n / 1000 minus x, each its own function.
  const many: ReadonlyArray<TestObject> = Array.from({ length: COUNT }, (_, index) => ({
    number: 100 + index,
    body: `<</FunctionType 2/Domain[0 1]/C0[0.5]/C1[${String(index / 1000)}]/N 1>>`,
  }));

  it('keeps 256 tables and drops the least recently used for the next', () => {
    const tables = new TransferTables(documentOver(many));
    readAll(tables, 0, KEPT_TRANSFER_TABLES);
    expect(tables.size).toBe(256);
    // The first is used again, so that the second is the least recently used.
    expect(charged(tables, pdfReference(100, 0)).bytes).toBe(0);
    readAll(tables, KEPT_TRANSFER_TABLES, COUNT);
    expect(tables.size).toBe(256);
    expect(charged(tables, pdfReference(100, 0)).bytes).toBe(0);
    expect(charged(tables, pdfReference(100 + 2, 0)).bytes).toBe(0);
    expect(charged(tables, pdfReference(100 + KEPT_TRANSFER_TABLES, 0)).bytes).toBe(0);
    const rebuilt = charged(tables, pdfReference(101, 0));
    expect(rebuilt.bytes).toBeGreaterThan(0);
    expect(tableOf(rebuilt.reading)).toStrictEqual(byByte(unit => 0.5 + (0.001 - 0.5) * unit));
    expect(tables.size).toBe(256);
  });

  it('counts a table kept by a direct function at 512 bytes and what its object counts, keeping one of 4 MiB and not one a byte more', () => {
    const atCap = new TransferTables(documentOver([]));
    const fits = directCounting(4_194_304);
    const first = charged(atCap, fits);
    expect(tableOf(first.reading)).toStrictEqual(Array.from({ length: 256 }, (_, byte) => 255 - byte));
    expect([atCap.size, atCap.keptBytes]).toStrictEqual([1, 4_194_304]);
    expect(charged(atCap, fits).bytes).toBe(0);
    const past = new TransferTables(documentOver([]));
    const over = directCounting(4_194_304 + 1);
    const once = charged(past, over);
    expect([past.size, past.keptBytes]).toStrictEqual([0, 0]);
    // A function not kept is built and charged again at each read.
    expect(charged(past, over).bytes).toBe(once.bytes);
  });

  it('drops the least recently used tables while the kept ones would count more than 4 MiB', () => {
    const tables = new TransferTables(documentOver(functions));
    const direct = directCounting(4_194_304 - 512);
    charged(tables, pdfReference(100, 0));
    charged(tables, pdfReference(101, 0));
    expect(tables.keptBytes).toBe(1024);
    // 100 used again, so that 101 is the least recently used and the only one dropped for the direct function.
    expect(charged(tables, pdfReference(100, 0)).bytes).toBe(0);
    charged(tables, direct);
    expect([tables.size, tables.keptBytes]).toStrictEqual([2, 4_194_304]);
    expect(charged(tables, pdfReference(100, 0)).bytes).toBe(0);
    expect(charged(tables, direct).bytes).toBe(0);
    // 100 is now the least recently used, so that 101 read again drops it.
    expect(charged(tables, pdfReference(101, 0)).bytes).toBe(11 + 256 * 288);
    expect([tables.size, tables.keptBytes]).toStrictEqual([2, 4_194_304]);
    expect(charged(tables, direct).bytes).toBe(0);
    expect(charged(tables, pdfReference(100, 0)).bytes).toBe(11 + 256 * 288);
  });

  it('counts the tables of functions that are indirect objects at 512 bytes each', () => {
    const tables = new TransferTables(documentOver(many));
    readAll(tables, 0, KEPT_TRANSFER_TABLES);
    expect(tables.keptBytes).toBe(256 * 512);
  });

  it('keeps the refusal and the error of a direct function apart from the bounds, however much its object counts', () => {
    const tables = new TransferTables(documentOver([NO_OUTPUT]));
    // Each counts more than 4 MiB: a function refused at its first evaluation, and FunctionType 7, which building throws.
    const refusedFunction = failingStitch(4_194_304);
    const unsupported = padded(
      [
        ['FunctionType', pdfInteger(7)],
        ['Domain', pdfArray([pdfInteger(0), pdfInteger(1)])],
      ],
      4_194_304,
    );
    const refused = charged(tables, refusedFunction);
    expect(refused.reading).toStrictEqual(refusedFor('evaluated', 'calculator-dimension'));
    expect(refused.bytes).toBeGreaterThan(FAILED_EVALUATION_BYTES);
    const thrown = thrownBy(tables, unsupported);
    expect(thrown.error).toBeInstanceOf(UnsupportedFeatureError);
    expect([tables.size, tables.keptBytes]).toStrictEqual([0, 0]);
    expect(charged(tables, refusedFunction)).toStrictEqual({ reading: refused.reading, bytes: 0 });
    expect(thrownBy(tables, unsupported)).toStrictEqual({ error: thrown.error, bytes: 0 });
    // A table of a direct function is still counted and kept within the bounds.
    charged(tables, paddedInvert(0));
    expect(tables.size).toBe(1);
  });

  it('leaves the refusal of a direct function read again out of the kept tables beside it', () => {
    const tables = new TransferTables(documentOver([NO_OUTPUT, ...functions]));
    charged(tables, pdfReference(100, 0));
    charged(tables, pdfReference(101, 0));
    const refusedFunction = failingStitch(0);
    const first = charged(tables, refusedFunction);
    expect(charged(tables, refusedFunction)).toStrictEqual({ reading: first.reading, bytes: 0 });
    expect([tables.size, tables.keptBytes]).toStrictEqual([2, 1024]);
  });

  it('drops the refusals of direct functions when the document objects are edited', () => {
    const internals = documentOver([NO_OUTPUT, ...functions]);
    const tables = new TransferTables(internals);
    const refusedFunction = failingStitch(0);
    const first = charged(tables, refusedFunction);
    expect(charged(tables, refusedFunction).bytes).toBe(0);
    inOperation(() => {
      internals.objects.set(pdfReference(100, 0), dictionaryAt(internals, 101));
    });
    expect(charged(tables, refusedFunction)).toStrictEqual(first);
  });

  it('drops every table when the document objects are edited', () => {
    const internals = documentOver(functions);
    const tables = new TransferTables(internals);
    const before = charged(tables, pdfReference(100, 0));
    const other = charged(tables, pdfReference(101, 0));
    expect([charged(tables, pdfReference(100, 0)).bytes, charged(tables, pdfReference(101, 0)).bytes]).toStrictEqual([0, 0]);
    inOperation(() => {
      internals.objects.set(pdfReference(100, 0), dictionaryAt(internals, 101));
    });
    const after = charged(tables, pdfReference(100, 0));
    expect(after.bytes).toBe(11 + 256 * 288);
    expect(tableOf(after.reading)).toStrictEqual(tableOf(other.reading));
    expect(tableOf(after.reading)).not.toStrictEqual(tableOf(before.reading));
    // The two tables kept before the edit no longer count: only the one read since, at 512 bytes.
    expect([tables.size, tables.keptBytes]).toStrictEqual([1, 512]);
    // The table read since the edit is kept: a read of it again builds and charges nothing.
    expect(charged(tables, pdfReference(100, 0)).bytes).toBe(0);
    expect(charged(tables, pdfReference(101, 0)).bytes).toBe(11 + 256 * 288);
  });
});
