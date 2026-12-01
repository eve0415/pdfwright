type IntegerArray = Uint8Array | Uint16Array | Uint32Array | Int16Array;

function isIntegerArray(value: unknown): value is IntegerArray {
  if (!ArrayBuffer.isView(value)) {
    return false;
  }
  const tag = Object.prototype.toString.call(value);
  return tag === '[object Uint8Array]' || tag === '[object Uint16Array]' || tag === '[object Uint32Array]' || tag === '[object Int16Array]';
}

/**
 * Reports the actual byte length and the first differing byte offset.
 * If one view is a prefix of the other, the offset marks the end of the shorter view.
 * Equal arrays report -1, and different array types report 'array type'.
 * Throws a TypeError if either argument is outside the accepted integer typed array types.
 */
export const comparison: (actual: IntegerArray, expected: IntegerArray) => [byteLength: number, firstDifference: number | 'array type'] = (
  actual: unknown,
  expected: unknown,
) => {
  if (!isIntegerArray(actual)) {
    throw new TypeError('actual must be a Uint8Array, Uint16Array, Uint32Array or Int16Array');
  }
  if (!isIntegerArray(expected)) {
    throw new TypeError('expected must be a Uint8Array, Uint16Array, Uint32Array or Int16Array');
  }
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
