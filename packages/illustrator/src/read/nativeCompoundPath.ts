import type { PathGeometry } from '../model/illustratorDocument.ts';
import type { Cursor } from './nativeCursor.ts';
import type { LayerState } from './nativeGraphicState.ts';
import type { Drawing, PathObject } from './nativePaths.ts';
import type { Unholdable } from './nativeUnholdable.ts';

import { peekLine } from './nativeCursor.ts';
import { checkDepth } from './nativeGroupDepth.ts';
import { OBJECT_BYTES, holdItem } from './nativeHeld.ts';
import { drawingOf, isClipEnding, isPathStart, parsePathObject } from './nativePaths.ts';
import { consumeStateLine, skipArtDictionaries } from './nativeStateLines.ts';
import { HIDDEN } from './nativeUnholdable.ts';
import { unsupported } from './nativeUnsupported.ts';

interface CompoundMember {
  readonly object: PathObject;
  readonly drawing: Drawing | Unholdable;
  readonly hidden: boolean;
}

// Reads compound path members through the line that closes them, flattening a group member (0 Ae u … U) into its paths, as observed in files saved by Illustrator 28 to 31; every path of a group member hidden at its 0 Ae is hidden, whatever Xw lines stand inside it.
const readCompoundMembers = (
  cursor: Cursor,
  state: LayerState,
  closing: '*U' | 'U',
  depth: number,
  members: Array<CompoundMember>,
  hiddenGroup: boolean,
): void => {
  checkDepth(cursor.at(), depth);
  for (;;) {
    const line = peekLine(cursor);
    const offset = cursor.at();
    if (line === closing) {
      cursor.takeLine();
      return;
    }
    if (line === undefined || cursor.done()) {
      throw unsupported('compound path is unterminated', offset);
    }
    if (consumeStateLine(cursor, state)) {
      continue;
    }
    const opener = cursor.peekAhead(1);
    if (line === '0 Ae' && opener?.kind === 'line' && opener.text === 'u') {
      const hidden = hiddenGroup || state.hidden;
      cursor.takeLine();
      cursor.takeLine();
      readCompoundMembers(cursor, state, 'U', depth + 1, members, hidden);
      skipArtDictionaries(cursor);
      if (peekLine(cursor) === '9 () XW') {
        cursor.takeLine();
      }
    } else if (isPathStart(line)) {
      holdItem(state, OBJECT_BYTES);
      const hiddenBefore = state.hidden;
      const object = parsePathObject(cursor, state);
      if (object.gradient !== undefined) {
        throw unsupported('native gradient fill in a compound path', object.operator.offset);
      }
      // How a hidden member is drawn is still checked, and compared with the other members.
      members.push({ object, drawing: drawingOf(object, state), hidden: hiddenGroup || hiddenBefore || state.hidden });
    } else {
      throw unsupported(`unsupported compound path member ${line}`, offset);
    }
  }
};

// Follows 0 Ae and *u. Every member is drawn alike: painted with the same paints, fill rule and lock, or as a clipping path under the same fill rule.
interface CompoundPath {
  readonly geometry: PathGeometry;
  readonly drawing: Drawing;
}

/** A compound path left out because a member is, whole, since the model has no compound path without that member; `clip` tells whether it is a clipping path. */
interface UnholdableCompound extends Unholdable {
  readonly clip: boolean;
}

export const parseCompoundPath = (cursor: Cursor, state: LayerState, depth: number): CompoundPath | UnholdableCompound => {
  const members: Array<CompoundMember> = [];
  const opening = cursor.at();
  readCompoundMembers(cursor, state, '*U', depth, members, false);
  const drawn: Array<{ readonly object: PathObject; readonly drawing: Drawing }> = [];
  let unholdable: Unholdable | undefined;
  for (const { object, drawing, hidden } of members) {
    if (!('skip' in drawing)) {
      drawn.push({ object, drawing });
    }
    if (hidden) {
      unholdable ??= HIDDEN;
    } else if ('skip' in drawing) {
      unholdable ??= drawing;
    }
  }
  const [first] = drawn;
  // The model has one transparency for a compound path, so one whose members differ in it is left out.
  if (drawn.some(({ drawing }) => JSON.stringify(drawing.painting?.transparency) !== JSON.stringify(first?.drawing.painting?.transparency))) {
    unholdable ??= { skip: 'object-transparency', description: 'native compound path whose members differ in transparency' };
  }
  // Members drawn differently are refused whether or not another member is left out, and a member painted with a paint the model cannot hold is compared too.
  const signed = members.filter(member => member.drawing.signature !== undefined);
  const mismatch = signed.find(member => member.drawing.signature !== signed[0]?.drawing.signature);
  if (mismatch !== undefined) {
    throw unsupported('compound path members are drawn differently', mismatch.object.operator.offset);
  }
  if (unholdable !== undefined) {
    return { ...unholdable, clip: members.some(member => isClipEnding(member.object.ending)) };
  }
  if (first === undefined) {
    throw unsupported('compound path has no members', opening);
  }
  return { geometry: { subpaths: members.map(member => member.object.subpath), fillRule: first.drawing.fillRule }, drawing: first.drawing };
};
