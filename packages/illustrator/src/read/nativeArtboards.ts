import type { Artboard, Bleed } from '../model/illustratorDocument.ts';
import type { NativeOrigin } from '../native/nativeOrigin.ts';
import type { Cursor, ModelAxes, NativeSource } from './nativeCursor.ts';
import type { LayerSpan, LineRecord, NativeOutline } from './nativeOutline.ts';
import type { Length } from '@pdfwright/core';

import { InvalidArgumentError, ParseError, UnsupportedFeatureError, pt, subtract } from '@pdfwright/core';

import { IllustratorResourceLimitError } from '../error/illustratorResourceLimitError.ts';
import { ARTBOARD_LIMIT } from '../model/artboardPages.ts';
import { formatNativeNumber, nativeFractionDigits } from '../syntax/formatNativeNumber.ts';

import { notNegative, numbers, real } from './nativeNumbers.ts';
import { ARRAY_KEY, POINT_KEY } from './nativeOutline.ts';
import { NativeScanner, parseNativeLiteral } from './nativeTokenizer.ts';
import { unsupported } from './nativeUnsupported.ts';

// A number already at native precision can keep its shortest decimal form without exact decimal formatting.
const nativePrecision = (value: number | Length, offset: number): number => {
  try {
    if (typeof value === 'number') {
      if (value === 0) {
        return 0;
      }
      const text = String(value);
      const point = text.indexOf('.');
      const fraction = point === -1 ? 0 : text.length - point - 1;
      if (!text.includes('e') && fraction <= nativeFractionDigits(value)) {
        return value;
      }
    }
    return Number(formatNativeNumber(value));
  } catch (error: unknown) {
    if (error instanceof InvalidArgumentError) {
      throw new ParseError('native coordinate is out of range', offset);
    }
    throw error;
  }
};

// A native coordinate becomes a model one by subtracting the first artboard's corner. The writer's top-left origin moves every y down by the artboard height and rounds the result to native precision, so the read rounds the restored value the same way, and rounds on every axis, because Illustrator writes more fractional digits than the writer keeps and a value read must write back as itself.
const shiftedAxis =
  (corner: number): Cursor['modelX'] =>
  (value, offset) =>
    nativePrecision(value - corner, offset);

/** An artboard's edges in native coordinates, y up, as its position points or the cropmarks give them. */
interface NativeBox {
  readonly left: number;
  readonly bottom: number;
  readonly right: number;
  readonly top: number;
  readonly name: string | undefined;
  readonly offset: number;
}

// %AI3_Cropmarks gives an artboard as left, bottom, right, top in native coordinates, with y increasing upward; the writer's two origins put its lower-left or upper-left corner at 0 0, and other native data may put it anywhere.
const cropmarksOf = (header: ReadonlyMap<string, LineRecord>): NativeBox & { readonly text: string } => {
  const crop = header.get('%AI3_Cropmarks');
  if (crop === undefined) {
    throw new UnsupportedFeatureError('native header has no %AI3_Cropmarks');
  }
  const [left, bottom, right, top, ...rest] = numbers(crop.text.split(' ', 5), crop.offset);
  if (left === undefined || bottom === undefined || right === undefined || top === undefined || rest.length > 0 || right <= left || top <= bottom) {
    throw unsupported(`unsupported artboard cropmarks ${crop.text}`, crop.offset);
  }
  return { left, bottom, right, top, name: undefined, offset: crop.offset, text: crop.text };
};

const ARTBOARD_ARRAY_END = '%_; (ArtboardArray) ,';
const ENTRY_POINT = /^%_(\S+) (\S+) \/RealPointRelToROrigin$/u;
const ENTRY_POINT_KEY = /^%_ \((PositionPoint[12])\) ,$/u;
// A name is written as raw UTF-8, so it can hold U+2028 and U+2029, which `.` does not match; only CR ends a native line, and a raw LF is still refused.
const ENTRY_NAME = /^%_(\([^\r\n]*\)) \/UnicodeString \(Name\) ,$/u;
const ENTRY_DEFAULT_NAME = /^%_([01]) \/Bool \(IsArtboardDefaultName\) ,$/u;
// The lines of the document data that open a structure, a dictionary, an array or binary data among them, and the lines that close one.
const STRUCTURE_OPEN = /^%_\/(Document|Dictionary|XMLNode|Array|Binary) :(?: .*)?$/u;
const STRUCTURE_CLOSE = /^%_;(?: .*)?$/u;
const ENTRY_KEY = /\((?:PositionPoint[12]|Name|IsArtboardDefaultName)\)\s*,\s*$|RealPointRelToROrigin\s*$/u;
// The bytes an open structure takes on the stack that follows them.
const STRUCTURE_BYTES = 64;

/** One artboard's dictionary, given its lines in turn and then asked for the artboard. */
interface ArtboardReader {
  readonly line: (line: LineRecord) => void;
  readonly end: () => NativeBox;
}

const refusedEntry = ({ text, offset }: LineRecord): UnsupportedFeatureError => unsupported(`unsupported native artboard line ${text}`, offset);

// Reads one artboard's dictionary, its lines in any order. PositionPoint1 is its top-left corner and PositionPoint2 its bottom-right one, IsArtboardDefaultName says whether its name is a default one, and Name is its name, needed unless that flag is 1; each is there exactly once, written exactly, and a line that names one of them in any other way is refused rather than passed over.
const artboardReader = (at: number): ArtboardReader => {
  const points = new Map<string, readonly [number, number]>();
  let name: string | undefined;
  let defaultName: boolean | undefined;
  // A point line, whose key is the next line.
  let point: LineRecord | undefined;
  return {
    line: line => {
      const { text, offset } = line;
      if (point !== undefined) {
        const key = ENTRY_POINT_KEY.exec(text)?.[1];
        if (key === undefined) {
          throw refusedEntry(point);
        }
        if (points.has(key)) {
          throw unsupported(`native artboard has a second ${key}`, point.offset);
        }
        const [, x, y] = ENTRY_POINT.exec(point.text) ?? [];
        points.set(key, [real(x, point.offset), real(y, point.offset)]);
        point = undefined;
        return;
      }
      if (ENTRY_POINT.test(text)) {
        point = line;
        return;
      }
      const named = ENTRY_NAME.exec(text);
      const flag = ENTRY_DEFAULT_NAME.exec(text)?.[1];
      if (named !== null && name === undefined) {
        name = parseNativeLiteral(named[1] ?? '', offset);
      } else if (flag !== undefined && defaultName === undefined) {
        defaultName = flag === '1';
      } else if (ENTRY_KEY.test(text)) {
        throw refusedEntry(line);
      }
    },
    end: () => {
      if (point !== undefined) {
        throw refusedEntry(point);
      }
      const topLeft = points.get('PositionPoint1');
      const bottomRight = points.get('PositionPoint2');
      if (topLeft === undefined || bottomRight === undefined || defaultName === undefined || (!defaultName && name === undefined)) {
        throw unsupported('native artboard lacks a position point, its default-name flag or its name', at);
      }
      const [left, top] = topLeft;
      const [right, bottom] = bottomRight;
      if (right <= left || top <= bottom) {
        throw unsupported('native artboard has no area', at);
      }
      return { left, bottom, right, top, name: defaultName ? undefined : name, offset: at };
    },
  };
};

/** Byte offsets of the first line of a part of the native data and of the line after its last. */
type LineRange = Pick<LayerSpan, 'start' | 'end'>;

// The lines of a part of the native data, without the raster data between them.
const linesOf = function* ({ native, work }: NativeSource, { start, end }: LineRange): Generator<LineRecord, void, undefined> {
  const scanner = new NativeScanner(native, work, start, end);
  for (let record = scanner.next(); record !== undefined; record = scanner.next()) {
    if (record.kind === 'line') {
      yield record;
    }
  }
};

// The artboard array is the array directly in the document data's root dictionary whose closing line is exactly `%_; (ArtboardArray) ,`. The document data's structures are followed in one pass; any other line that names ArtboardArray, a second such array, or a structure left open or closed twice is refused. The range returned starts with the line that opens the array and ends before the one that closes it.
const artboardArrayOf = (source: NativeSource, data: LineRange): LineRange => {
  const stack: Array<{ readonly kind: string; readonly offset: number }> = [];
  let found: LineRange | undefined;
  // The first position point of the document data, and the first after the array.
  let firstPoint: number | undefined;
  let laterPoint: number | undefined;
  for (const { text, offset } of linesOf(source, data)) {
    if (POINT_KEY.test(text)) {
      firstPoint ??= offset;
      laterPoint ??= found === undefined ? undefined : offset;
    }
    const opened = STRUCTURE_OPEN.exec(text)?.[1];
    if (opened !== undefined) {
      source.work.hold(STRUCTURE_BYTES);
      stack.push({ kind: opened, offset });
      continue;
    }
    if (STRUCTURE_CLOSE.test(text)) {
      const closed = stack.pop();
      if (closed === undefined) {
        throw unsupported('native document data closes a structure it never opened', offset);
      }
      source.work.release(STRUCTURE_BYTES);
      if (ARRAY_KEY.test(text)) {
        const [document, root, ...deeper] = stack;
        const atRoot = document?.kind === 'Document' && root?.kind === 'Dictionary' && deeper.length === 0;
        if (text !== ARTBOARD_ARRAY_END || closed.kind !== 'Array' || !atRoot || found !== undefined) {
          throw unsupported(`unsupported native artboard array end ${text}`, offset);
        }
        found = { start: closed.offset, end: offset };
      }
      continue;
    }
    if (ARRAY_KEY.test(text)) {
      throw unsupported(`unsupported native artboard array line ${text}`, offset);
    }
  }
  const [open] = stack;
  if (open !== undefined) {
    throw unsupported('native document data leaves a structure open', open.offset);
  }
  if (found === undefined) {
    throw unsupported('native document data has no artboard array', data.start);
  }
  // A position point outside the artboard array would place an artboard the array leaves out.
  const stray = firstPoint !== undefined && firstPoint < found.start ? firstPoint : laterPoint;
  if (stray !== undefined) {
    throw unsupported('native artboard entry outside the artboard array', stray);
  }
  return found;
};

// Every artboard is a dictionary directly in the artboard array, opened by exactly `%_/Dictionary :` and closed by exactly `%_; ,`. The dictionaries are counted before any is read, so the 1001st is refused for the count whatever it holds; then any other line in the array, and a structure inside a dictionary, are refused. Both passes read each line once.
const artboardEntries = (source: NativeSource, array: LineRange): Array<NativeBox> => {
  let depth = 0;
  let count = 0;
  for (const { text, offset } of linesOf(source, array)) {
    // The line that opens the array.
    if (offset === array.start) {
      continue;
    }
    if (STRUCTURE_OPEN.test(text)) {
      count += depth === 0 ? 1 : 0;
      if (count > ARTBOARD_LIMIT) {
        throw new IllustratorResourceLimitError('native-artboard-count', `native data has more than ${String(ARTBOARD_LIMIT)} artboards`);
      }
      depth++;
    } else if (STRUCTURE_CLOSE.test(text)) {
      depth--;
    }
  }
  if (count === 0) {
    throw unsupported('native artboard array holds no artboard', array.start);
  }
  const entries: Array<NativeBox> = [];
  let reader: ArtboardReader | undefined;
  for (const line of linesOf(source, array)) {
    const { text, offset } = line;
    if (offset === array.start) {
      continue;
    }
    if (reader === undefined) {
      if (text !== '%_/Dictionary :') {
        throw unsupported(`native artboard array holds the line ${text}`, offset);
      }
      reader = artboardReader(offset);
    } else if (text === '%_; ,') {
      entries.push(reader.end());
      reader = undefined;
    } else if (STRUCTURE_OPEN.test(text) || STRUCTURE_CLOSE.test(text)) {
      throw unsupported('native artboard dictionary holds a structure of its own', offset);
    } else {
      reader.line(line);
    }
  }
  return entries;
};

// Edges are compared at native precision, as the reader keeps every coordinate.
const sameEdges = (one: NativeBox, other: NativeBox): boolean =>
  (['left', 'bottom', 'right', 'top'] as const).every(edge => nativePrecision(one[edge], one.offset) === nativePrecision(other[edge], other.offset));

/** The artboards and the bleed the native data defines, with the axes that measure from the first artboard's lower-left corner. */
interface ArtboardsRead extends ModelAxes {
  readonly artboards: ReadonlyArray<Artboard>;
  readonly bleed: Bleed;
  readonly origin: NativeOrigin | undefined;
}

// The bleed on one side: its line written exactly, at most once, or none for 0; a line that names it in any other way is refused rather than passed over.
const bleedOf = (named: ReadonlyMap<string, ReadonlyArray<LineRecord>>, side: string): number => {
  const [first, second] = named.get(side) ?? [];
  if (first === undefined) {
    return 0;
  }
  const exact = new RegExp(String.raw`^%_(\S+) /Real \(Bleed${side}Value\) ,$`, 'u').exec(first.text);
  if (exact === null) {
    throw unsupported(`unsupported native bleed line ${first.text}`, first.offset);
  }
  const value = notNegative(exact[1], first.offset, 'bleed');
  if (second !== undefined) {
    throw unsupported(`unsupported native bleed line ${second.text}`, second.offset);
  }
  return value;
};

// The difference of two native numbers from their exact decimals, rounded to native precision, so that an artboard far from the origin keeps its size to native precision.
const exactDifference = (high: number, low: number, offset: number): number => nativePrecision(subtract(pt(high), pt(low)), offset);

export const parseArtboards = (source: NativeSource, { header, artboards: named }: NativeOutline): ArtboardsRead => {
  const crop = cropmarksOf(header);
  let boxes: Array<NativeBox> = [];
  // Native data that names no artboard array and no position point anywhere has one artboard, its cropmarks; otherwise the document data must hold exactly one artboard array, between exactly one begin line and the end line after it.
  if (named.firstKey !== undefined) {
    if (!named.namesArray) {
      throw unsupported('native artboard entry outside an artboard array', named.firstKey);
    }
    const { documentData: data } = named;
    if (data === undefined || data.repeated || data.end?.text !== '%AI9_EndDocumentData') {
      throw unsupported('native data has an artboard array outside document data it can read', data?.end?.offset ?? data?.offset ?? 0);
    }
    boxes = artboardEntries(source, artboardArrayOf(source, { start: data.start, end: data.end.offset }));
  }
  // With one artboard the cropmarks place it and name the native origin, and its name is the first Name entry's unless an entry marks it a default one, as when the model held a single artboard; with several, each entry places and names its own, and the cropmarks must be one of them.
  const { firstName } = named;
  const nameMatch = ENTRY_NAME.exec(firstName?.text ?? '');
  const cropName = nameMatch === null || named.defaultName ? undefined : parseNativeLiteral(nameMatch[1] ?? '', firstName?.offset ?? 0);
  if (boxes.length < 2) {
    boxes = [{ ...crop, name: cropName }];
  } else if (!boxes.some(box => sameEdges(box, crop))) {
    throw unsupported(`artboard cropmarks ${crop.text} are no artboard`, crop.offset);
  }
  const [first = crop] = boxes;
  const modelX = shiftedAxis(first.left);
  const modelY = shiftedAxis(first.bottom);
  // One artboard is measured as items are; several from the exact decimals of their edges.
  const measure = boxes.length > 1 ? exactDifference : (high: number, low: number, offset: number): number => shiftedAxis(low)(high, offset);
  const artboards = boxes.map(({ left, bottom, right, top, name, offset }): Artboard => {
    const width = measure(right, left, offset);
    const height = measure(top, bottom, offset);
    if (width <= 0 || height <= 0) {
      throw unsupported('artboard has no area at native precision', offset);
    }
    const artboard: Artboard = { x: measure(left, first.left, offset), y: measure(bottom, first.bottom, offset), width, height };
    return name === undefined ? artboard : { ...artboard, name };
  });
  const [left, right, top, bottom] = ['Left', 'Right', 'Top', 'Bottom'].map(side => bleedOf(named.bleed, side));
  const origin = first.left !== 0 ? undefined : first.bottom === 0 ? 'artboard-bottom-left' : first.top === 0 ? 'artboard-top-left' : undefined;
  return {
    artboards,
    bleed: { left: left ?? 0, right: right ?? 0, top: top ?? 0, bottom: bottom ?? 0 },
    origin,
    modelX,
    modelY,
    corner: [first.left, first.bottom],
  };
};
