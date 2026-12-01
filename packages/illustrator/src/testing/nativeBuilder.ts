import type { PdfDate } from '@pdfwright/core';

import { writeNative } from '../native/writeNative.ts';

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const EMPTY_BODY = '0 Xw\rLB\r';

/**
 * Native data for a 100 × 70 pt artboard whose layers, named `Layer 1` onward, each hold the given lines between the layer's `0 Xw` and `LB`, joined with CR.
 * The document around the layers is this package's output, so a test can write a layer body as files saved by Illustrator 28 to 31 write it, with placeholder values.
 */
export const savedNative = (bodies: ReadonlyArray<ReadonlyArray<string>>, lastModified: PdfDate): Uint8Array => {
  const layers = bodies.map((_, index) => ({ name: `Layer ${String(index + 1)}`, items: [] }));
  const parts = decoder.decode(writeNative({ artboards: [{ width: 100, height: 70 }], layers, lastModified }).bytes).split(EMPTY_BODY);
  if (parts.length !== bodies.length + 1) {
    throw new Error('the written layers do not each end with 0 Xw and LB');
  }
  return encoder.encode(parts.reduce((text, part, index) => `${text}0 Xw\r${(bodies[index - 1] ?? []).map(line => `${line}\r`).join('')}LB\r${part}`));
};

/** An artboard as native data places it: its edges in native coordinates, y up, an optional name, and whether it is the selected one. */
export interface NativeArtboard {
  readonly left: number;
  readonly bottom: number;
  readonly right: number;
  readonly top: number;
  readonly name?: string;
  readonly selected?: boolean;
}

/** The lines of one artboard's dictionary in the artboard array: its position points, then its name and flags. */
export const artboardEntry = ({ left, bottom, right, top, name, selected = false }: NativeArtboard): Array<string> => [
  '%_/Dictionary :',
  `%_${String(selected ? 1 : 0)} /Bool (IsArtboardSelected) ,`,
  `%_${String(left)} ${String(top)} /RealPointRelToROrigin`,
  '%_ (PositionPoint1) ,',
  `%_${String(right)} ${String(bottom)} /RealPointRelToROrigin`,
  '%_ (PositionPoint2) ,',
  `%_(${name ?? 'Artboard'}) /UnicodeString (Name) ,`,
  `%_${String(name === undefined ? 1 : 0)} /Bool (IsArtboardDefaultName) ,`,
  '%_; ,',
];

/**
 * Native data written by `savedNative` or `writeNative` whose artboard array holds the given entries, each a list of lines such as `artboardEntry` gives, and whose cropmarks are the given edges, left, bottom, right and top.
 * The data must hold no raster, since it is edited as text.
 */
export const withArtboards = (
  native: Uint8Array,
  entries: ReadonlyArray<ReadonlyArray<string>>,
  cropmarks: readonly [number, number, number, number],
): Uint8Array => {
  const text = decoder.decode(native);
  const start = text.indexOf('%_/Array :\r%_/Dictionary :\r%_1 /Bool (IsArtboardSelected) ,\r');
  const end = text.indexOf('%_; (ArtboardArray) ,\r');
  const crop = /%AI3_Cropmarks: [^\r]*\r/u.exec(text);
  if (start === -1 || end === -1 || crop === null) {
    throw new Error('the native data has no artboard array or cropmarks to replace');
  }
  const array = ['%_/Array :', ...entries.flat()].map(line => `${line}\r`).join('');
  const edited = `${text.slice(0, start)}${array}${text.slice(end)}`;
  return encoder.encode(edited.replace(crop[0], `%AI3_Cropmarks: ${cropmarks.map(String).join(' ')}\r`));
};

/** A path object as those saves write it: no anchor count, the first point with `m`, a line to each further point, then the ending lines. */
export const savedPath = (points: ReadonlyArray<readonly [number, number]>, ending: ReadonlyArray<string>): Array<string> =>
  points.map(([x, y], index) => `${String(x)} ${String(y)} ${index === 0 ? 'm' : 'L'}`).concat(ending);

/** An art dictionary holding one placeholder entry, as those saves write after many objects. */
export const artDictionary: ReadonlyArray<string> = ['%_/ArtDictionary :', '%_(placeholder) /String (Name) ,', '%_;', '%_'];

/** A text object as those saves write it in a layer: its record, an empty line, an art dictionary and its appearance lines. The story itself lies outside the layers. */
export const savedText: ReadonlyArray<string> = [
  '/AI11Text :',
  '0 /FreeUndo ,',
  '0 /FrameIndex ,',
  '0 /StoryIndex ,',
  '2 /TextAntialiasing ,',
  ';',
  '',
  ...artDictionary,
  '0 0 Xd',
  '6 () XW',
];

/** Plugin art as those saves write it: `0 Ae`, a placeholder name with three numbers and `XP`, an art dictionary and `9 () XW`. */
export const savedPluginArt: ReadonlyArray<string> = ['0 Ae', '(placeholder) 0 1 2 XP', ...artDictionary, '9 () XW'];

/** Plugin art kept with its source art: the source art commented out with `%_` as a group, state lines, the group of art the plugin draws, then `0 Ae`, a placeholder name with three numbers and `XP`, an art dictionary and `9 () XW`. */
export const savedPluginArtWithSource = (source: ReadonlyArray<string>, drawn: ReadonlyArray<string>): Array<string> => [
  ...['0 Ae', 'u', ...source, 'U', '9 () XW'].map(line => `%_${line}`),
  '0 Ap',
  '0 A',
  '0 Xw',
  '0 Ae',
  'u',
  ...drawn,
  'U',
  '9 () XW',
  ...savedPluginArt,
];

/** An object with an effect as those saves write it: a group holding the art the effect draws, ended with `0 0 Xd` and `6 () XW`, then the source art commented out with `%_`, then the named appearance. */
export const savedEffect = (drawn: ReadonlyArray<string>, source: ReadonlyArray<string>): Array<string> => [
  '0 Ae',
  'u',
  ...drawn,
  'U',
  '0 0 Xd',
  '6 () XW',
  ...source.map(line => `%_${line}`),
  '1 (placeholder) XW',
];
