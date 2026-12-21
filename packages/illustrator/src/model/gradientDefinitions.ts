import type { Coordinate, GradientStop, GradientStopColor, IllustratorDocument, Item, LinearGradient } from './illustratorDocument.ts';

import { ValidationError } from '@pdfwright/core';

import { formatNativeNumber } from '../native/formatNativeNumber.ts';

import { swatchNameKey } from './processSwatch.ts';

/** The name the first unnamed stop list takes; later ones add a number from 2. */
export const DEFAULT_GRADIENT_NAME = 'Unnamed gradient';

/** Whether a ramp end coordinate lies on the gradient grid of 0.0001 pt: its value written with ten fractional digits ends in six zeros. */
export const onGradientGrid = (value: Coordinate): boolean => (formatNativeNumber(value).split('.')[1] ?? '').length <= 4;

/** The nearest double to the multiple of 0.0001 nearest `value`: the division is correctly rounded, and adding 0 turns −0 into 0. */
export const toGradientGrid = (value: number): number => Math.round(value * 10_000) / 10_000 + 0;

/** A fraction of the ramp as the native copy writes it, a percentage. */
export const rampPercent = (value: number): string => formatNativeNumber(value * 100);

// A stop colour as the native copy writes it: its components, and a spot's name, alternate and tint counted down from full ink.
const colorTokens = (color: GradientStopColor): ReadonlyArray<string> => {
  if (color.kind === 'process') {
    return ['process', ...color.cmyk.map(component => formatNativeNumber(component))];
  }
  const { name, alternate } = color.spot;
  const tint = formatNativeNumber(1 - (color.tint ?? 1));
  return alternate.space === 'rgb'
    ? [
        'rgb',
        name,
        ...alternate.nativeCmyk.map(component => formatNativeNumber(component)),
        ...alternate.components.map(component => formatNativeNumber(component)),
        tint,
      ]
    : ['cmyk', name, ...alternate.components.map(component => formatNativeNumber(component)), tint];
};

/** Equal for two stop lists exactly when the native copy writes them alike; the last stop's midpoint is written as 50 whatever it is. */
export const stopListKey = (stops: ReadonlyArray<GradientStop>): string =>
  JSON.stringify(
    stops.map((stop, index) => [rampPercent(stop.offset), index === stops.length - 1 ? '50' : rampPercent(stop.midpoint ?? 0.5), ...colorTokens(stop.color)]),
  );

/** One gradient definition of the native copy. */
export interface GradientDefinition {
  readonly name: string;
  readonly stops: ReadonlyArray<GradientStop>;
}

export interface GradientDefinitions {
  /** One per distinct name, in the order of the names' UTF-8 bytes. */
  readonly definitions: ReadonlyArray<GradientDefinition>;
  /** The name each gradient of the document is written under. */
  readonly names: ReadonlyMap<LinearGradient, string>;
}

const gradientsIn = (items: ReadonlyArray<Item>, found: Array<LinearGradient>): void => {
  for (const item of items) {
    if (item.kind === 'path') {
      if (item.fill?.paint.kind === 'gradient') {
        found.push(item.fill.paint.gradient);
      }
    } else if (item.kind !== 'raster') {
      gradientsIn(item.items, found);
    }
  }
};

/**
 * Collects a validated document's gradients into native definitions: one stop list under each given name, refused with `ValidationError` reason `illustrator-model` when a name has two, and each distinct unnamed stop list named `Unnamed gradient`, `Unnamed gradient 2` and so on in paint order, skipping the names given anywhere in the document.
 */
export const gradientDefinitions = (document: IllustratorDocument): GradientDefinitions => {
  const gradients: Array<LinearGradient> = [];
  for (const layer of document.layers) {
    gradientsIn(layer.items, gradients);
  }
  const byName = new Map<string, { readonly key: string; readonly stops: ReadonlyArray<GradientStop> }>();
  for (const { name, stops } of gradients) {
    if (name === undefined) {
      continue;
    }
    const key = stopListKey(stops);
    const earlier = byName.get(name);
    if (earlier !== undefined && earlier.key !== key) {
      throw new ValidationError(`gradient name ${name} has two stop lists`, 'illustrator-model');
    }
    byName.set(name, { key, stops });
  }
  const given = new Set(byName.keys());
  const unnamed = new Map<string, string>();
  let next = 1;
  const names = new Map<LinearGradient, string>();
  for (const gradient of gradients) {
    if (gradient.name !== undefined) {
      names.set(gradient, gradient.name);
      continue;
    }
    const key = stopListKey(gradient.stops);
    let name = unnamed.get(key);
    if (name === undefined) {
      do {
        name = next === 1 ? DEFAULT_GRADIENT_NAME : `${DEFAULT_GRADIENT_NAME} ${String(next)}`;
        next++;
      } while (given.has(name));
      unnamed.set(key, name);
      byName.set(name, { key, stops: gradient.stops });
    }
    names.set(gradient, name);
  }
  const definitions = [...byName]
    .map(([name, { stops }]) => ({ key: swatchNameKey(name), definition: { name, stops } }))
    .toSorted((left, right) => (left.key < right.key ? -1 : left.key > right.key ? 1 : 0))
    .map(({ definition }) => definition);
  return { definitions, names };
};
