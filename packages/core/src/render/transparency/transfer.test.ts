import type { PdfDirectObject } from '../../object/pdfObject.ts';
import type { TestObject } from '../../testing/pdfBuilder.ts';
import type { RenderWarningReason } from '../page/renderWarnings.ts';
import type { TransferReading } from './transfer.ts';

import { describe, expect, it } from 'vitest';

import { countedObject, FAILED_EVALUATION_BYTES } from '../../content/tintTransform.ts';
import { createBudget } from '../../document/budget.ts';
import { internalsOf } from '../../document/documentInternals.ts';
import { loadDocument } from '../../document/loadDocument.ts';
import { GenerationMismatchError } from '../../error/generationMismatchError.ts';
import { ParseError } from '../../error/parseError.ts';
import { ResourceLimitError } from '../../error/resourceLimitError.ts';
import { UnsupportedFeatureError } from '../../error/unsupportedFeatureError.ts';
import { deflateZlib } from '../../flate/deflate.ts';
import { PdfDictionaryEntries } from '../../object/pdfDictionaryEntries.ts';
import { pdfArray, pdfDictionary, pdfInteger, pdfLiteralString, pdfName, pdfReference, pdfString } from '../../object/pdfObject.ts';
import { currentMeter, withOperation } from '../../operation/operation.ts';
import { inOperation } from '../../testing/inOperation.ts';
import { latin1Text, streamBody } from '../../testing/pdfBuilder.ts';
import { textPdfBytes } from '../../testing/textPdf.ts';
import { chargedFunction } from '../colour/renderColour.ts';
import { renderPage } from '../renderPage.ts';

import { KEPT_TRANSFER_TABLES, TransferTables } from './transfer.ts';

// A document of `objects`, each of them parsed already and kept in a parsed-object cache of 1 GiB, so that no reading charges for parsing.
const documentOver = (objects: ReadonlyArray<TestObject>) => {
  const internals = internalsOf(loadDocument(textPdfBytes({ pages: [{ content: '' }], objects }), { parsedObjectCacheBytes: 1024 * 1024 * 1024 }));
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
    throw new Error(`refused: ${reading.why} ${String(reading.reason)}`);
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

type ErrorClass = Extract<TransferReading, { readonly kind: 'refused' }>['errorClass'];

// The refusal of a function whose build or evaluation failed with an error of the class `errorClass` and the reason `reason`.
const functionFailed = (errorClass: ErrorClass, reason: RenderWarningReason | undefined): TransferReading => ({
  kind: 'refused',
  why: 'function-failed',
  errorClass,
  reason,
});
const NOT_A_FUNCTION: TransferReading = { kind: 'refused', why: 'not-a-function', errorClass: undefined, reason: undefined };
const INPUTS: TransferReading = { kind: 'refused', why: 'inputs', errorClass: undefined, reason: undefined };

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

  it('finds the table kept for n 0 R by that reference alone, so that n 1 R is read from the document and refused as a generation mismatch', () => {
    const tables = functionTables();
    const first = charged(tables, pdfReference(100, 0));
    expect(tableOf(first.reading)).toStrictEqual(Array.from({ length: 256 }, (_, byte) => 255 - byte));
    expect(charged(tables, pdfReference(100, 0)).bytes).toBe(0);
    // The offset is that of object 100 in the document the fixture writes.
    expect(() => charged(tables, pdfReference(100, 1))).toThrow(GenerationMismatchError);
    expect(() => charged(tables, pdfReference(100, 1))).toThrow(expect.objectContaining({ offset: 239 }));
    expect(tables.size).toBe(1);
  });

  it('gives a table that is not named', () => {
    const { reading } = charged(functionTables(), pdfReference(100, 0));
    expect(reading.kind === 'table' && reading.named).toBe(false);
  });
});

const refusal = (objects: ReadonlyArray<TestObject>, value: PdfDirectObject): TransferReading =>
  charged(new TransferTables(documentOver(objects)), value).reading;

// What building `value` as a function charges in a document of its own, up to the error that refuses it where it throws one, with the cost of an evaluation where it builds.
const buildOf = (objects: ReadonlyArray<TestObject>, value: PdfDirectObject): { readonly bytes: number; readonly cost: number | undefined } => {
  const internals = documentOver(objects);
  return inOperation(() => {
    try {
      const { cost } = chargedFunction(internals, value, 4_194_304);
      return { bytes: currentMeter().used, cost };
    } catch (error: unknown) {
      if (!(error instanceof ParseError || error instanceof UnsupportedFeatureError || error instanceof ResourceLimitError)) {
        throw error;
      }
      return { bytes: currentMeter().used, cost: undefined };
    }
  });
};

describe('TransferTables.read of what cannot be a transfer function', () => {
  it('refuses a number, a string and an array, keeping nothing', () => {
    const tables = new TransferTables(documentOver([]));
    const readings = [pdfInteger(1), pdfLiteralString('Identity'), pdfArray([pdfName('Identity')])].map(value => charged(tables, value).reading);
    expect(readings).toStrictEqual([NOT_A_FUNCTION, NOT_A_FUNCTION, NOT_A_FUNCTION]);
    expect(tables.size).toBe(0);
  });

  it('refuses a function of two inputs, with no reason, after charging only its build, and keeps the refusal', () => {
    const twoInputs = { number: 100, body: streamBody('/FunctionType 4/Domain[0 1 0 1]/Range[0 1]', '{ add 2 div }') };
    const internals = documentOver([twoInputs]);
    const tables = new TransferTables(internals);
    const { reading, bytes } = charged(tables, pdfReference(100, 0));
    expect(reading).toStrictEqual(INPUTS);
    expect(bytes).toBe(inOperation(() => (chargedFunction(internals, pdfReference(100, 0), 4_194_304), currentMeter().used)));
    expect(tables.size).toBe(1);
    const again = charged(tables, pdfReference(100, 0));
    expect(again).toStrictEqual({ reading, bytes: 0 });
  });

  it.each([
    ['ParseError', 'calculator-stack-underflow', '{ pop pop }'],
    // The input and 100 values more pass the calculator's stack limit (ISO 32000-1:2008, 7.10.5.1).
    ['ResourceLimitError', 'calculator-stack-values', `{${' 1'.repeat(100)} }`],
  ] as const)(
    'refuses a function whose first evaluation fails with a %s, with its reason, and charges the failure on top of all 256 evaluations, once',
    (errorClass, reason, program) => {
      const failing = { number: 100, body: streamBody('/FunctionType 4/Domain[0 1]/Range[0 1]', program) };
      const internals = documentOver([failing]);
      const tables = new TransferTables(internals);
      const { reading, bytes } = charged(tables, pdfReference(100, 0));
      expect(reading).toStrictEqual(functionFailed(errorClass, reason));
      const build = inOperation(() => {
        const { cost } = chargedFunction(internals, pdfReference(100, 0), 4_194_304);
        return { cost, bytes: currentMeter().used };
      });
      // The 256 evaluations are charged before the first runs, so that a function failing at its first pays for the whole table.
      expect(bytes).toBe(build.bytes + 256 * build.cost + FAILED_EVALUATION_BYTES);
      // The refusal is kept, counted at 256 bytes, so that reading again builds and charges nothing.
      expect([tables.size, tables.keptBytes]).toStrictEqual([1, 256]);
      expect(charged(tables, pdfReference(100, 0))).toStrictEqual({ reading, bytes: 0 });
    },
  );

  it('refuses a function stream with an unknown filter with the UnsupportedFeatureError its decode throws, and its reason', () => {
    // ISO 32000-1:2008, 7.3.8.2, Table 5, and 7.4: Foo names no filter, so the stream's data cannot be decoded.
    const unknownFilter = { number: 100, body: streamBody('/FunctionType 0/Domain[0 1]/Range[0 1]/Size[4]/BitsPerSample 8/Filter/Foo', 'abcd') };
    const tables = new TransferTables(documentOver([unknownFilter]));
    const first = charged(tables, pdfReference(100, 0));
    expect(first.reading).toStrictEqual(functionFailed('UnsupportedFeatureError', 'stream-filter'));
    expect(charged(tables, pdfReference(100, 0))).toStrictEqual({ reading: first.reading, bytes: 0 });
  });

  it('refuses a function whose output has the wrong dimension', () => {
    const none = { number: 100, body: streamBody('/FunctionType 4/Domain[0 1]/Range[0 1]', '{ pop }') };
    expect(refusal([none], pdfReference(100, 0))).toStrictEqual(functionFailed('ParseError', 'calculator-dimension'));
  });

  it('refuses a function whose build fails, with the class and reason of its error, counting each refusal at 256 bytes, and refuses it again without building it', () => {
    const refused: ReadonlyArray<TestObject> = [
      { number: 100, body: '<</FunctionType 7/Domain[0 1]>>' },
      { number: 101, body: streamBody('/FunctionType 4/Domain[0 1]/Range[0 1]', '{ 1 } }') },
      // A stitching function that names itself.
      { number: 102, body: '<</FunctionType 3/Domain[0 1]/Functions[102 0 R]/Bounds[]/Encode[0 1]>>' },
    ];
    const tables = new TransferTables(documentOver(refused));
    const first = [100, 101, 102].map(number => charged(tables, pdfReference(number, 0)));
    expect(first.map(({ reading }) => reading)).toStrictEqual([
      functionFailed('UnsupportedFeatureError', undefined),
      functionFailed('ParseError', 'calculator-syntax'),
      functionFailed('ResourceLimitError', 'function-cycle'),
    ]);
    // Each refusal comes from the build, so that it charges what the build reads up to its error and nothing else: no evaluation is charged.
    const builds = [100, 101, 102].map(number => buildOf(refused, pdfReference(number, 0)));
    expect(builds.map(({ cost }) => cost)).toStrictEqual([undefined, undefined, undefined]);
    expect(first.map(({ bytes }) => bytes)).toStrictEqual(builds.map(({ bytes }) => bytes));
    expect([tables.size, tables.keptBytes]).toStrictEqual([3, 3 * 256]);
    expect([100, 101, 102].map(number => charged(tables, pdfReference(number, 0)))).toStrictEqual(first.map(({ reading }) => ({ reading, bytes: 0 })));
  });

  // Object 100 is a calculator function whose program has a brace too many, which building refuses, and object 101 one that leaves no output, which its first evaluation refuses.
  const unbuildable: TestObject = { number: 100, body: streamBody('/FunctionType 4/Domain[0 1]/Range[0 1]', '{ 1 } }') };
  const unevaluable: TestObject = { number: 101, body: streamBody('/FunctionType 4/Domain[0 1]/Range[0 1]', '{ pop }') };
  it.each([
    ['fails to build, read through a reference', () => pdfReference(100, 0), functionFailed('ParseError', 'calculator-syntax'), [1, 256], 'build'],
    [
      'fails at its first evaluation, read through a reference',
      () => pdfReference(101, 0),
      functionFailed('ParseError', 'calculator-dimension'),
      [1, 256],
      'evaluation',
    ],
    ['fails to build, as a direct stitching function', () => stitchOf(100, 0), functionFailed('ParseError', 'calculator-syntax'), [0, 0], 'build'],
    [
      'fails at its first evaluation, as a direct stitching function',
      () => stitchOf(101, 0),
      functionFailed('ParseError', 'calculator-dimension'),
      [0, 0],
      'evaluation',
    ],
  ] as const)(
    'gives the same refusal at the first read of a function that %s and at the next, counting it at a fixed size',
    (_, valueOf, expected, kept, stage) => {
      const tables = new TransferTables(documentOver([unbuildable, unevaluable]));
      const value = valueOf();
      const first = charged(tables, value);
      expect(first.reading).toStrictEqual(expected);
      // A build that fails charges what it read up to its error. A function that builds charges that and its 256 evaluations at once, and FAILED_EVALUATION_BYTES more for the evaluation that fails.
      const build = buildOf([unbuildable, unevaluable], value);
      expect(first.bytes).toBe(stage === 'build' ? build.bytes : build.bytes + 256 * (build.cost ?? Number.NaN) + FAILED_EVALUATION_BYTES);
      expect(charged(tables, value)).toStrictEqual({ reading: expected, bytes: 0 });
      expect([tables.size, tables.keptBytes]).toStrictEqual(kept);
    },
  );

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
    expect(charged(tables, pdfReference(100, 0)).bytes).toBe(2135 + 1 + 256 * 288);
  });
});

describe('what TransferTables.read charges', () => {
  it('charges a direct exponential function what its object counts and 256 evaluations of 288 bytes, and a second reading nothing', () => {
    const internals = documentOver(functions);
    const tables = new TransferTables(internals);
    const direct = dictionaryAt(internals, 100);
    const first = charged(tables, direct);
    const second = charged(tables, direct);
    // INVERT's object counts 2,135: its dictionary 352, its 5 keys 343 and its 9 values 1,440, FunctionType, Domain and its 2 numbers, C0 and C1 and a number each, and N; the walk of its evaluation cost charges 1, and an evaluation 192 and 96 for the one output.
    expect(first.bytes).toBe(2135 + 1 + 256 * 288);
    expect(second.bytes).toBe(0);
    expect(tableOf(second.reading)).toStrictEqual(tableOf(first.reading));
    expect(second.reading.kind === 'table' && first.reading.kind === 'table' && second.reading.table === first.reading.table).toBe(true);
    expect(tables.size).toBe(1);
  });

  it('charges a function read through a reference what its object counts and its evaluations, and a second reading nothing', () => {
    const tables = new TransferTables(documentOver(functions));
    const first = charged(tables, pdfReference(100, 0));
    expect(first.bytes).toBe(2135 + 1 + 256 * 288);
    expect(charged(tables, pdfReference(100, 0)).bytes).toBe(0);
  });

  it('charges a name, a null and an absent TR nothing, and a refused TR kind nothing', () => {
    const tables = new TransferTables(documentOver([]));
    expect([undefined, pdfName('Identity'), pdfInteger(2)].map(value => charged(tables, value).bytes)).toStrictEqual([0, 0, 0]);
  });
});

// What building one of the functions the tests of the kept tables read charges: its object counts 2,135, the walk of its evaluation cost 1, and 256 evaluations 288 each, 192 and 96 for the one output.
const EXPONENTIAL_BUILD_BYTES = 2135 + 1 + 256 * 288;

const readAll = (tables: TransferTables, from: number, to: number): void => {
  for (let number = 100 + from; number < 100 + to; number++) {
    expect(charged(tables, pdfReference(number, 0)).bytes).toBe(EXPONENTIAL_BUILD_BYTES);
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

// A calculator function that leaves no output, so that its first evaluation fails, as object 101.
const NO_OUTPUT_AT_101: TestObject = { number: 101, body: streamBody('/FunctionType 4/Domain[0 1]/Range[0 1]', '{ pop }') };
// A calculator function that leaves no output, so that its first evaluation fails.
const NO_OUTPUT: TestObject = { number: 200, body: streamBody('/FunctionType 4/Domain[0 1]/Range[0 1]', '{ pop }') };
// A direct stitching function of object `number` alone, padded with `pad` bytes.
const stitchOf = (number: number, pad: number) =>
  padded(
    [
      ['FunctionType', pdfInteger(3)],
      ['Domain', pdfArray([pdfInteger(0), pdfInteger(1)])],
      ['Functions', pdfArray([pdfReference(number, 0)])],
      ['Bounds', pdfArray([])],
      ['Encode', pdfArray([pdfInteger(0), pdfInteger(1)])],
    ],
    pad,
  );
// A direct stitching function of NO_OUTPUT alone, padded with `pad` bytes, which is refused at its first evaluation.
const failingStitch = (pad: number) => stitchOf(NO_OUTPUT.number, pad);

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
    expect(rebuilt.bytes).toBe(EXPONENTIAL_BUILD_BYTES);
    expect(tableOf(rebuilt.reading)).toStrictEqual(byByte(unit => 0.5 + (0.001 - 0.5) * unit));
    expect(tables.size).toBe(256);
  });

  it('moves a table read again to the most recently used when only two are kept, so that the other of the two is the one dropped', () => {
    const tables = new TransferTables(documentOver(many));
    // Functions 100 and 101 are A and B; A is read again, so that B is the least recently used.
    const [a, b] = [pdfReference(100, 0), pdfReference(101, 0)];
    [a, b, a].forEach(value => charged(tables, value));
    // 255 other functions fill the 256 and drop one: B, and not A.
    readAll(tables, 2, COUNT);
    expect(tables.size).toBe(256);
    // A is kept and charges nothing; B is built again, for what a build of one of these functions charges, 2,135 and 1 and 256 evaluations of 288 bytes.
    expect([a, b].map(value => charged(tables, value).bytes)).toStrictEqual([0, 75_864]);
  });

  it('keeps the table of a direct function whose build counts 4 MiB at 512 bytes and what its object counts, and refuses one whose build counts a byte more, charging what its object counts before the build', () => {
    // Building INVERT counts what its object counts and 3,072 bytes for its one function object.
    const fits = paddedInvert(4_194_304 - 3072 - countedObject(paddedInvert(0)).bytes);
    const tables = new TransferTables(documentOver([]));
    const first = charged(tables, fits);
    expect(tableOf(first.reading)).toStrictEqual(Array.from({ length: 256 }, (_, byte) => 255 - byte));
    expect([tables.size, tables.keptBytes]).toStrictEqual([1, 512 + 4_194_304 - 3072]);
    expect(charged(tables, fits).bytes).toBe(0);
    const over = paddedInvert(4_194_304 - 3072 - countedObject(paddedInvert(0)).bytes + 1);
    const refused = charged(tables, over);
    // The object, charged what it counts before the build, and the walk of the evaluation cost, 1; the function object, counted at 3,072 bytes once built, takes the count past 4 MiB and is not charged.
    expect(refused).toStrictEqual({ reading: functionFailed('ResourceLimitError', 'shading-function-bytes'), bytes: 4_194_304 + 1 - 3072 + 1 });
    expect(charged(tables, over)).toStrictEqual({ reading: refused.reading, bytes: 0 });
    expect([tables.size, tables.keptBytes]).toStrictEqual([1, 512 + 4_194_304 - 3072]);
  });

  it('drops the least recently used tables while the kept ones would count more than 4 MiB', () => {
    const tables = new TransferTables(documentOver(functions));
    // The largest table of a direct function a build allows: building it counts 4 MiB, and its entry 2,560 bytes less.
    const direct = directCounting(4_194_304 - 2560);
    const builds = functions.map(({ number }) => charged(tables, pdfReference(number, 0)).bytes);
    expect(tables.keptBytes).toBe(6 * 512);
    // 100 used again, so that 101 is the least recently used and the only one dropped for the direct function.
    expect(charged(tables, pdfReference(100, 0)).bytes).toBe(0);
    charged(tables, direct);
    expect([tables.size, tables.keptBytes]).toStrictEqual([6, 4_194_304]);
    expect([100, 102].map(number => charged(tables, pdfReference(number, 0)).bytes)).toStrictEqual([0, 0]);
    expect(charged(tables, direct).bytes).toBe(0);
    // 103 is now the least recently used, so that 101 read again drops it.
    expect(charged(tables, pdfReference(101, 0)).bytes).toBe(builds[1]);
    expect([tables.size, tables.keptBytes]).toStrictEqual([6, 4_194_304]);
    expect([100, 102].map(number => charged(tables, pdfReference(number, 0)).bytes)).toStrictEqual([0, 0]);
    expect(charged(tables, direct).bytes).toBe(0);
    expect(charged(tables, pdfReference(103, 0)).bytes).toBe(builds[3]);
  });

  it('counts the tables of functions that are indirect objects at 512 bytes each', () => {
    const tables = new TransferTables(documentOver(many));
    readAll(tables, 0, KEPT_TRANSFER_TABLES);
    expect(tables.keptBytes).toBe(256 * 512);
  });

  it('refuses a direct function whose object counts more than 4 MiB before building it, charging what its object counts, and keeps the refusal apart from the bounds', () => {
    const tables = new TransferTables(documentOver([NO_OUTPUT]));
    // Each would be refused otherwise: a function refused at its first evaluation, and FunctionType 7, which building refuses.
    const refusedFunction = failingStitch(4_194_304);
    const unsupported = padded(
      [
        ['FunctionType', pdfInteger(7)],
        ['Domain', pdfArray([pdfInteger(0), pdfInteger(1)])],
      ],
      4_194_304,
    );
    const pastBytes = functionFailed('ResourceLimitError', 'shading-function-bytes');
    expect([charged(tables, refusedFunction), charged(tables, unsupported)]).toStrictEqual([
      { reading: pastBytes, bytes: countedObject(refusedFunction).bytes },
      { reading: pastBytes, bytes: countedObject(unsupported).bytes },
    ]);
    expect([tables.size, tables.keptBytes]).toStrictEqual([0, 0]);
    expect([charged(tables, refusedFunction), charged(tables, unsupported)]).toStrictEqual([
      { reading: pastBytes, bytes: 0 },
      { reading: pastBytes, bytes: 0 },
    ]);
    // A table of a direct function is still counted and kept within the bounds.
    charged(tables, paddedInvert(0));
    expect(tables.size).toBe(1);
  });

  it('builds a direct function whose object counts 4 MiB before refusing it for what the build counts besides, and refuses one whose object counts a byte more before building it', () => {
    const internals = documentOver([NO_OUTPUT]);
    const tables = new TransferTables(internals);
    const atLimit = failingStitch(4_194_304 - countedObject(failingStitch(0)).bytes);
    const past = failingStitch(4_194_304 - countedObject(failingStitch(0)).bytes + 1);
    expect([countedObject(atLimit).bytes, countedObject(past).bytes]).toStrictEqual([4_194_304, 4_194_304 + 1]);
    const pastBytes = functionFailed('ResourceLimitError', 'shading-function-bytes');
    // The build charges the object before it starts and NO_OUTPUT, its object and its 7 bytes of data, as it reads it, besides the 7 bytes decoding the data charges; then the walk of the evaluation cost charges 3, for the two function objects and the entry of Functions, and the two function objects, counted at 3,072 bytes each once built, take the count past 4 MiB, uncharged.
    const noOutput = inOperation(() => internals.objects.deref(pdfReference(NO_OUTPUT.number, 0)));
    const built = charged(tables, atLimit);
    expect(built).toStrictEqual({ reading: pastBytes, bytes: 4_194_304 + (noOutput === undefined ? Number.NaN : countedObject(noOutput).bytes) + 7 + 7 + 3 });
    // Refused before the build, which reads nothing, charging what the object counts.
    expect(charged(tables, past)).toStrictEqual({ reading: pastBytes, bytes: 4_194_304 + 1 });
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

  it('finds the table or refusal kept for a function read through a reference without parsing the function again', () => {
    // A parsed-object cache of 0 bytes keeps only the object parsed last, so that reading object 102 drops objects 100 and 101 from it.
    const internals = internalsOf(
      loadDocument(textPdfBytes({ pages: [{ content: '' }], objects: [{ number: 100, body: INVERT }, NO_OUTPUT_AT_101, { number: 102, body: QUADRATIC }] }), {
        parsedObjectCacheBytes: 0,
      }),
    );
    if (internals === undefined) {
      throw new Error('the document has no internals');
    }
    const tables = new TransferTables(internals);
    const first = [charged(tables, pdfReference(100, 0)), charged(tables, pdfReference(101, 0))];
    expect(first.map(({ reading }) => reading.kind)).toStrictEqual(['table', 'refused']);
    inOperation(() => internals.objects.deref(pdfReference(102, 0)));
    expect([charged(tables, pdfReference(100, 0)), charged(tables, pdfReference(101, 0))]).toStrictEqual(first.map(({ reading }) => ({ reading, bytes: 0 })));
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
    expect(after.bytes).toBe(2135 + 1 + 256 * 288);
    expect(tableOf(after.reading)).toStrictEqual(tableOf(other.reading));
    expect(tableOf(after.reading)).not.toStrictEqual(tableOf(before.reading));
    // The two tables kept before the edit no longer count: only the one read since, at 512 bytes.
    expect([tables.size, tables.keptBytes]).toStrictEqual([1, 512]);
    // The table read since the edit is kept: a read of it again builds and charges nothing.
    expect(charged(tables, pdfReference(100, 0)).bytes).toBe(0);
    expect(charged(tables, pdfReference(101, 0)).bytes).toBe(2135 + 1 + 256 * 288);
  });
});

describe('what building a transfer function may count', () => {
  // Object 100 is a stitching function of PARTS functions, objects 101 on, each an indirect object, with an entry the function reader ignores, a string of `pad` bytes; part n is 1 - x over [n / PARTS, (n + 1) / PARTS], so that the whole is 1 - x.
  const PARTS = 512;
  const stitched = (pad: number): ReadonlyArray<TestObject> => {
    const ends = Array.from({ length: PARTS + 1 }, (_, index) => String(index / PARTS));
    return [
      {
        number: 100,
        body: `<</FunctionType 3/Domain[0 1]/Functions[${Array.from({ length: PARTS }, (_, index) => `${String(101 + index)} 0 R`).join(' ')}]/Bounds[${ends.slice(1, PARTS).join(' ')}]/Encode[${ends
          .slice(0, PARTS)
          .map((end, index) => `${end} ${ends[index + 1] ?? '1'}`)
          .join(' ')}]/Pad<${'00'.repeat(pad)}>>>`,
      },
      ...Array.from({ length: PARTS }, (_, index) => ({ number: 101 + index, body: INVERT })),
    ];
  };
  // What building object 100 counts: each object read through a reference at what it is counted as holding, and each of the PARTS + 1 function objects at 3,072 bytes.
  const counted = (internals: ReturnType<typeof documentOver>): number =>
    inOperation(() =>
      Array.from({ length: PARTS + 1 }, (_, index) => internals.objects.deref(pdfReference(100 + index, 0))).reduce(
        (sum, object) => sum + (object === undefined ? Number.NaN : countedObject(object).bytes),
        (PARTS + 1) * 3072,
      ),
    );

  it('builds a function of many indirect parts whose build counts 4 MiB, and refuses one whose build counts a byte more with shading-function-bytes', () => {
    const pad = 4_194_304 - counted(documentOver(stitched(0)));
    const atLimit = documentOver(stitched(pad));
    expect(counted(atLimit)).toBe(4_194_304);
    expect(tableOf(charged(new TransferTables(atLimit), pdfReference(100, 0)).reading)).toStrictEqual(Array.from({ length: 256 }, (_, byte) => 255 - byte));
    const past = documentOver(stitched(pad + 1));
    expect(counted(past)).toBe(4_194_304 + 1);
    const tables = new TransferTables(past);
    expect(charged(tables, pdfReference(100, 0)).reading).toStrictEqual(functionFailed('ResourceLimitError', 'shading-function-bytes'));
    expect([tables.size, tables.keptBytes]).toStrictEqual([1, 256]);
    // The build charges each object it reads at what it counts as it reads it, and the walk of the evaluation cost a byte for each function object and each entry of Functions; the PARTS + 1 function objects, counted at 3,072 bytes each once built, take the count past 4 MiB and are not charged, so that the refusal charges nothing more.
    const build = inOperation(() => {
      try {
        chargedFunction(past, pdfReference(100, 0), 4_194_304);
      } catch (error: unknown) {
        return { reason: error instanceof ResourceLimitError ? error.reason : undefined, bytes: currentMeter().used };
      }
      return undefined;
    });
    expect(build).toStrictEqual({ reason: 'shading-function-bytes', bytes: 4_194_304 + 1 - (PARTS + 1) * 3072 + PARTS + 1 + PARTS });
  });

  // Object 100 is a sampled function of SAMPLES zeros behind ASCIIHexDecode and FlateDecode, with an entry the function reader ignores, a string of `pad` bytes.
  const SAMPLES = 4_000_000;
  const compressed = deflateZlib(new Uint8Array(SAMPLES));
  const sampled = (pad: number): ReadonlyArray<TestObject> => [
    {
      number: 100,
      body: streamBody(
        `/FunctionType 0/Domain[0 1]/Range[0 1]/Size[${String(SAMPLES)}]/BitsPerSample 8/Filter[/ASCIIHexDecode/FlateDecode]/Pad<${'00'.repeat(pad)}>`,
        `${[...compressed].map(byte => byte.toString(16).padStart(2, '0')).join('')}>`,
      ),
    },
  ];
  // What building object 100 counts: what its object is counted as holding, every byte its filters write, the compressed bytes ASCIIHexDecode writes and the samples FlateDecode writes, and its function object at 3,072 bytes.
  const sampledCount = (internals: ReturnType<typeof documentOver>): number => {
    const object = inOperation(() => internals.objects.deref(pdfReference(100, 0)));
    return (object === undefined ? Number.NaN : countedObject(object).bytes) + compressed.length + SAMPLES + 3072;
  };

  it('counts every byte the filters of a function stream write, building one whose build counts 4 MiB and refusing one a byte more', () => {
    const pad = 4_194_304 - sampledCount(documentOver(sampled(0)));
    const atLimit = documentOver(sampled(pad));
    expect(sampledCount(atLimit)).toBe(4_194_304);
    expect(tableOf(charged(new TransferTables(atLimit), pdfReference(100, 0)).reading)).toStrictEqual(Array.from({ length: 256 }, () => 0));
    const past = documentOver(sampled(pad + 1));
    expect(sampledCount(past)).toBe(4_194_304 + 1);
    // The build charges the object what it counts and each byte the filters write as they write it, decoding charges the 2 × compressed + 1 bytes of hex data it reads, and the walk of the evaluation cost 1; the function object, counted at 3,072 bytes once built, takes the count past 4 MiB, uncharged.
    expect(charged(new TransferTables(past), pdfReference(100, 0))).toStrictEqual({
      reading: functionFailed('ResourceLimitError', 'shading-function-bytes'),
      bytes: 4_194_304 + 1 - 3072 + 2 * compressed.length + 1 + 1,
    });
  });
});

describe('what building a transfer function from a stream whose decoded samples pass what the build has left charges', () => {
  // Object 100 is a Flate sampled function of 4 MiB of zeros, 4,194,304 samples of a byte each, read by reference: its object counts a few thousand bytes of the 4 MiB the build may count, and what its filter writes passes what is left.
  const SAMPLES = 4_194_304;
  const flated: TestObject = {
    number: 100,
    body: streamBody(
      `/FunctionType 0/Domain[0 1]/Range[0 1]/Size[${String(SAMPLES)}]/BitsPerSample 8/Filter/FlateDecode`,
      latin1Text(deflateZlib(new Uint8Array(SAMPLES))),
    ),
  };

  it('refuses it with shading-function-bytes after charging what its object counts and the bytes the filter wrote before the refusal, once', () => {
    const tables = new TransferTables(documentOver([flated]));
    const first = charged(tables, pdfReference(100, 0));
    expect(first).toStrictEqual({ reading: functionFailed('ResourceLimitError', 'shading-function-bytes'), bytes: 4_198_320 });
    expect(charged(tables, pdfReference(100, 0))).toStrictEqual({ reading: first.reading, bytes: 0 });
  });
});

describe('what building a transfer function refused at the read that takes its count past 4 MiB charges', () => {
  // Object 100 is a sampled function of 4 MiB of zeros, 4,194,304 samples of a byte each, with no filter: its data counts as its own length, which with what its object counts passes the 4 MiB the build may count as the data is read. Decoding the stream charges the 4,194,304 bytes it reads, and the build charges what the object and the data count.
  it('charges the data of an unfiltered stream that takes the count past 4 MiB before it refuses the function', () => {
    const SAMPLES = 4_194_304;
    const internals = documentOver([
      { number: 100, body: streamBody(`/FunctionType 0/Domain[0 1]/Range[0 1]/Size[${String(SAMPLES)}]/BitsPerSample 8`, latin1Text(new Uint8Array(SAMPLES))) },
    ]);
    const object = inOperation(() => internals.objects.deref(pdfReference(100, 0)));
    const counted = object === undefined ? Number.NaN : countedObject(object).bytes;
    expect(charged(new TransferTables(internals), pdfReference(100, 0))).toStrictEqual({
      reading: functionFailed('ResourceLimitError', 'shading-function-bytes'),
      bytes: counted + SAMPLES + SAMPLES,
    });
  });

  // Object 100 is a stitching function of PARTS direct exponential functions of 2,000 outputs, each naming the array 101 of 2,000 zeros as both /C0 and /C1. The build counts 101 each time a function object reads it, and charges each read as it counts it, so that the read that takes the count past 4 MiB, a read of 101 again, is charged before the function is refused.
  it('charges the read of an object read again that takes the count past 4 MiB before it refuses the function', () => {
    const PARTS = 16;
    const ends = Array.from({ length: PARTS + 1 }, (_, index) => String(index / PARTS));
    const internals = documentOver([
      {
        number: 100,
        body: `<</FunctionType 3/Domain[0 1]/Functions[${Array.from({ length: PARTS }, () => '<</FunctionType 2/Domain[0 1]/C0 101 0 R/C1 101 0 R/N 1>>').join(' ')}]/Bounds[${ends.slice(1, PARTS).join(' ')}]/Encode[${Array.from({ length: PARTS }, () => '0 1').join(' ')}]>>`,
      },
      { number: 101, body: `[${Array.from({ length: 2000 }, () => '0').join(' ')}]` },
    ]);
    const [stitching, array] = inOperation(() => [100, 101].map(number => internals.objects.deref(pdfReference(number, 0))));
    const first = stitching === undefined ? Number.NaN : countedObject(stitching).bytes;
    const each = array === undefined ? Number.NaN : countedObject(array).bytes;
    // The count passes 4 MiB at the read of 101 numbered `reads`, which is one of the 2 × PARTS reads the parts make.
    const reads = Math.floor((4_194_304 - first) / each) + 1;
    expect(reads).toBeLessThan(2 * PARTS);
    expect(charged(new TransferTables(internals), pdfReference(100, 0))).toStrictEqual({
      reading: functionFailed('ResourceLimitError', 'shading-function-bytes'),
      // The function reader charges each read of 101 after its first but the last, which is refused before it, 128 bytes for each of its numbers.
      bytes: first + reads * each + (reads - 2) * 2000 * 128,
    });
  });
});

// /A and /B both name the luminosity mask object 12, whose DeviceGray group 11 fills the 2 by 1 page at 0.5 and whose TR is `transfer`; each fails, so the red fill under /A, column 0, and under /B, column 1, are drawn unmasked.
const maskedPage = (transfer: string) =>
  renderPage(
    loadDocument(
      textPdfBytes({
        pages: [
          {
            content: '/A gs 1 0 0 rg 0 0 1 1 re f /B gs 1 0 1 1 re f',
            resources: '/ExtGState<</A<</SMask 12 0 R>>/B<</SMask 12 0 R>>>>',
            entries: '/CropBox[0 0 2 1]',
          },
        ],
        objects: [
          { number: 11, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 2 1]/Group<</S/Transparency/CS/DeviceGray>>', '0.5 g 0 0 2 1 re f') },
          { number: 12, body: `<</S/Luminosity/G 11 0 R/TR ${transfer}>>` },
          // The program has a brace too many, which building the function refuses.
          { number: 13, body: streamBody('/FunctionType 4/Domain[0 1]/Range[0 1]', '{ 1 } }') },
        ],
      }),
    ),
    0,
    { size: { kind: 'resolution', pixelsPerInch: 72 } },
  );

describe('soft masks that share a transfer function that fails', () => {
  it.each([
    ['read through a reference', '13 0 R'],
    ['a direct stitching function', '<</FunctionType 3/Domain[0 1]/Functions[13 0 R]/Bounds[]/Encode[0 1]>>'],
  ])('fails both masks with the reason of the error when TR is %s', (_, transfer) => {
    const rendered = maskedPage(transfer);
    // Masked by the luminosity 0.5, column 1 would be pale red: red there shows that the second mask failed too.
    expect([...rendered.rgba]).toStrictEqual([255, 0, 0, 255, 255, 0, 0, 255]);
    // One warning for the group the two masks share, with the reason of the error.
    expect(rendered.warnings).toStrictEqual([
      {
        kind: 'transparency-approximated',
        detail: 'a soft mask is not applied, and the paints under the mask whose group is 11 0 R are drawn unmasked',
        reason: 'calculator-syntax',
      },
    ]);
  });
});

// What rendering a page charges, whose ExtGState /Sm, given in the page's resources, sets an alpha soft mask with the TR `transfer`, and whose content sets /Sm and fills under it `times` times; each mask fails, so that every fill is drawn unmasked.
const repeatedMaskCharge = (transfer: string, times: number): number => {
  const document = loadDocument(
    textPdfBytes({
      pages: [
        {
          content: Array.from({ length: times }, () => '/Sm gs 1 0 0 rg 0 0 1 1 re f').join(' '),
          resources: `/ExtGState<</Sm<</SMask<</S/Alpha/G 11 0 R/TR ${transfer}>>>>>>`,
          entries: '/CropBox[0 0 2 1]',
        },
      ],
      objects: [{ number: 11, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 2 1]/Group<</S/Transparency>>', '0 g 0 0 2 1 re f') }],
    }),
  );
  const budget = createBudget([document]);
  budget.run(() => renderPage(document, 0, { size: { kind: 'resolution', pixelsPerInch: 72 } }));
  return budget.processedBytes.spent;
};

// What setting /Sm and filling under it a second and a third time add to what rendering the page charges, with the TR `transfer`.
const further = (transfer: string): Array<number> => [2, 3].map(times => repeatedMaskCharge(transfer, times) - repeatedMaskCharge(transfer, 1));

describe('a graphics state set again with a direct transfer function refused for its build bytes', () => {
  it('finds the refusal kept for the function and charges no build again', () => {
    // A Type 2 function with an entry the function reader ignores, an array of 26,300 zeros, which alone count 4,208,000 bytes, more than the 4 MiB building a transfer function may count.
    const pastBytes = `<</FunctionType 2/Domain[0 1]/C0[1]/C1[0]/N 1/Pad[${'0 '.repeat(26_300)}]>>`;
    // A number, which is no function, is refused without a build, so that each further gs of the control charges only what setting the mask and filling under it charge.
    expect(further(pastBytes)).toStrictEqual(further('5'));
  });
});

// Function 100, INVERT, read twice through TransferTables made with `keptStateScaleBytes`: the readings with what each charged, and the entries kept and their bytes.
const readTwice = (keptStateScaleBytes: number) => {
  const tables = new TransferTables(documentOver(functions), keptStateScaleBytes);
  const readings = [charged(tables, pdfReference(100, 0)), charged(tables, pdfReference(100, 0))];
  return { readings, size: tables.size, bytes: tables.keptBytes };
};

describe('the bounds keptStateScaleBytes scales', () => {
  // At keptStateScaleBytes 4,194,304, 2^25 / 8, at most 32 tables (256 / 8) are kept, counting at most 524,288 bytes (4 MiB / 8), and a build may count 524,288 bytes.
  const kept = 4_194_304;
  const bound = 524_288;
  // Object 100 + n is 0.5 + n / 1000 minus x, each its own function.
  const many: ReadonlyArray<TestObject> = Array.from({ length: 33 }, (_, index) => ({
    number: 100 + index,
    body: `<</FunctionType 2/Domain[0 1]/C0[0.5]/C1[${String(index / 1000)}]/N 1>>`,
  }));

  it('keeps the scaled count of tables and drops the least recently used for the next', () => {
    // 32 tables count 16,384 bytes, far below the scaled bound on bytes, so the count binds.
    const tables = new TransferTables(documentOver(many), kept);
    readAll(tables, 0, 32);
    expect([tables.size, tables.keptBytes]).toStrictEqual([32, 32 * 512]);
    // The first is used again, so that the second is the least recently used, and the 33rd drops it.
    expect(charged(tables, pdfReference(100, 0)).bytes).toBe(0);
    readAll(tables, 32, 33);
    expect(tables.size).toBe(32);
    expect([100, 102, 132].map(number => charged(tables, pdfReference(number, 0)).bytes)).toStrictEqual([0, 0, 0]);
    expect(charged(tables, pdfReference(101, 0)).bytes).toBe(EXPONENTIAL_BUILD_BYTES);
    expect(tables.size).toBe(32);
  });

  it('drops the least recently used tables while the kept ones would count more than the scaled bound', () => {
    const tables = new TransferTables(documentOver(functions), kept);
    // The largest table of a direct function a build at the scaled bound allows: building it counts 524,288 bytes, and its entry 2,560 bytes less.
    const direct = directCounting(bound - 2560);
    const builds = functions.map(({ number }) => charged(tables, pdfReference(number, 0)).bytes);
    expect(tables.keptBytes).toBe(6 * 512);
    // 100 used again, so that 101 is the least recently used and the only one dropped for the direct function: 5 × 512 + 521,728 is 524,288.
    expect(charged(tables, pdfReference(100, 0)).bytes).toBe(0);
    expect(tableOf(charged(tables, direct).reading)).toStrictEqual(Array.from({ length: 256 }, (_, byte) => 255 - byte));
    expect([tables.size, tables.keptBytes]).toStrictEqual([6, 524_288]);
    expect([100, 102].map(number => charged(tables, pdfReference(number, 0)).bytes)).toStrictEqual([0, 0]);
    expect(charged(tables, direct).bytes).toBe(0);
    expect(charged(tables, pdfReference(101, 0)).bytes).toBe(builds[1]);
    expect([tables.size, tables.keptBytes]).toStrictEqual([6, 524_288]);
  });

  it('keeps the table of a direct function whose build counts the scaled bound, and refuses one whose build counts a byte more with shading-function-bytes', () => {
    // Building INVERT counts what its object counts and 3,072 bytes for its one function object.
    const fits = paddedInvert(bound - 3072 - countedObject(paddedInvert(0)).bytes);
    const tables = new TransferTables(documentOver([]), kept);
    expect(tableOf(charged(tables, fits).reading)).toStrictEqual(Array.from({ length: 256 }, (_, byte) => 255 - byte));
    expect([tables.size, tables.keptBytes]).toStrictEqual([1, 512 + 524_288 - 3072]);
    const over = paddedInvert(bound - 3072 - countedObject(paddedInvert(0)).bytes + 1);
    // The object, charged what it counts before the build, and the walk of the evaluation cost, 1; the function object takes the count past the bound and is not charged.
    expect(charged(tables, over)).toStrictEqual({ reading: functionFailed('ResourceLimitError', 'shading-function-bytes'), bytes: 524_288 + 1 - 3072 + 1 });
  });

  it('builds a direct function whose object counts the scaled bound before refusing it for what the build counts besides, and refuses one whose object counts a byte more before building it', () => {
    const internals = documentOver([NO_OUTPUT]);
    const tables = new TransferTables(internals, kept);
    const atLimit = failingStitch(bound - countedObject(failingStitch(0)).bytes);
    const past = failingStitch(bound - countedObject(failingStitch(0)).bytes + 1);
    expect([countedObject(atLimit).bytes, countedObject(past).bytes]).toStrictEqual([524_288, 524_289]);
    const pastBytes = functionFailed('ResourceLimitError', 'shading-function-bytes');
    // As at the default bound: the build charges the object and NO_OUTPUT, its object and its 7 bytes of data, besides the 7 bytes decoding the data charges, and the walk of the evaluation cost 3, before the two function objects take the count past the bound.
    const noOutput = inOperation(() => internals.objects.deref(pdfReference(NO_OUTPUT.number, 0)));
    expect(charged(tables, atLimit)).toStrictEqual({
      reading: pastBytes,
      bytes: 524_288 + (noOutput === undefined ? Number.NaN : countedObject(noOutput).bytes) + 7 + 7 + 3,
    });
    expect(charged(tables, past)).toStrictEqual({ reading: pastBytes, bytes: 524_289 });
  });

  it('refuses a filtered function stream whose filter would write past what a build at the scaled bound has left, charging only what it wrote before', () => {
    // A Flate sampled function of 1 MiB of zeros, read by reference: its filter is stopped once its output would pass the 524,288 bytes less what the object counts that the build has left, so the refusal charges 525,240 bytes, recorded from the implementation, far below the 1 MiB a whole decode writes.
    const flated: TestObject = {
      number: 100,
      body: streamBody(
        '/FunctionType 0/Domain[0 1]/Range[0 1]/Size[1048576]/BitsPerSample 8/Filter/FlateDecode',
        latin1Text(deflateZlib(new Uint8Array(1_048_576))),
      ),
    };
    const tables = new TransferTables(documentOver([flated]), kept);
    expect(charged(tables, pdfReference(100, 0))).toStrictEqual({ reading: functionFailed('ResourceLimitError', 'shading-function-bytes'), bytes: 525_240 });
  });

  it('keeps one table at keptStateScaleBytes 131,071, where 256 tables scale to 0, and builds it again once another is kept after it', () => {
    // 256 × 131,071 / 2^25 = 0.99, kept at 1; the bound on bytes there, 16,383, holds a table of 512 bytes, and a build may count 16,383 bytes, more than INVERT's.
    const tables = new TransferTables(documentOver(functions), 131_071);
    const [a, b] = [pdfReference(100, 0), pdfReference(101, 0)];
    expect([a, a].map(value => charged(tables, value).bytes)).toStrictEqual([EXPONENTIAL_BUILD_BYTES, 0]);
    expect([tables.size, tables.keptBytes]).toStrictEqual([1, 512]);
    // B, QUADRATIC, drops A, which is built again.
    charged(tables, b);
    expect([charged(tables, a).bytes, tables.size]).toStrictEqual([EXPONENTIAL_BUILD_BYTES, 1]);
  });

  it('keeps no entry that alone counts more than the scaled bound on bytes, so that it is read again at its next use', () => {
    // At keptStateScaleBytes 2,048 the bound is 256 bytes and at 2,047 it is 255 (4 MiB × 2,047 / 2^25 is 255.875): the build of INVERT, which counts more than 3,072 bytes, is refused at both, and its refusal, counted at 256 bytes, is kept only at the first. Its read charges what INVERT's object counts.
    const pastBytes = functionFailed('ResourceLimitError', 'shading-function-bytes');
    expect([readTwice(2048), readTwice(2047)]).toStrictEqual([
      {
        readings: [
          { reading: pastBytes, bytes: 2135 },
          { reading: pastBytes, bytes: 0 },
        ],
        size: 1,
        bytes: 256,
      },
      {
        readings: [
          { reading: pastBytes, bytes: 2135 },
          { reading: pastBytes, bytes: 2135 },
        ],
        size: 0,
        bytes: 0,
      },
    ]);
  });
});
