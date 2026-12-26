import type { GradientDefinition } from '../model/gradientDefinitions.ts';
import type { GradientStop } from '../model/illustratorDocument.ts';
import type { NativeToken, NativeWriter } from './nativeWriter.ts';

import { rampPercent } from '../model/gradientDefinitions.ts';
import { formatNativeNumber } from '../syntax/formatNativeNumber.ts';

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

// Files saved by Illustrator 28 to 31 list linear stops backwards and radial stops forwards.
// Each midpoint belongs to the span after its stop in ramp order, with 50 on the last stop.
export const writeGradientDefinitions = (writer: NativeWriter, definitions: ReadonlyArray<GradientDefinition>): void => {
  if (definitions.length === 0) {
    return;
  }
  writer.line(String(definitions.length), 'Bn');
  for (const { name, kind, stops } of definitions) {
    writer.line('%AI5_BeginGradient:', { utf8: name });
    writer.line({ utf8: name }, kind === 'linear' ? '0' : '1', String(stops.length), 'Bd');
    writer.line('[');
    for (let position = 0; position < stops.length; position++) {
      const index = kind === 'linear' ? stops.length - 1 - position : position;
      const stop = stops[index];
      if (stop !== undefined) {
        writeStop(writer, stop, index === stops.length - 1 ? '50' : rampPercent(stop.midpoint ?? 0.5));
      }
    }
    writer.line('BD');
    writer.line('%AI5_EndGradient');
  }
};
