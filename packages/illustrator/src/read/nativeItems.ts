import type { Item, PathGeometry } from '../model/illustratorDocument.ts';
import type { CodedBlendMode } from '../syntax/blendModeCodes.ts';
import type { Cursor } from './nativeCursor.ts';
import type { LayerState } from './nativeGraphicState.ts';
import type { LineRecord } from './nativeOutline.ts';
import type { Unholdable } from './nativeUnholdable.ts';
import type { SkipLog } from './skippedNativeContent.ts';

import { blendModeOfCode } from '../syntax/blendModeCodes.ts';

import { parseCompoundPath } from './nativeCompoundPath.ts';
import { expectLine, peekLine } from './nativeCursor.ts';
import { closeClipState, setGraphic } from './nativeGraphicState.ts';
import { checkDepth } from './nativeGroupDepth.ts';
import { OBJECT_BYTES, holdItem, releaseItems } from './nativeHeld.ts';
import { numbers, unitOf } from './nativeNumbers.ts';
import { drawingOf, isClipEnding, isPathStart, parsePathObject, pathItem } from './nativePaths.ts';
import { parseRaster } from './nativeRaster.ts';
import { ART_DICTIONARY, TRANSPARENCY_LINE, consumeStateLine, isNamedAppearance, skipArtDictionaries } from './nativeStateLines.ts';
import { matchLiteralLine, parseNativeLiteral } from './nativeTokenizer.ts';
import { HIDDEN } from './nativeUnholdable.ts';
import { unsupported } from './nativeUnsupported.ts';
import { skipLog } from './skippedNativeContent.ts';

export const CLIP_OR_LAYER_OPACITY: RegExp = /^0 (\S+) 0 2 0 Xy$/u;
// The layer trailer's transparency line under any blend mode code, so that the layer's own line ends the layer's items whatever its code.
const LAYER_TRANSPARENCY = /^(?:[0-9]|1[0-5]) \S+ 0 2 0 Xy$/u;
// A clipping group's and a group's own transparency line under a blend mode code other than 0, in the shape the writer gives their opacity.
const CLIP_BLEND = /^(?:[1-9]|1[0-5]) \S+ 0 2 0 Xy$/u;
const GROUP_BLEND = /^(?:[1-9]|1[0-5]) \S+ [01] 0 0 Xy$/u;

export const isWriterLayerTrailer = (cursor: Cursor): boolean => {
  if (!LAYER_TRANSPARENCY.test(peekLine(cursor) ?? '')) {
    return false;
  }
  const next = cursor.peekAhead(1);
  const appearance = cursor.peekAhead(2);
  return next?.kind === 'line' && next.text === '0 0 Xd' && appearance?.kind === 'line' && appearance.text === '7 () XW';
};

interface Appearance {
  readonly opacity: number;
  readonly isolated: boolean;
  readonly blendMode: CodedBlendMode;
}

// Whether a line starts an object: a path, a group, clipping group, compound path or plugin art after its Ae flag, a raster, a text object, or a sublayer.
const isObjectStart = (line: string): boolean =>
  isPathStart(line) || /^\d+ Ae$/u.test(line) || line === '%AI5_File:' || line === '/AI11Text :' || line === '%AI5_BeginLayer';

// Whether no object stands between the cursor and the layer's LB. Each look-ahead stops at the next object, and the lines it looks at are read once more afterwards, so the read stays linear.
const endsLayer = (cursor: Cursor): boolean => {
  for (const { text } of cursor.linesAhead()) {
    if (text === 'LB' || isObjectStart(text)) {
      return text === 'LB';
    }
  }
  return false;
};

interface ItemScope {
  readonly ending: 'layer' | 'group' | 'clip';
  readonly depth: number;
  /** Whether the scope is a group among a clipping group's items, which may hold that clipping group's clipping path as its only object. */
  readonly clipObject?: boolean;
}

/**
 * Reads what follows a group's `U`, a clipping group's `Q` or another object that ends the same way: art dictionaries, then either `9 () XW`, or state lines and `0 0 Xd` with an `n () XW` line, in which case a transparency line among those state lines belongs to the object, as the writer's `0 a k 0 0 Xy` does. State lines not followed by `0 0 Xd` set state for the objects after the object, except ambiguous non-neutral transparency. The raster state before %AI5_File: belongs to the raster. A named appearance, `n (name) XW`, or a transparency a group cannot hold leaves the object out.
 */
const readGroupEnd = (cursor: Cursor, state: LayerState, kind: 'group' | 'clip', scope: ItemScope['ending'], first: boolean): Appearance | Unholdable => {
  const neutral = { opacity: 1, isolated: false, blendMode: 'Normal' } as const;
  state.loose = false;
  state.named = false;
  skipArtDictionaries(cursor);
  if (peekLine(cursor) === '9 () XW') {
    cursor.takeLine();
    return neutral;
  }
  const before = state.graphic.transparency;
  const beforeAmbiguous = state.ambiguous.has('transparency');
  // A transparency line here may be the object's own, so it is not yet taken to replace a line no object has used.
  const beforeUnused = state.unusedTransparency;
  state.unusedTransparency = undefined;
  let transparency: LineRecord | undefined;
  // The writer's layer opacity lines end the layer, not the group.
  while (!isWriterLayerTrailer(cursor)) {
    const record = cursor.peek();
    if (record?.kind === 'line' && TRANSPARENCY_LINE.test(record.text)) {
      // The writer puts Xy before the raster's stroke defaults, fill rule and source marker, even after a bare U.
      const style = cursor.peekAhead(1);
      const rule = cursor.peekAhead(2);
      const source = cursor.peekAhead(3);
      if (
        style?.kind === 'line' &&
        style.text === '0 J 0 j 1 w 10 M []0 d' &&
        rule?.kind === 'line' &&
        rule.text === '0 XR' &&
        source?.kind === 'line' &&
        source.text === '%AI5_File:'
      ) {
        break;
      }
      transparency = record;
    }
    const line = peekLine(cursor);
    if (!consumeStateLine(cursor, state)) {
      break;
    }
    state.loose ||= line !== ART_DICTIONARY;
  }
  if (peekLine(cursor) !== '0 0 Xd') {
    // Without 0 0 Xd, a transparency line here may be the object's or the next object's, so only the neutral one is read, as state for the objects after it.
    if (transparency !== undefined && transparency.text !== '0 1 0 0 0 Xy') {
      throw unsupported(`native transparency line ${transparency.text} after an object's end has no 0 0 Xd`, transparency.offset);
    }
    // The neutral line stays in effect for the objects after the object, so it replaces a line no object has used.
    if (transparency !== undefined && beforeUnused !== undefined) {
      throw unsupported(`native transparency line ${beforeUnused.text} is used by no object`, beforeUnused.offset);
    }
    state.unusedTransparency ??= beforeUnused;
    return neutral;
  }
  state.loose = false;
  cursor.takeLine();
  const appearance = cursor.takeRecord();
  const named = isNamedAppearance(appearance.text);
  if (appearance.text !== '6 () XW' && !named) {
    throw unsupported(`unsupported native appearance ${appearance.text}`, appearance.offset);
  }
  // The transparency line belongs to the group, so the objects after it keep the transparency state in effect before it.
  setGraphic(state, 'transparency', before);
  state.unusedTransparency = beforeUnused;
  if (beforeAmbiguous) {
    state.ambiguous.add('transparency');
  }
  const line = transparency === undefined || transparency.text === '0 1 0 0 0 Xy' ? undefined : transparency;
  const group = line === undefined ? null : /^((?:[0-9]|1[0-5])) (\S+) ([01]) 0 0 Xy$/u.exec(line.text);
  if (line !== undefined && kind === 'clip' && appearance.text === '6 () XW') {
    const clipOpacity = CLIP_OR_LAYER_OPACITY.exec(line.text)?.[1];
    if (clipOpacity !== undefined) {
      // The page applies ca and CA to a non-isolated, non-knockout transparency form containing the clip (ISO 32000-1:2008, 11.6.6).
      return { opacity: unitOf(clipOpacity, line.offset, 'clipping group opacity'), isolated: false, blendMode: 'Normal' };
    }
  }
  // A line under a blend mode code other than 0 in the shape the writer gives the object's opacity is the object's own, as that line is under the code 0, so it leaves the object alone out.
  const ownBlend = line !== undefined && appearance.text === '6 () XW' && (kind === 'clip' ? CLIP_BLEND : GROUP_BLEND).test(line.text);
  // A group's line under the code 0 in that shape is the group's own whatever appearance follows it.
  const own = ownBlend || (kind === 'group' && group?.[1] === '0');
  // Other unsupported transparency at layer end is ambiguous when it could apply to earlier siblings too.
  if (line !== undefined && !own && scope === 'layer' && !first && endsLayer(cursor)) {
    throw unsupported(`unsupported native ${kind === 'clip' ? 'clipping group' : 'group'} transparency ${line.text}`, line.offset);
  }
  if (named) {
    state.named = true;
    return { skip: 'appearance', description: `native ${kind === 'clip' ? 'clipping group' : 'group'} with a named appearance` };
  }
  if (line === undefined) {
    return neutral;
  }
  const blendMode = kind === 'group' && group !== null ? blendModeOfCode(Number(group[1])) : undefined;
  if (group !== null && blendMode !== undefined) {
    return { opacity: unitOf(group[2], line.offset, 'group opacity'), isolated: group[3] === '1', blendMode };
  }
  return { skip: 'object-transparency', description: `native ${kind === 'clip' ? 'clipping group' : 'group'} transparency ${line.text}` };
};

/** The clipping path that ends a clipping group's items, or the construct it is part of, which leaves the whole clipping group out. */
type ClipRead = { readonly geometry: PathGeometry } | Unholdable;

interface ScopeItems {
  readonly items: Array<Item<Uint8Array>>;
  readonly clip: ClipRead | undefined;
  /** The offset of the first line after the state lines that start the scope, where its first object starts, or undefined when the scope holds no object. */
  readonly first: number | undefined;
}

// Checks that a clipping path ends its clipping group's items, as the last object before Q.
const finishClipItems = (cursor: Cursor, ending: ItemScope['ending'], offset: number): void => {
  if (ending !== 'clip') {
    throw unsupported('native clipping path outside a clipping group', offset);
  }
  skipArtDictionaries(cursor);
  if (peekLine(cursor) !== 'Q') {
    throw unsupported('native clipping path is not the last object of its clipping group', cursor.at());
  }
};

// A text object's record in a layer: entry lines up to ; and an empty line. The story, its frame and its styles are in the document's text data, outside the layers, as observed in files saved by Illustrator 28 to 31.
const skipTextRecord = (cursor: Cursor): void => {
  expectLine(cursor, '/AI11Text :');
  for (let entry = cursor.takeRecord(); entry.text !== ';'; entry = cursor.takeRecord()) {
    if (!/^-?\d+ \/[A-Za-z]+ ,$/u.test(entry.text)) {
      throw unsupported(`unsupported native text record line ${entry.text}`, entry.offset);
    }
  }
  expectLine(cursor, '');
};

// Plugin art: its name, one PostScript literal string, and three numbers, after 0 Ae.
const PLUGIN_ART = [/^/u, /^ (\S+) (\S+) (\S+) XP$/u] as const;

const PLUGIN: Unholdable = { skip: 'plugin-art', description: 'native plugin art' };

// Checks a plugin line, which follows its 0 Ae.
const checkPluginLine = (opening: LineRecord): void => {
  const plugin = matchLiteralLine(opening.text, ...PLUGIN_ART);
  if (plugin === undefined) {
    throw unsupported(`unknown native group opener ${opening.text}`, opening.offset);
  }
  parseNativeLiteral(plugin[1] ?? '', opening.offset);
  numbers(plugin.slice(2, 5), opening.offset);
};

// Whether the cursor stands on plugin art's source art: a group commented out with %_, from %_0 Ae and %_u to %_U and %_9 () XW, that no named appearance follows. The look-ahead stops at the end of the commented lines, which are read once more afterwards, so the read stays linear.
const isPluginSource = (cursor: Cursor): boolean => {
  const opener = cursor.peekAhead(1);
  if (peekLine(cursor) !== '%_0 Ae' || opener?.kind !== 'line' || opener.text !== '%_u') {
    return false;
  }
  let count = 0;
  let [beforeLast, last]: [string, string] = ['', ''];
  let after = '';
  for (const { text } of cursor.linesAhead()) {
    if (!text.startsWith('%_')) {
      after = text;
      break;
    }
    count++;
    [beforeLast, last] = [last, text];
  }
  return count >= 4 && beforeLast === '%_U' && last === '%_9 () XW' && !isNamedAppearance(after);
};

/** One object as read: an item, a clipping path with the offset a misplaced one is refused at, or a construct the model cannot hold. */
type ObjectRead = { readonly item: Item<Uint8Array> } | { readonly clip: ClipRead; readonly at: number } | Unholdable;

// Reads the object that starts at the cursor, whole, with every state line in it; `first` tells whether no object precedes it in its run of items.
const readObject = (cursor: Cursor, { ending, depth }: ItemScope, state: LayerState, log: SkipLog, first: boolean): ObjectRead => {
  const line = peekLine(cursor) ?? '';
  const offset = cursor.at();
  if (line === '0 Ae' || line === '1 Ae') {
    cursor.takeLine();
    const opening = cursor.takeRecord();
    const locked = state.lock;
    // 1 Ae before u or q is read without effect, as 0 Ae; what the flag records is not known, so it is refused anywhere else.
    if (line === '1 Ae' && opening.text !== 'u' && opening.text !== 'q') {
      throw unsupported(`unsupported native object flag 1 Ae before ${opening.text}`, offset);
    }
    if (opening.text === 'q') {
      const mark = log.mark();
      state.saved.push({ graphic: { ...state.graphic }, ambiguous: new Set(state.ambiguous) });
      const clipped = parseItems(cursor, { ending: 'clip', depth: depth + 1 }, state, log);
      expectLine(cursor, 'Q');
      closeClipState(state);
      const end = readGroupEnd(cursor, state, 'clip', ending, first);
      if (clipped.clip === undefined) {
        throw unsupported('native clipping group has no clipping path', opening.offset);
      }
      if ('skip' in clipped.clip) {
        return clipped.clip;
      }
      if ('skip' in end) {
        return end;
      }
      const clip = { kind: 'clipGroup', locked, clip: clipped.clip.geometry, items: clipped.items } as const;
      // Return an emptied clip without an opacity group so the caller keeps its inner skip counts.
      if (end.opacity === 1 || (clip.items.length === 0 && log.mark() !== mark)) {
        return { item: clip };
      }
      state.wrapsClip = true;
      state.groupOffsets.set(clip, offset);
      return { item: { kind: 'group', locked, ...end, items: [clip] } };
    }
    if (opening.text === 'u') {
      const grouped = parseItems(cursor, { ending: 'group', depth: depth + 1, clipObject: ending === 'clip' }, state, log);
      expectLine(cursor, 'U');
      if (grouped.clip !== undefined) {
        // A group that holds its clipping group's clipping path clips as that path does, so it ends with no transparency and no appearance of its own.
        skipArtDictionaries(cursor);
        expectLine(cursor, '9 () XW');
        return { clip: grouped.clip, at: offset };
      }
      const end = readGroupEnd(cursor, state, 'group', ending, first);
      return 'skip' in end ? end : { item: { kind: 'group', locked, items: grouped.items, ...end } };
    }
    if (opening.text === '*u') {
      const compound = parseCompoundPath(cursor, state, depth);
      if ('skip' in compound) {
        return compound.clip
          ? { clip: { skip: compound.skip, description: compound.description }, at: offset }
          : { skip: compound.skip, description: compound.description };
      }
      const { geometry, drawing } = compound;
      return drawing.painting === undefined ? { clip: { geometry }, at: offset } : { item: pathItem(geometry, drawing.painting, drawing.locked) };
    }
    checkPluginLine(opening);
    readGroupEnd(cursor, state, 'group', ending, first);
    return PLUGIN;
  }
  if (isPathStart(line)) {
    const object = parsePathObject(cursor, state);
    const drawing = drawingOf(object, state);
    // A 1 Xw between the anchor count and the first point hides the path it stands in, as a lock line there locks it.
    if (state.hidden) {
      return isClipEnding(object.ending) ? { clip: HIDDEN, at: object.operator.offset } : HIDDEN;
    }
    if ('skip' in drawing) {
      // A clipping path left out takes its clipping group with it.
      return isClipEnding(object.ending) ? { clip: drawing, at: object.operator.offset } : drawing;
    }
    const geometry: PathGeometry = { subpaths: [object.subpath], fillRule: drawing.fillRule };
    return drawing.painting === undefined ? { clip: { geometry }, at: object.operator.offset } : { item: pathItem(geometry, drawing.painting, drawing.locked) };
  }
  if (line === '%AI5_File:') {
    const raster = parseRaster(cursor, state);
    return 'skip' in raster ? raster : { item: raster };
  }
  if (line === '/AI11Text :') {
    skipTextRecord(cursor);
    readGroupEnd(cursor, state, 'group', ending, first);
    return { skip: 'text', description: 'native text object' };
  }
  throw unsupported(`unknown native layer operator ${line}`, offset);
};

/** The object read last in a run of items: where it starts, the skip log's position and the bytes the items held before it, and whether its item was kept. */
interface Previous {
  readonly offset: number;
  readonly mark: ReturnType<SkipLog['mark']>;
  readonly itemBytes: number;
  readonly kept: boolean;
  /** Whether a named appearance followed it already. */
  readonly named: boolean;
  /** Whether it is a group left out because skips emptied it, rather than for a kind of its own. */
  readonly emptied: boolean;
}

export const parseItems = (cursor: Cursor, scope: ItemScope, state: LayerState, log: SkipLog): ScopeItems => {
  const { ending, depth } = scope;
  checkDepth(cursor.at(), depth);
  const items: Array<Item<Uint8Array>> = [];
  let previous: Previous | undefined;
  // Whether a line other than an art dictionary stands between the previous object and the cursor.
  let apart = false;
  let first: number | undefined;
  // A named appearance belongs to the object right before it, which is left out whole, with any construct counted inside it; an object already left out for a kind of its own stays counted under that kind.
  const leaveOutPrevious = (last: Previous): void => {
    previous = { ...last, kept: false, named: true, emptied: false };
    if (!last.kept && !last.emptied) {
      return;
    }
    if (last.kept) {
      items.pop();
      releaseItems(state, last.itemBytes);
    }
    log.rollback(last.mark);
    log.skip('appearance', last.offset, 'native object with a named appearance');
  };
  for (;;) {
    const line = peekLine(cursor);
    const offset = cursor.at();
    if (line === undefined || cursor.done()) {
      throw unsupported(cursor.done() ? 'native items are unterminated' : 'unexpected raster bytes in layer', offset);
    }
    if ((ending === 'layer' && (line === 'LB' || isWriterLayerTrailer(cursor))) || (ending === 'group' && line === 'U')) {
      return { items, clip: undefined, first };
    }
    if (consumeStateLine(cursor, state)) {
      apart ||= line !== ART_DICTIONARY;
      continue;
    }
    first ??= offset;
    if (line === '%AI5_BeginLayer') {
      throw unsupported('sublayers are unsupported', offset);
    }
    if (line === '%_0 Ae' && isPluginSource(cursor)) {
      // Plugin art kept with its source art is that source art commented out with %_ as a group, the lock, hidden and Ap lines of the art the plugin draws, a group holding that art, then 0 Ae, the plugin line, its art dictionaries and 9 () XW. It is left out whole, as one object, hidden when it starts after 1 Xw whatever Xw lines stand inside it. The drawn art is read through, so that its state lines set state as kept art's do, but with a log of its own, so that nothing in it is counted or refused before the plugin line shows the whole to be plugin art.
      const mark = log.mark();
      const { itemBytes } = state;
      const left = state.hidden ? HIDDEN : PLUGIN;
      while (peekLine(cursor)?.startsWith('%_') === true) {
        cursor.takeLine();
      }
      while (/^[01] (?:A|Ap|Xw)$/u.test(peekLine(cursor) ?? '')) {
        consumeStateLine(cursor, state);
      }
      const opener = cursor.peekAhead(1);
      if (peekLine(cursor) !== '0 Ae' || opener?.kind !== 'line' || opener.text !== 'u') {
        throw unsupported(`unknown native layer operator ${line}`, offset);
      }
      const drawnAt = cursor.at();
      cursor.takeLine();
      cursor.takeLine();
      const drawn = parseItems(cursor, { ending: 'group', depth: scope.depth + 1, clipObject: ending === 'clip' }, state, skipLog('skip'));
      releaseItems(state, itemBytes);
      expectLine(cursor, 'U');
      skipArtDictionaries(cursor);
      expectLine(cursor, '9 () XW');
      expectLine(cursor, '0 Ae');
      checkPluginLine(cursor.takeRecord());
      skipArtDictionaries(cursor);
      expectLine(cursor, '9 () XW');
      state.loose = false;
      state.named = false;
      apart = false;
      log.refuse(left.skip, offset, left.description);
      if (drawn.clip !== undefined) {
        finishClipItems(cursor, ending, drawnAt);
        return { items, clip: left, first };
      }
      log.skip(left.skip, offset, left.description);
      previous = { offset, mark, itemBytes, kept: false, named: false, emptied: false };
      continue;
    }
    if (line.startsWith('%_') || isNamedAppearance(line)) {
      // An object with an effect is written as a group holding the art the effect draws, then its source art commented out with %_, then its named appearance, as observed in files saved by Illustrator 28 to 31; one without an effect has the named appearance right after it.
      if (previous === undefined || previous.named || apart) {
        throw unsupported(line.startsWith('%_') ? `unknown native layer operator ${line}` : 'named native appearances are unsupported', offset);
      }
      while (peekLine(cursor)?.startsWith('%_') === true) {
        cursor.takeLine();
      }
      if (!isNamedAppearance(peekLine(cursor) ?? '')) {
        throw unsupported(`unknown native layer operator ${line}`, offset);
      }
      cursor.takeLine();
      leaveOutPrevious(previous);
      continue;
    }
    const mark = log.mark();
    const { hidden, itemBytes } = state;
    // Grammar the reader does not know is refused as such, hidden or not.
    if (hidden && isObjectStart(line)) {
      log.refuse(HIDDEN.skip, offset, HIDDEN.description);
    }
    holdItem(state, OBJECT_BYTES);
    const read = readObject(cursor, scope, state, log, previous === undefined);
    apart = state.loose;
    const { named } = state;
    state.loose = false;
    state.named = false;
    if ('clip' in read) {
      // A clipping group's clipping path may be the only object of a group that is the clipping group's last object.
      if (ending === 'group' && scope.clipObject === true && previous === undefined) {
        skipArtDictionaries(cursor);
        if (peekLine(cursor) !== 'U') {
          throw unsupported('native clipping path is not the only object of its group', cursor.at());
        }
      } else {
        finishClipItems(cursor, ending, read.at);
      }
      // A clipping path is never left out alone: the clipping group goes with it.
      return { items, clip: hidden ? HIDDEN : read.clip, first };
    }
    if (hidden || 'skip' in read) {
      const { skip, description } = 'skip' in read && !hidden ? read : HIDDEN;
      releaseItems(state, itemBytes);
      log.rollback(mark);
      log.skip(skip, offset, description);
      previous = { offset, mark, itemBytes, kept: false, named, emptied: false };
    } else if ((read.item.kind === 'group' || read.item.kind === 'clipGroup') && read.item.items.length === 0 && log.mark() !== mark) {
      releaseItems(state, itemBytes);
      // Keep the inner skip counts for a group emptied by skips.
      log.skip('emptied-group', offset, 'native group whose items were all left out');
      previous = { offset, mark, itemBytes, kept: false, named: false, emptied: true };
    } else {
      if (read.item.kind === 'group' || read.item.kind === 'clipGroup') {
        state.groupOffsets.set(read.item, offset);
      }
      items.push(read.item);
      previous = { offset, mark, itemBytes, kept: true, named: false, emptied: false };
    }
  }
};
