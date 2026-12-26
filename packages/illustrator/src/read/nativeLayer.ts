import type { Layer } from '../model/illustratorDocument.ts';
import type { Cursor } from './nativeCursor.ts';
import type { GradientLibrary } from './nativeGradients.ts';
import type { SpotAlternates } from './nativeKeptDefinitions.ts';
import type { RegistrationNames } from './nativeRegistration.ts';
import type { SkipLog } from './skippedNativeContent.ts';

import { expectLine, peekLine } from './nativeCursor.ts';
import { initialLayerState } from './nativeGraphicState.ts';
import { checkModelDepth } from './nativeGroupDepth.ts';
import { OBJECT_BYTES, releaseItems } from './nativeHeld.ts';
import { CLIP_OR_LAYER_OPACITY, isWriterLayerTrailer, parseItems } from './nativeItems.ts';
import { checkKeptDefinitions } from './nativeKeptDefinitions.ts';
import { real, unitOf } from './nativeNumbers.ts';
import { skipArtDictionary } from './nativeStateLines.ts';
import { parseNativeLiteral } from './nativeTokenizer.ts';
import { unsupported } from './nativeUnsupported.ts';

export const parseLayer = (
  cursor: Cursor,
  log: SkipLog,
  spots: SpotAlternates,
  registration: RegistrationNames,
  gradients: GradientLibrary,
): Layer<Uint8Array> => {
  expectLine(cursor, '%AI5_BeginLayer');
  const lbLine = cursor.takeRecord();
  const lb = lbLine.text.split(' ', 16);
  // Adobe Illustrator File Format Specification (1998), 9.2: the first operands are visible, preview, enabled, printing, dimmed and hasMultiLayerMasks.
  if (
    lb.length !== 15 ||
    lb[14] !== 'Lb' ||
    lb[6] !== lb[0] ||
    lb[1] !== '1' ||
    (lb[2] !== '0' && lb[2] !== '1') ||
    (lb[3] !== '0' && lb[3] !== '1') ||
    lb[4] !== '0' ||
    lb[5] !== '0' ||
    lb[11] !== '0' ||
    lb[12] !== '50' ||
    lb[13] !== '0'
  ) {
    throw unsupported(`unsupported layer state ${lbLine.text}`, lbLine.offset);
  }
  const nameLine = cursor.takeRecord();
  if (!nameLine.text.endsWith(' Ln')) {
    throw unsupported('layer name is missing', nameLine.offset);
  }
  cursor.work.hold(OBJECT_BYTES + 2 * nameLine.text.length);
  const name = parseNativeLiteral(nameLine.text.slice(0, -3), nameLine.offset);
  const activation = cursor.takeRecord();
  if (activation.text !== '0 AE' && activation.text !== '1 AE') {
    throw unsupported('layer activation is missing', activation.offset);
  }
  skipArtDictionary(cursor);
  expectLine(cursor, lb[2] === '0' ? '1 A' : '0 A');
  const hidden = lb[0] === '0';
  if (hidden) {
    expectLine(cursor, '1 Xw');
  }
  let itemLock = lb[2] === '0';
  if (peekLine(cursor) === '0 A') {
    cursor.takeLine();
    itemLock = false;
  }
  // An empty hidden layer may end right after 1 Xw, as observed in files saved by Illustrator 28 to 31.
  if (!hidden || peekLine(cursor) !== 'LB') {
    expectLine(cursor, '0 Xw');
  }
  const state = initialLayerState(itemLock, registration, gradients, cursor.work);
  const mark = log.mark();
  const read = parseItems(cursor, { ending: 'layer', depth: 0 }, state, log);
  let { items } = read;
  if (state.unusedTransparency !== undefined) {
    throw unsupported(`native transparency line ${state.unusedTransparency.text} is used by no object`, state.unusedTransparency.offset);
  }
  let opacity = 1;
  if (isWriterLayerTrailer(cursor)) {
    const trailer = cursor.takeRecord();
    opacity = unitOf(trailer.text.split(' ')[1], trailer.offset, 'layer opacity');
    // The model has no layer blend mode, so the layer's objects are left out as one construct, as a group's are under its blend mode; a layer with no object paints nothing either way.
    if (!CLIP_OR_LAYER_OPACITY.test(trailer.text) && read.first !== undefined) {
      log.rollback(mark);
      log.skip('object-transparency', read.first, `native layer transparency ${trailer.text}`);
      items = [];
      releaseItems(state, 0);
    }
    expectLine(cursor, '0 0 Xd');
    expectLine(cursor, '7 () XW');
  }
  // Items the layer's blend mode left out create no model level.
  if (state.wrapsClip) {
    checkModelDepth(items, state.groupOffsets, 0);
  }
  expectLine(cursor, 'LB');
  expectLine(cursor, '%AI5_EndLayer--');
  const color: readonly [number, number, number] = [real(lb[8], lbLine.offset), real(lb[9], lbLine.offset), real(lb[10], lbLine.offset)];
  checkKeptDefinitions(items, state, spots);
  return { name, visible: lb[0] === '1', printable: lb[3] === '1', locked: lb[2] === '0', opacity, color, items };
};
