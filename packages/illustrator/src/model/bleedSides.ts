import type { Coordinate, IllustratorDocument } from './illustratorDocument.ts';

/** The bleed on each side of every artboard, 0 where a document gives none. */
export const bleedSides = ({
  bleed = 0,
}: IllustratorDocument): { readonly top: Coordinate; readonly right: Coordinate; readonly bottom: Coordinate; readonly left: Coordinate } =>
  typeof bleed === 'number' || 'numerator' in bleed ? { top: bleed, right: bleed, bottom: bleed, left: bleed } : bleed;
