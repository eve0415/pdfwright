/** `base` multiplied by itself `exponent` times, exact for whole numbers while the product is a safe integer, where engines may round `base ** exponent` differently (vectorLength.ts); `exponent` is a non-negative integer. */
export const wholePower = (base: number, exponent: number): number => {
  let power = 1;
  for (let count = 0; count < exponent; count++) {
    power *= base;
  }
  return power;
};
