import type { GradientDefinition } from '../model/gradientDefinitions.ts';
import type { GradientStop } from '../model/illustratorDocument.ts';
import type { NativeToken, NativeWriter } from './nativeWriter.ts';

import { rampPercent } from '../model/gradientDefinitions.ts';

import { formatNativeNumber } from './formatNativeNumber.ts';

const formatAll = (values: ReadonlyArray<number>): Array<string> => values.map(value => formatNativeNumber(value));

// A stop as a %_BS line and its Bs twin commented out with %_: the colour, its type and the stop's midpoint and ramp point as percentages. A process colour is type 1, a spot with its CMYK alternate type 3 after its name and tint counted down from full ink, and the twin of a spot with an RGB alternate adds the RGB components and gives type 1 4, as the RGB spot paint operator Xx does with its flag 1.
const writeStop = (writer: NativeWriter, stop: GradientStop, midpoint: string): void => {
  const ramp = [midpoint, rampPercent(stop.offset)];
  const { color } = stop;
  let first: Array<NativeToken>;
  let twin: Array<NativeToken>;
  if (color.kind === 'process') {
    first = [...formatAll(color.cmyk), '1 1 6', ...ramp];
    twin = first;
  } else {
    const name = { utf8: color.spot.name };
    const tint = formatNativeNumber(1 - (color.tint ?? 1));
    const { alternate } = color.spot;
    const cmyk = formatAll(alternate.space === 'rgb' ? alternate.nativeCmyk : alternate.components);
    first = [...cmyk, name, tint, '3 1 6', ...ramp];
    twin = alternate.space === 'rgb' ? [...cmyk, ...formatAll(alternate.components), name, tint, '1 4 1 6', ...ramp] : first;
  }
  writer.line(...first, '%_BS');
  const [head = '', ...rest] = twin;
  writer.line(typeof head === 'string' ? `%_${head}` : head, ...rest, 'Bs');
};

/**
 * Writes the gradient definitions of the setup section, nothing when there are none: their count with `Bn`, then each definition between `%AI5_BeginGradient:` and `%AI5_EndGradient`, a linear one (type 0) with `Bd`, its stops from the end of the ramp back to its start and `BD`.
 * The Adobe Illustrator File Format Specification (1998) defines `Bn`, `Bd`, `Bs` and `BD`; the stop operands written here and the commented twin of each stop go beyond it, and no save by Illustrator has confirmed them. Each stop's line carries the midpoint of the span from it to the next stop, and the last stop's line, whose stop has no span after it, carries 50.
 */
export const writeGradientDefinitions = (writer: NativeWriter, definitions: ReadonlyArray<GradientDefinition>): void => {
  if (definitions.length === 0) {
    return;
  }
  writer.line(String(definitions.length), 'Bn');
  for (const { name, stops } of definitions) {
    writer.line('%AI5_BeginGradient:', { utf8: name });
    writer.line({ utf8: name }, '0', String(stops.length), 'Bd');
    writer.line('[');
    for (let index = stops.length - 1; index >= 0; index--) {
      const stop = stops[index];
      if (stop !== undefined) {
        writeStop(writer, stop, index === stops.length - 1 ? '50' : rampPercent(stop.midpoint ?? 0.5));
      }
    }
    writer.line('BD');
    writer.line('%AI5_EndGradient');
  }
};
