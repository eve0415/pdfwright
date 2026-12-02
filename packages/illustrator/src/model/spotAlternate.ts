import type { SpotColor } from './illustratorDocument.ts';

export const sameAlternate = (left: SpotColor['alternate'], right: SpotColor['alternate']): boolean =>
  left.space === right.space &&
  left.components.every((component, index) => component === right.components[index]) &&
  (left.space !== 'rgb' || (right.space === 'rgb' && left.nativeCmyk.every((component, index) => component === right.nativeCmyk[index])));
