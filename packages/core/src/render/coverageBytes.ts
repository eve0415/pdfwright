/** A number rounded to the nearest integer, half up, as every coverage and colour byte of the renderer is rounded. */
export const roundHalfUp = (value: number): number => Math.floor(value + 0.5);

/** The product of two bytes as fractions of 255, Math.floor(a × b / 255 + 0.5) in integers for all a and b from 0 to 255. */
export const multiplyBytes = (a: number, b: number): number => {
  const product = a * b + 128;
  return (product + (product >> 8)) >> 8;
};

/** The union of two bytes as fractions of 255, ISO 32000-1:2008, 11.3.7.3, Union(b, s) = b + s − b × s, rounded half up. */
export const uniteBytes = (backdrop: number, source: number): number => {
  if (source === 0 || backdrop === 255) {
    return backdrop;
  }
  if (backdrop === 0 || source === 255) {
    return source;
  }
  return backdrop + multiplyBytes(source, 255 - backdrop);
};
