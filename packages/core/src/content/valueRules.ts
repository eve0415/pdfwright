import type { PdfDirectObject, PdfObject } from '../object/pdfObject.ts';

import { dictionaryOf, nameEquals, numberOf } from '../object/objectValues.ts';
import { pdfName } from '../object/pdfObject.ts';
import { chargeItems } from '../operation/itemWork.ts';

import { blendModeOf } from './compositing.ts';

const FUNCTION_TYPE = pdfName('FunctionType').bytes;

// The line parameters the operators of 8.4.3 and a graphics state parameter dictionary (Table 58) both set, each undefined where the value is not one the parameter takes, which leaves the parameter as it is.
// Table 54 and Table 55: a line cap or join style, 0 to 2.
export const lineStyle = (value: PdfObject | undefined): number | undefined =>
  value?.kind === 'integer' && value.value >= 0 && value.value <= 2 ? value.value : undefined;

// 8.4.3.2: a line width, not negative.
export const lineWidth = (value: PdfObject | undefined): number | undefined => {
  const width = numberOf(value);
  return width !== undefined && width >= 0 ? width : undefined;
};

// 8.4.3.5: a miter limit, positive.
export const miterLimit = (value: PdfObject | undefined): number | undefined => {
  const limit = numberOf(value);
  return limit !== undefined && limit > 0 ? limit : undefined;
};

// 8.4.3.6: whether the items of a dash array, read by `read`, are numbers not negative and not all 0; an empty array gives a solid line. Every item is read, even past one that is not allowed, so that each that cannot be read is reported.
const allowedDash = (items: ReadonlyArray<PdfDirectObject>, read: (value: PdfDirectObject) => PdfObject | undefined): boolean => {
  let valid = true;
  let nonzero = items.length === 0;
  for (const item of items) {
    const length = numberOf(read(item));
    valid &&= length !== undefined && length >= 0;
    nonzero ||= length !== 0;
  }
  return valid && nonzero;
};

// Table 58: the type and values of each graphics state parameter. Ghostscript 10.05.1 drops a whole dictionary with an entry it refuses, where MuPDF 1.25.1 and Poppler 25.03 ignore the entry alone; it accepts the others below with any value.
const isNumber = (value: PdfObject | undefined): boolean => (value?.kind === 'integer' || value?.kind === 'real') && !outside32Bits(numberOf(value));
const isFunction = (value: PdfObject | undefined): boolean => {
  const type = numberOf(dictionaryOf(value)?.get(FUNCTION_TYPE));
  return type === 0 || type === 2 || type === 3 || type === 4;
};
const isNamed = (value: PdfObject | undefined, names: ReadonlyArray<string>): boolean => names.some(name => nameEquals(value, name));

// ISO 32000-1:2008, 8.4.3.6, Tables 52 and 58: whether a D entry is a dash array and a phase that d would take. Every value is read before the entry is judged, as allowedDash reads its items.
export const validDash = (value: PdfObject | undefined, read: (value: PdfDirectObject | undefined) => PdfObject | undefined): boolean => {
  if (value?.kind !== 'array') {
    return false;
  }
  // An entry is read at each gs that selects a dictionary not kept, however long the entry or its dash array is.
  chargeItems(value.items.length);
  const [lengths, phase] = value.items.map(read);
  if (lengths?.kind === 'array') {
    chargeItems(lengths.items.length);
  }
  const allowed = lengths?.kind === 'array' && allowedDash(lengths.items, read);
  return allowed && value.items.length === 2 && numberOf(phase) !== undefined;
};

// Table 58: TR is a function, an array of four or a name, and TR2 the same with the name Default among them.
const isTransfer = (value: PdfObject | undefined, read: (value: PdfDirectObject | undefined) => PdfObject | undefined): boolean =>
  value?.kind === 'name' ||
  isFunction(value) ||
  (value?.kind === 'array' && value.items.length === 4 && value.items.every(item => isFunction(read(item)) || read(item)?.kind === 'name'));

export const PARAMETER_CHECKS: ReadonlyMap<
  string,
  (value: PdfObject | undefined, read: (value: PdfDirectObject | undefined) => PdfObject | undefined) => boolean
> = new Map<string, (value: PdfObject | undefined, read: (value: PdfDirectObject | undefined) => PdfObject | undefined) => boolean>([
  ['LW', isNumber],
  ['FL', isNumber],
  ['SM', isNumber],
  ['CA', isNumber],
  ['ca', isNumber],
  ['ML', value => isNumber(value) && miterLimit(value) !== undefined],
  ['LC', value => value?.kind === 'integer'],
  ['LJ', value => lineStyle(value) !== undefined],
  ['OPM', value => value?.kind === 'integer' && (value.value === 0 || value.value === 1)],
  ['OP', value => value?.kind === 'boolean'],
  ['op', value => value?.kind === 'boolean'],
  ['SA', value => value?.kind === 'boolean'],
  ['RI', value => value?.kind === 'name'],
  ['D', (value, read) => validDash(value, read) && value?.kind === 'array' && isNumber(read(value.items[1]))],
  [
    'Font',
    (value, read) => {
      if (value?.kind !== 'array' || value.items.length > 2) {
        return false;
      }
      const [font, size] = value.items;
      return dictionaryOf(read(font)) !== undefined && isNumber(read(size));
    },
  ],
  ['BG', value => value !== undefined && value.kind !== 'null'],
  ['UCR', value => value !== undefined && value.kind !== 'null'],
  ['BG2', value => isFunction(value) || isNamed(value, ['Default'])],
  ['UCR2', value => isFunction(value) || isNamed(value, ['Default'])],
  ['TR', isTransfer],
  ['TR2', isTransfer],
  ['HT', value => value !== undefined && value.kind !== 'null' && (value.kind !== 'name' || isNamed(value, ['Default']))],
  ['SMask', value => value?.kind !== 'name' || isNamed(value, ['None'])],
  ['BM', value => value?.kind === 'array' || blendModeOf(value) !== undefined],
]);

// Ghostscript 10.05.1 and MuPDF 1.25.1 read a real of 2^31 or more in magnitude otherwise than its value, -2147483648.0 among them.
export const outside32Bits = (value: number | undefined): boolean => value !== undefined && Math.abs(value) >= 2_147_483_648;

// 7.8.3, Table 33: what each resource category holds.
export const RESOURCE_KINDS: ReadonlyMap<string, ReadonlyArray<PdfObject['kind']>> = new Map<string, ReadonlyArray<PdfObject['kind']>>([
  ['ExtGState', ['dictionary']],
  ['ColorSpace', ['name', 'array']],
  ['Pattern', ['dictionary', 'stream']],
  ['Shading', ['dictionary', 'stream']],
  ['XObject', ['stream']],
  ['Font', ['dictionary']],
  ['Properties', ['dictionary']],
]);

const unit = (value: PdfDirectObject): boolean => {
  const number = numberOf(value);
  return number !== undefined && number >= 0 && number <= 1;
};
const integerIn =
  (low: number, high: number) =>
  ([value]: ReadonlyArray<PdfDirectObject>): boolean =>
    value?.kind === 'integer' && value.value >= low && value.value <= high;

// The values each operator's clause allows, beyond the types of its signature: colour components of the device operators within 0 to 1 (8.6.8, Table 74), a render mode one of Table 106, line cap and join styles of Table 54, a line width not negative and a miter limit and flatness positive (Table 52), and a dash array of lengths not negative and not all 0 (8.4.3.6).
export const VALUE_RULES: ReadonlyMap<string, (values: ReadonlyArray<PdfDirectObject>) => boolean> = new Map<
  string,
  (values: ReadonlyArray<PdfDirectObject>) => boolean
>([
  ['g', values => values.every(value => unit(value))],
  ['G', values => values.every(value => unit(value))],
  ['rg', values => values.every(value => unit(value))],
  ['RG', values => values.every(value => unit(value))],
  ['k', values => values.every(value => unit(value))],
  ['K', values => values.every(value => unit(value))],
  ['Tr', integerIn(0, 7)],
  ['J', ([value]) => lineStyle(value) !== undefined],
  ['j', ([value]) => lineStyle(value) !== undefined],
  ['w', ([value]) => lineWidth(value) !== undefined],
  ['M', ([value]) => miterLimit(value) !== undefined],
  [
    'i',
    ([value]) => {
      const number = numberOf(value);
      return number !== undefined && number >= 0 && number <= 100;
    },
  ],
  ['d', ([array]) => array?.kind === 'array' && allowedDash(array.items, item => item)],
]);
