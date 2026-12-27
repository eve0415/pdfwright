// Fixed constants and evaluation order make IDCT rounding repeatable across runtimes.
const COSINE = [
  [1, 0.98078528040323043, 0.92387953251128674, 0.83146961230254524, Math.SQRT1_2, 0.55557023301960229, 0.38268343236508984, 0.19509032201612833],
  [1, 0.83146961230254524, 0.38268343236508984, -0.19509032201612819, -Math.SQRT1_2, -0.98078528040323043, -0.92387953251128685, -0.55557023301960218],
  [1, 0.55557023301960229, -0.38268343236508973, -0.98078528040323043, -Math.SQRT1_2, 0.1950903220161283, 0.92387953251128652, 0.83146961230254546],
  [1, 0.19509032201612833, -0.92387953251128674, -0.55557023301960218, Math.SQRT1_2, 0.83146961230254546, -0.38268343236508989, -0.98078528040323065],
];

const cosine = (position: number, frequency: number): number => {
  const value = COSINE[position < 4 ? position : 7 - position]?.[frequency] ?? 0;
  return position < 4 || frequency % 2 === 0 ? value : -value;
};

// The basis value of sample `position` for coefficient `frequency`, at index position * 8 + frequency.
const BASIS = Float64Array.from({ length: 64 }, (_, index) => cosine(Math.floor(index / 8), index % 8));

/** Rounds a value to the nearest 8-bit sample, saturating at 0 and 255. */
export const clamp = (value: number): number => Math.max(0, Math.min(255, Math.round(value)));

// ITU-T T.81 (1992), A.3.3, F.2.1.4 and F.2.1.5: dequantize the DC term, whose IDCT weight is 1/8 everywhere, then level-shift and clamp the result.
export const dcSample = (dc: number, quantization: Uint16Array): number => clamp(128 + (dc * (quantization[0] ?? 0)) / 8);

/** Working storage `inverseDctInto` needs: eight rows of the first pass, then the sums of the second. */
export const createInverseDctScratch = (): Float64Array => new Float64Array(128);

// ITU-T T.81 (1992), A.3.3 and F.2.1.5: inverse-DCT one dequantized 8-by-8 data unit and add the 8-bit level shift, writing sample (x, y) to destination[offset + y * stride + x].
// Each sum adds its terms in the order of increasing frequency, and a term whose coefficient is zero is left out: it is ±0, which changes no sum that starts at +0, so the samples are those of the full 8-term sums.
export const inverseDctInto = (coefficients: Int32Array, scratch: Float64Array, destination: Uint8Array, offset: number, stride: number): void => {
  let dcOnly = true;
  for (let index = 1; index < 64 && dcOnly; index++) {
    dcOnly = (coefficients[index] ?? 0) === 0;
  }
  if (dcOnly) {
    // Only S00 is nonzero, so every first-pass sum is S00 / √2 × 1 and every second-pass sum √2⁻¹ times that, the same value at every position.
    const level = clamp(128 + (Math.SQRT1_2 * (Math.SQRT1_2 * (coefficients[0] ?? 0))) / 4);
    for (let y = 0; y < 8; y++) {
      destination.fill(level, offset + y * stride, offset + y * stride + 8);
    }
    return;
  }
  scratch.fill(0);
  for (let row = 0; row < 8; row++) {
    const base = row * 8;
    let populated = false;
    for (let frequency = 0; frequency < 8; frequency++) {
      const coefficient = coefficients[base + frequency] ?? 0;
      if (coefficient === 0) {
        continue;
      }
      populated = true;
      const weighted = frequency === 0 ? Math.SQRT1_2 * coefficient : coefficient;
      for (let x = 0; x < 8; x++) {
        scratch[base + x] = (scratch[base + x] ?? 0) + weighted * (BASIS[x * 8 + frequency] ?? 0);
      }
    }
    if (populated) {
      // Row 0 is the second pass's frequency 0 and carries its 1/√2 scale; the other rows have a scale of 1.
      if (row === 0) {
        for (let x = 0; x < 8; x++) {
          scratch[x] = Math.SQRT1_2 * (scratch[x] ?? 0);
        }
      }
      for (let y = 0; y < 8; y++) {
        for (let x = 0; x < 8; x++) {
          scratch[64 + y * 8 + x] = (scratch[64 + y * 8 + x] ?? 0) + (scratch[base + x] ?? 0) * (BASIS[y * 8 + row] ?? 0);
        }
      }
    }
  }
  for (let y = 0; y < 8; y++) {
    const target = offset + y * stride;
    for (let x = 0; x < 8; x++) {
      destination[target + x] = clamp(128 + (scratch[64 + y * 8 + x] ?? 0) / 4);
    }
  }
};
