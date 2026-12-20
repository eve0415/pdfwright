import type { ClipGroup, Group, Item } from '../model/illustratorDocument.ts';
import type { NativeWriter } from './nativeWriter.ts';
import type { FillRuleState } from './writePath.ts';

import { UnsupportedFeatureError } from '@pdfwright/core';

import { blendModeCode, isCodedBlendMode } from './blendModeCodes.ts';
import { formatNativeNumber } from './formatNativeNumber.ts';
import { fillRuleLine, writeNativeGeometry } from './writePath.ts';

/** Whether the last `Xy` line written in the native stream is the neutral `0 1 0 0 0 Xy`, which every path and raster writes, or another, which a group's or a layer's transparency trailer writes. */
export interface TransparencyState {
  value: 'neutral' | 'other';
}

export interface WriteGroupOptions {
  readonly writeItem: (item: Item) => void;
  readonly yOffset?: number;
  /** The fill rule the layer's native stream has selected before the clipping path; nonzero when omitted. */
  readonly fillRuleState?: FillRuleState;
  /** The transparency line the native stream has last written, updated by what the group writes; neutral when omitted. */
  readonly transparencyState?: TransparencyState;
}

/**
 * Writes a clipping group with its clipping path after the painted items.
 * A clipping path writes `XR` only when its fill rule differs from the one its layer last selected, as the clipping paths in Illustrator 30.8.2 saves carry no `XR`. When the last `Xy` line written before it is not the neutral one, as after a group's or a layer's transparency trailer, it writes the neutral `0 1 0 0 0 Xy` first, in the place a path's own state gives that line, so that the clipping path does not stand under the earlier line. A closed clipping subpath ends with `h W n` and an open one with `H W N`, the grammar the reader accepts from files saved by Illustrator 28 to 31. A clip of several subpaths is a compound path whose members each end that way; those saves contain no compound clipping path, so this form is inferred from their compound paths.
 */
export const writeClipGroup = (writer: NativeWriter, group: ClipGroup, options: WriteGroupOptions): void => {
  const state = options.fillRuleState ?? { value: 'nonzero' };
  const transparency = options.transparencyState ?? { value: 'neutral' };
  const rule = group.clip.fillRule ?? 'nonzero';
  writer.line('0 Ae');
  writer.line('q');
  for (const item of group.items) {
    options.writeItem(item);
  }
  const writeState = (): void => {
    if (transparency.value !== 'neutral') {
      writer.line('0 1 0 0 0 Xy');
      transparency.value = 'neutral';
    }
    if (state.value !== rule) {
      writer.line(fillRuleLine(rule));
    }
    state.value = rule;
  };
  writeNativeGeometry(writer, group.clip, {
    yOffset: options.yOffset ?? 0,
    writeState,
    ending: closed => (closed ? ['h', 'W', 'n'] : ['H', 'W', 'N']),
  });
  writer.line('Q');
  writer.line('9 () XW');
};

/**
 * Writes an ordinary group and, when its opacity is not 1, it is isolated or its blend mode is not Normal, its transparency trailer `b a i 0 0 Xy`, `0 0 Xd` and `6 () XW`, whose first operand is the blend mode's native code.
 * A group whose blend mode has no confirmed code raises `UnsupportedFeatureError` with reason `illustrator-blend-mode`.
 */
export const writeGroup = (writer: NativeWriter, group: Group, options: WriteGroupOptions): void => {
  const blendMode = group.blendMode ?? 'Normal';
  if (!isCodedBlendMode(blendMode)) {
    throw new UnsupportedFeatureError(`group blend mode ${blendMode} has no confirmed native code`, 'illustrator-blend-mode');
  }
  writer.line('0 Ae');
  writer.line('u');
  for (const item of group.items) {
    options.writeItem(item);
  }
  writer.line('U');
  const opacity = group.opacity ?? 1;
  if (opacity !== 1 || group.isolated === true || blendMode !== 'Normal') {
    writer.line(`${String(blendModeCode(blendMode))} ${formatNativeNumber(opacity)} ${group.isolated === true ? '1' : '0'} 0 0 Xy`);
    writer.line('0 0 Xd');
    writer.line('6 () XW');
    if (options.transparencyState !== undefined) {
      options.transparencyState.value = 'other';
    }
  }
};
