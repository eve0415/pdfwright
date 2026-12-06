import type { FunctionResolver } from '../function/pdfFunction.ts';
import type { PdfObject } from '../object/pdfObject.ts';

import { EVALUATION_BYTES, evaluationCost } from '../content/tintTransform.ts';

/** The processed bytes one evaluation of the function `value` charges, EVALUATION_BYTES and its `evaluationCost`, with `streams` giving the decoded data of each stream `resolve` returns; an evaluation that fails charges FAILED_EVALUATION_BYTES more. `kept` gains the bytes its function objects and calculator programs are counted as holding once built (`KEPT_FUNCTION_BYTES`, `KEPT_PROGRAM_BYTES`). */
export const functionEvaluationCost = (value: PdfObject, resolve: FunctionResolver, streams: WeakMap<PdfObject, Uint8Array>, kept: { bytes: number }): number =>
  EVALUATION_BYTES + evaluationCost(value, resolve, streams, new Map(), kept);
