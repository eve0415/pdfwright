import type { PdfDictionaryEntries, PdfDirectObject, PdfObject } from '../object/pdfObject.ts';
import type { CalculatorWord } from './calculatorFunction.ts';
import type { FunctionResolver } from './pdfFunction.ts';

import { numberOf } from '../object/objectValues.ts';
import { forEachEntry } from '../object/pdfDictionaryEntries.ts';
import { pdfName } from '../object/pdfObject.ts';
import { currentMeter } from '../operation/operation.ts';

import { readCalculatorProgram } from './calculatorFunction.ts';
import { interpolationBits, PRECHARGED_INPUTS, SAMPLE_BYTES } from './pdfFunction.ts';

const FUNCTION_TYPE = pdfName('FunctionType').bytes;
const SIZE = pdfName('Size').bytes;
const RANGE = pdfName('Range').bytes;
const BITS_PER_SAMPLE = pdfName('BitsPerSample').bytes;
const ORDER = pdfName('Order').bytes;
const C0 = pdfName('C0').bytes;
const FUNCTIONS = pdfName('Functions').bytes;
const DOMAIN = pdfName('Domain').bytes;
// The processed bytes an evaluation charges, measured to follow the time it takes whatever the functions' types: for the work of an evaluation besides its functions; for an evaluation that fails, which builds an error; for each output of a sampled function, which it also reads on bounds, and each of the samples it interpolates for it, 2 or 4 for each input, and each bit and input of each; for each output of an exponential function; for a stitching function, for each of its subfunctions, whose Bounds it searches on bounds too, and for each output of its Range, which it clips and checks on bounds; for each byte of a calculator program, for each of its inputs and outputs, which it clips and copies, and for each operator in it that does more than one step of arithmetic.
export const EVALUATION_BYTES = 192;
export const FAILED_EVALUATION_BYTES = 512;
const SAMPLED_OUTPUT_BYTES = 64;
const EXPONENTIAL_OUTPUT_BYTES = 96;
const STITCHING_BYTES = 16;
const SUBFUNCTION_BYTES = 5;
const STITCHING_RANGE_BYTES = 16;
const PROGRAM_BYTES = 3;
const PROGRAM_VALUE_BYTES = 16;
// roll moves up to the 100 values a stack holds; and, or and xor on integers run a loop over 32 bits; an arithmetic operator computes its result and its bounds, each rounded.
const OPERATOR_BYTES: ReadonlyMap<string, number> = new Map([
  ['roll', 256],
  ['and', 24],
  ['or', 24],
  ['xor', 24],
  ...[
    'abs',
    'add',
    'atan',
    'ceiling',
    'cos',
    'cvi',
    'cvr',
    'div',
    'exp',
    'floor',
    'idiv',
    'ln',
    'log',
    'mod',
    'mul',
    'neg',
    'round',
    'sin',
    'sqrt',
    'sub',
    'truncate',
  ].map(word => [word, 8] as const),
]);
// What each function object and each byte of a calculator program besides its data, which is held read into words twice, for the function and on bounds, is counted as holding once built, and what `countedObject` counts for the values of an object read: measured to cover their heap, apart from arrays nested hundreds of levels deep, which hold up to about 1.3 times their count.
const KEPT_FUNCTION_BYTES = 3072;
const KEPT_PROGRAM_BYTES = 23;
const KEPT_VALUE_BYTES = 160;
const KEPT_DICTIONARY_BYTES = 352;
const KEPT_STRING_BYTES = 256;
const KEPT_KEY_BYTES = 64;

/** What an object a function read is counted as holding (`countedObject`), and the values in it. */
export interface Counted {
  readonly bytes: number;
  readonly values: number;
}

// What a function is counted as holding for an object it read: KEPT_DICTIONARY_BYTES for each dictionary in it, a stream's included, KEPT_STRING_BYTES for each string, KEPT_VALUE_BYTES for each other value, the entries of its arrays included, KEPT_KEY_BYTES for each key of a dictionary, and one for each byte of its strings, names and keys; an indirect object it names counts where it is read, and a stream's data where it is decoded.
export const countedObject = (object: PdfObject): Counted => {
  let bytes = 0;
  let values = 0;
  const pending: Array<PdfObject> = [object];
  for (let item = pending.pop(); item !== undefined; item = pending.pop()) {
    values++;
    bytes += item.kind === 'dictionary' || item.kind === 'stream' ? KEPT_DICTIONARY_BYTES : item.kind === 'string' ? KEPT_STRING_BYTES : KEPT_VALUE_BYTES;
    if (item.kind === 'string' || item.kind === 'name') {
      bytes += item.bytes.byteLength;
    } else if (item.kind === 'array') {
      for (const entry of item.items) {
        pending.push(entry);
      }
    } else if (item.kind === 'dictionary' || item.kind === 'stream') {
      forEachEntry(item.kind === 'stream' ? item.dictionary : item.entries, (name, value) => {
        bytes += KEPT_KEY_BYTES + name.byteLength;
        pending.push(value);
      });
    }
  }
  return { bytes, values };
};

// The bytes a calculator program's operators charge beyond its length, each word counted as the program reads it, comments removed.
const operatorCost = (words: ReadonlyArray<CalculatorWord>): number =>
  words.reduce((sum, word) => sum + (typeof word === 'string' ? (OPERATOR_BYTES.get(word) ?? 0) : operatorCost(word.words)), 0);

/**
 * The processed bytes one evaluation of a function that a function reader has built charges, besides EVALUATION_BYTES: each of the n outputs of a sampled function of m inputs and its 2^m × (BitsPerSample + m) sample bits and inputs, with 4 in place of 2 for each input it interpolates cubically (`interpolationBits`) (ISO 32000-1:2008, 7.10.2), or where m is past PRECHARGED_INPUTS each input, the evaluation itself charging for the samples it reads, each output of an exponential function, its C0 or one where C0 is absent or null (7.10.3), a stitching function, each of its subfunctions and each output of its Range plus its costliest subfunction, the one an evaluation evaluates (7.10.4, and 7.10.1, Table 38, for the Range that clips every function's outputs), and each byte, input and output and costly operator of a calculator program, `streams` giving each stream's decoded data (7.10.5).
 * Each object, and each Functions array however many stitching functions share it, is costed once, one processed byte for each object and each array entry walked, so that the walk is linear in the graph.
 * `kept` gains the bytes each function object and each calculator program are counted as holding (`KEPT_FUNCTION_BYTES`, `KEPT_PROGRAM_BYTES`).
 */
export const evaluationCost = (
  value: PdfObject,
  resolve: FunctionResolver,
  streams: WeakMap<PdfObject, Uint8Array>,
  known: Map<PdfObject, number>,
  kept: { bytes: number },
): number => {
  const object = value.kind === 'reference' ? resolve(value) : value;
  const cached = known.get(object);
  if (cached !== undefined) {
    return cached;
  }
  currentMeter().charge(1);
  kept.bytes += KEPT_FUNCTION_BYTES;
  // 7.3.7: a null value, direct or through a reference, is an absent entry.
  const entry = (dictionary: PdfDictionaryEntries | undefined, key: Uint8Array): PdfObject | undefined => {
    const item = dictionary?.get(key);
    const direct = item?.kind === 'reference' ? resolve(item) : item;
    return direct?.kind === 'null' ? undefined : direct;
  };
  const dictionary = object.kind === 'stream' ? object.dictionary : object.kind === 'dictionary' ? object.entries : undefined;
  const items = (key: Uint8Array): ReadonlyArray<PdfDirectObject> => {
    const item = entry(dictionary, key);
    return item?.kind === 'array' ? item.items : [];
  };
  let cost = 0;
  const type = numberOf(entry(dictionary, FUNCTION_TYPE));
  if (type === 0) {
    const inputs = items(SIZE).length;
    const outputs = items(RANGE).length / 2;
    const order = numberOf(entry(dictionary, ORDER)) ?? 1;
    let samples = 0;
    if (inputs <= PRECHARGED_INPUTS) {
      let cornerBits = inputs;
      if (order === 3) {
        const sizes = items(SIZE).map(item => numberOf(item.kind === 'reference' ? resolve(item) : item) ?? 0);
        cornerBits = sizes.reduce((bits, size) => bits + interpolationBits(order, size), 0);
      }
      samples = (1 << cornerBits) * ((numberOf(entry(dictionary, BITS_PER_SAMPLE)) ?? 0) + inputs);
    }
    cost = outputs * (SAMPLED_OUTPUT_BYTES + SAMPLE_BYTES * samples) + (inputs > PRECHARGED_INPUTS ? SAMPLE_BYTES * inputs : 0);
  } else if (type === 2) {
    cost = EXPONENTIAL_OUTPUT_BYTES * (entry(dictionary, C0) === undefined ? 1 : items(C0).length);
  } else if (type === 3) {
    const functions = entry(dictionary, FUNCTIONS);
    const subfunctions = functions?.kind === 'array' ? functions.items : [];
    let costliest = functions === undefined ? 0 : known.get(functions);
    if (costliest === undefined && functions !== undefined) {
      currentMeter().charge(subfunctions.length);
      costliest = subfunctions.reduce((most, item) => Math.max(most, evaluationCost(item, resolve, streams, known, kept)), 0);
      known.set(functions, costliest);
    }
    cost = STITCHING_BYTES + SUBFUNCTION_BYTES * subfunctions.length + (STITCHING_RANGE_BYTES * items(RANGE).length) / 2 + (costliest ?? 0);
  } else if (type === 4) {
    const program = streams.get(object);
    kept.bytes += KEPT_PROGRAM_BYTES * (program?.length ?? 0);
    cost =
      (program === undefined ? 0 : program.length * PROGRAM_BYTES + operatorCost(readCalculatorProgram(program))) +
      PROGRAM_VALUE_BYTES * ((items(DOMAIN).length + items(RANGE).length) / 2);
  }
  known.set(object, cost);
  return cost;
};

/** The processed bytes one evaluation of the function `value` charges, EVALUATION_BYTES and what its function objects take (`evaluationCost`), with `streams` giving the decoded data of each stream `resolve` returns; an evaluation that fails charges FAILED_EVALUATION_BYTES more. `kept` gains the bytes its function objects and calculator programs are counted as holding once built (`KEPT_FUNCTION_BYTES`, `KEPT_PROGRAM_BYTES`). */
export const functionEvaluationCost = (value: PdfObject, resolve: FunctionResolver, streams: WeakMap<PdfObject, Uint8Array>, kept: { bytes: number }): number =>
  EVALUATION_BYTES + evaluationCost(value, resolve, streams, new Map(), kept);
