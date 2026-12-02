import type { SpotColor } from './illustratorDocument.ts';

import { formatNumber } from '@pdfwright/core';

import { nativeFractionDigits } from '../native/formatNativeNumber.ts';

// Spot components use ten fractional digits throughout their 0 to 1 range.
const componentDigits = nativeFractionDigits(1);
const nativeComponent = (component: number): string => formatNumber(component, componentDigits);

export const roundSpotComponent = (component: number): number => Number(nativeComponent(component));

const sameComponents = (left: ReadonlyArray<number>, right: ReadonlyArray<number>): boolean =>
  left.every((component, index) => {
    const other = right[index];
    return other !== undefined && (component === other || nativeComponent(component) === nativeComponent(other));
  });

export const sameAlternate = (left: SpotColor['alternate'], right: SpotColor['alternate']): boolean =>
  left.space === right.space &&
  sameComponents(left.components, right.components) &&
  (left.space !== 'rgb' || (right.space === 'rgb' && sameComponents(left.nativeCmyk, right.nativeCmyk)));
