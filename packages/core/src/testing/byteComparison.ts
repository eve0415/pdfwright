type IntegerArray = Uint8Array | Uint16Array | Uint32Array | Int16Array;

/**
 * Reports the actual byte length and the first differing byte offset.
 * If one view is a prefix of the other, the offset marks the end of the shorter view.
 * Equal arrays report -1, and different array types report 'array type'.
 */
export const comparison = (actual: IntegerArray, expected: IntegerArray): [byteLength: number, firstDifference: number | 'array type'] => {
  if (actual.constructor !== expected.constructor) {
    return [actual.byteLength, 'array type'];
  }
  const left = new Uint8Array(actual.buffer, actual.byteOffset, actual.byteLength);
  const right = new Uint8Array(expected.buffer, expected.byteOffset, expected.byteLength);
  const shorter = Math.min(left.length, right.length);
  for (let index = 0; index < shorter; index++) {
    if (left[index] !== right[index]) {
      return [left.length, index];
    }
  }
  return [left.length, left.length === right.length ? -1 : shorter];
};
