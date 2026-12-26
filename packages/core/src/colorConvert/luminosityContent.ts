import type { ContentOperand, InlineImage, SpannedContentOperation } from '../content/contentOperations.ts';
import type { MemoryStreamBytes } from '../object/streamBytes.ts';

import { ByteWriter } from '../bytes/byteWriter.ts';
import { readContentByteSpans } from '../content/contentOperations.ts';
import { UnsupportedFeatureError } from '../error/unsupportedFeatureError.ts';
import { ValidationError } from '../error/validationError.ts';
import { DEFAULT_FRACTION_DIGITS, formatNumber } from '../number/formatNumber.ts';
import { byteView, writeByteRange } from '../object/spanView.ts';

interface ColourState {
  readonly fillRgb: boolean;
  readonly strokeRgb: boolean;
}

const component = (operand: ContentOperand | undefined): number => {
  if (operand?.kind === 'integer') {
    return operand.value;
  }
  if (operand?.kind === 'real' && typeof operand.value === 'number') {
    return operand.value;
  }
  throw new ValidationError('luminosity colour component is not numeric', 'color-operator');
};

const clipped = (component = 0): number => Math.min(1, Math.max(0, component));

/** The gray of a DeviceRGB colour, 0.3 R + 0.59 G + 0.11 B (ISO 32000-1:2008, 10.3.2), each component of which is first clipped to its range of 0 to 1, because content, a function or a Decode array can give any number. */
export const deviceRgbLuminosity = ([red, green, blue]: ReadonlyArray<number>): number => 0.3 * clipped(red) + 0.59 * clipped(green) + 0.11 * clipped(blue);

const rgb = (operands: ReadonlyArray<ContentOperand>): Array<number> => {
  if (operands.length !== 3) {
    throw new ValidationError('luminosity RGB paint needs three components', 'color-operator');
  }
  return operands.map(operand => component(operand));
};

const name = (operand: ContentOperand | undefined): string => {
  if (operand?.kind !== 'name') {
    throw new ValidationError('luminosity colour space is not a name', 'color-operator');
  }
  return new TextDecoder('latin1').decode(operand.bytes);
};

interface OperationRewrite {
  readonly state: ColourState;
  readonly replacement: string | Uint8Array | undefined;
}

const rewriteNamedSpace = (operation: SpannedContentOperation<MemoryStreamBytes>, state: ColourState): OperationRewrite => {
  // ISO 32000-1:2008, 8.6.8, Table 74: any other name, RGB and G among them, is one of a ColorSpace resource.
  const family = name(operation.operands[0]);
  if (family === 'DeviceRGB') {
    const stroke = operation.operator === 'CS';
    return { state: stroke ? { ...state, strokeRgb: true } : { ...state, fillRgb: true }, replacement: `/DeviceGray ${operation.operator}` };
  }
  if (family === 'DeviceGray') {
    return { state: operation.operator === 'CS' ? { ...state, strokeRgb: false } : { ...state, fillRgb: false }, replacement: undefined };
  }
  throw new UnsupportedFeatureError('luminosity mask contains another colour space');
};

const rewriteSample = (
  operation: SpannedContentOperation<MemoryStreamBytes>,
  state: ColourState,
  rgbToGray: (values: ReadonlyArray<number>) => number,
): OperationRewrite => {
  const { operator } = operation;
  const selected = operator === operator.toUpperCase() ? state.strokeRgb : state.fillRgb;
  const grayOperator = operator === operator.toUpperCase() ? 'G' : 'g';
  return {
    state,
    replacement: selected ? `${formatNumber(rgbToGray(rgb(operation.operands)), DEFAULT_FRACTION_DIGITS)} ${grayOperator}` : undefined,
  };
};

const rewriteInline = (
  operation: SpannedContentOperation<MemoryStreamBytes>,
  state: ColourState,
  convert: ((image: InlineImage<MemoryStreamBytes>) => Uint8Array | null) | undefined,
): OperationRewrite => {
  if (operation.inlineImage === undefined || convert === undefined) {
    throw new UnsupportedFeatureError('luminosity mask contains unsupported inline content');
  }
  const replacement = convert(operation.inlineImage);
  return { state, replacement: replacement ?? undefined };
};

const rewriteOperation = (
  operation: SpannedContentOperation<MemoryStreamBytes>,
  state: ColourState,
  config: { gray: (values: ReadonlyArray<number>) => number; inline?: ((image: InlineImage<MemoryStreamBytes>) => Uint8Array | null) | undefined },
): OperationRewrite => {
  const { operator } = operation;
  const rgbToGray = config.gray;
  if (operator === 'rg' || operator === 'RG') {
    const gray = rgbToGray(rgb(operation.operands));
    const stroke = operator === 'RG';
    return {
      state: stroke ? { ...state, strokeRgb: true } : { ...state, fillRgb: true },
      replacement: `${formatNumber(gray, DEFAULT_FRACTION_DIGITS)} ${stroke ? 'G' : 'g'}`,
    };
  }
  if (operator === 'g' || operator === 'G') {
    return { state: operator === 'G' ? { ...state, strokeRgb: false } : { ...state, fillRgb: false }, replacement: undefined };
  }
  if (operator === 'cs' || operator === 'CS') {
    return rewriteNamedSpace(operation, state);
  }
  if (operator === 'sc' || operator === 'scn' || operator === 'SC' || operator === 'SCN') {
    return rewriteSample(operation, state, rgbToGray);
  }
  if (operator === 'BI') {
    return rewriteInline(operation, state, config.inline);
  }
  if (operator === 'k' || operator === 'K') {
    throw new UnsupportedFeatureError('luminosity mask contains unsupported coloured content');
  }
  return { state, replacement: undefined };
};

/** Rewrites a DeviceRGB luminosity group's colour operators to DeviceGray without changing its geometry. */
export const rewriteDeviceRgbLuminosity = <Data extends MemoryStreamBytes>(
  bytes: Data,
  rgbToGray: (values: ReadonlyArray<number>) => number = deviceRgbLuminosity,
  inline?: (image: InlineImage<MemoryStreamBytes>) => Uint8Array | null,
): Data | Uint8Array => {
  let state: ColourState = { fillRgb: false, strokeRgb: false };
  const stack: Array<ColourState> = [];
  const edits: Array<{ start: number; end: number; replacement: string | Uint8Array }> = [];
  for (const operation of readContentByteSpans(bytes, 256)) {
    if (operation.operator === 'q') {
      stack.push(state);
      continue;
    }
    if (operation.operator === 'Q') {
      const restored = stack.pop();
      if (restored === undefined) {
        throw new ValidationError('luminosity group has an unbalanced graphics state', 'color-operator');
      }
      state = restored;
      continue;
    }
    const rewritten = rewriteOperation(operation, state, { gray: rgbToGray, inline });
    ({ state } = rewritten);
    if (rewritten.replacement !== undefined) {
      edits.push({ start: operation.start, end: operation.end, replacement: rewritten.replacement });
    }
  }
  if (edits.length === 0) {
    return bytes;
  }
  const writer = new ByteWriter();
  const source = byteView(bytes);
  let position = 0;
  for (const edit of edits) {
    writeByteRange(writer, source, position, edit.start);
    if (typeof edit.replacement === 'string') {
      writer.writeAscii(edit.replacement);
    } else {
      writer.writeBytes(edit.replacement);
    }
    position = edit.end;
  }
  writeByteRange(writer, source, position, source.length);
  return writer.toUint8Array();
};
