import type { PdfDirectObject } from '../object/pdfObject.ts';
import type { PdfObject } from '../object/publicObject.ts';
import type { PdfFunction } from './pdfFunction.ts';

// The function types the public interface takes, whose objects hold stream data in memory; the library's own types of the same names can also hold data still in a source read in pages.

/** Turns an indirect reference in a function graph into the object it names, with a stream's data decoded; a function reader applies it to every reference it meets. */
export type FunctionResolver = (value: PdfDirectObject) => PdfObject;

/** Builds PDF functions from function objects or references to them, sharing one resolver, and builds each indirect function once however many functions refer to it. */
export type PdfFunctionReader = (value: PdfObject) => PdfFunction;
