import type { Coordinate, IllustratorDocument } from '../model/illustratorDocument.ts';
import type { NativeOrigin } from './nativeOrigin.ts';
import type { NativeWriter } from './nativeWriter.ts';

import { InvalidArgumentError } from '@pdfwright/core';

import { coordinateNumber } from '../model/coordinateNumber.ts';
import { firstArtboard } from '../model/firstArtboard.ts';

import { createSerializedDictionaryWriter } from './serializedDictionary.ts';

export interface DocumentDataOptions {
  /** One identifier for each artboard, in the order of the artboards. */
  readonly artboardUuids: ReadonlyArray<string>;
  readonly nativeOrigin?: NativeOrigin;
}

const number = coordinateNumber;

const mismatch = (): InvalidArgumentError =>
  new InvalidArgumentError('artboardUuids must hold one identifier for each artboard', undefined, 'options.artboardUuids');

const bleedSides = (
  document: IllustratorDocument,
): { readonly top: Coordinate; readonly right: Coordinate; readonly bottom: Coordinate; readonly left: Coordinate } => {
  const bleed = document.bleed ?? 0;
  return typeof bleed === 'number' || 'numerator' in bleed ? { top: bleed, right: bleed, bottom: bleed, left: bleed } : bleed;
};

/**
 * Writes the minimal document-data dictionary with one entry for each artboard in the artboard array and optional bleed keys, and returns the writer offset at which each artboard's identifier stands.
 *
 * Every entry is written by the rule of the one-artboard dictionary recorded from Illustrator 30.8.2 saves: its corners as `PositionPoint1` and `PositionPoint2` in native coordinates, measured from the first artboard under either native origin; its name, or `Artboard n` as a default name; its `RulerOrigin`; and its `ArtboardUUID`. Only the first is selected.
 *
 * `RulerOrigin` is the artboard's upper-left corner on the canvas, whose y increases downward: the first artboard's is placed by its size, and each later one's lies as far from it as the artboards' corners lie from each other, as in a save of three artboards by Illustrator 31.0.1.
 */
export const writeDocumentData = (writer: NativeWriter, document: IllustratorDocument, options: DocumentDataOptions): ReadonlyArray<number> => {
  if (options.artboardUuids.length !== document.artboards.length) {
    throw mismatch();
  }
  const topLeft = options.nativeOrigin === 'artboard-top-left';
  // Native y is the model's, moved down by the first artboard's height under a top-left origin.
  const first = firstArtboard(document);
  const firstWidth = number(first.width);
  const firstHeight = number(first.height);
  const yOffset = topLeft ? -firstHeight : 0;
  const rulerX = topLeft ? 8191.5 - firstWidth / 2 : Math.floor(8191.5 - firstWidth / 2);
  const rulerY = topLeft ? 8191.5 + firstHeight / 2 : Math.floor(8191.5 - firstHeight / 2);
  const data = createSerializedDictionaryWriter(writer);
  writer.line('%AI9_BeginDocumentData');
  data.open('Document');
  data.open('Dictionary');
  data.int('AIDocumentCanvasSize', 16_383);
  data.open('Array');
  const uuidOffsets: Array<number> = [];
  for (const [index, artboard] of document.artboards.entries()) {
    const x = number(artboard.x ?? 0);
    const y = number(artboard.y ?? 0);
    const width = number(artboard.width);
    const height = number(artboard.height);
    data.open('Dictionary');
    data.bool('IsArtboardSelected', index === 0);
    data.bool('IsArtboardDefaultName', artboard.name === undefined);
    data.bool('IsArtboardLocked', false);
    data.rawLine('/FillStyle : 0 1 0 0 0 Xy');
    data.rawLine('0 J 0 j 1 w 10 M []0 d');
    data.rawLine('0 XR');
    data.rawLine('0 0 Xd');
    data.rawLine('/Def ; ');
    data.rawLine(' (EachArtboardColor) ,');
    data.point('PositionPoint1', [x, y + height + yOffset], 'RealPointRelToROrigin');
    data.point('PositionPoint2', [x + width, y + yOffset], 'RealPointRelToROrigin');
    data.real('PAR', 1);
    data.unicodeString('Name', artboard.name ?? `Artboard ${String(index + 1)}`);
    data.int('DisplayMark', 0);
    data.point('RulerOrigin', [rulerX + x, rulerY + (firstHeight - (y + height))], 'RealPoint');
    const uuid = options.artboardUuids[index];
    if (uuid === undefined) {
      throw mismatch();
    }
    uuidOffsets.push(data.asciiString('ArtboardUUID', uuid));
    data.close('');
  }
  data.close('ArtboardArray');
  data.int('CropAreaActive', 0);
  const bleed = bleedSides(document);
  if ([bleed.left, bleed.right, bleed.top, bleed.bottom].some(side => number(side) !== 0)) {
    data.real('BleedLeftValue', bleed.left);
    data.real('BleedRightValue', bleed.right);
    data.real('BleedTopValue', bleed.top);
    data.real('BleedBottomValue', bleed.bottom);
  }
  data.closeRecorded();
  data.close();
  writer.line('%AI9_EndDocumentData');
  return uuidOffsets;
};
