import type { DocumentInternals } from '../document/documentInternals.ts';
import type { PdfObject } from '../object/pdfObject.ts';

import { evaluationCost } from '../content/tintTransform.ts';
import { ValidationError } from '../error/validationError.ts';
import { decodedData } from '../filter/readStream.ts';
import { pdfFunctionReader } from '../function/pdfFunction.ts';
import { referenceKey } from '../object/objectValues.ts';

import { functionItems } from './indirectNumbers.ts';

/** A function of the document that conversion samples, or an array of functions that each give one component. */
export interface FunctionSource {
  readonly evaluate: (input: ReadonlyArray<number>) => Array<number>;
  readonly domain: ReadonlyArray<number>;
  /** The processed bytes that one evaluation is charged. */
  readonly evaluationBytes: number;
}

/** Reads a function, given as a reference or as the object itself, or with `channels` also an array of that many functions. */
export type FunctionSources = (value: PdfObject, channels?: number) => FunctionSource;

// `evaluationCost` counts what an evaluation and the same one on bounds take. The evaluation alone took 0.5 to 3 ns for each byte of it on Node 26, against 5 ns for an inflated byte.
const EVALUATION_SHARE = 4;

const invalid = (detail: string): never => {
  throw new ValidationError(detail, 'color-space');
};

/** Reads functions through one function reader, which decodes and builds each object once; `what` names them in the ValidationError `color-space` that one that is missing or cannot be decoded throws. */
export const functionSources = (internals: DocumentInternals, what: string): FunctionSources => {
  const streams = new WeakMap<PdfObject, Uint8Array>();
  const resolved = new Map<string, PdfObject>();
  const decoded = (object: PdfObject): PdfObject => {
    if (object.kind !== 'stream') {
      return object;
    }
    const data = decodedData(internals, object);
    if (typeof data === 'string') {
      return invalid(`${what} cannot be decoded: ${data}`);
    }
    const stream: PdfObject = { kind: 'stream', dictionary: object.dictionary, data };
    streams.set(stream, data);
    return stream;
  };
  const resolve = (value: PdfObject): PdfObject => {
    if (value.kind !== 'reference') {
      return decoded(value);
    }
    const key = referenceKey(value);
    let object = resolved.get(key);
    if (object === undefined) {
      object = decoded(internals.objects.deref(value) ?? invalid(`${what} is missing`));
      resolved.set(key, object);
    }
    return object;
  };
  const read = pdfFunctionReader(resolve);
  const costs = new Map<PdfObject, number>();
  const source = (value: PdfObject): FunctionSource => {
    const object = resolve(value);
    const evaluate = read(object);
    return { evaluate, domain: evaluate.domain, evaluationBytes: Math.ceil(evaluationCost(object, resolve, streams, costs, { bytes: 0 }) / EVALUATION_SHARE) };
  };
  return (value, channels) => {
    const items = channels === undefined || value.kind === 'stream' ? undefined : functionItems(internals, value);
    if (items === undefined) {
      return source(value);
    }
    if (items.length !== channels) {
      return invalid(`${what} array disagrees with its colour space`);
    }
    const functions = items.map(item => source(item));
    return {
      evaluate: input => functions.map(({ evaluate }) => evaluate(input)[0] ?? 0),
      domain: functions[0]?.domain ?? [],
      evaluationBytes: functions.reduce((sum, { evaluationBytes }) => sum + evaluationBytes, 0),
    };
  };
};
