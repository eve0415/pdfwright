// JPEG builders shared by the tests: marker segments, Huffman and quantisation tables and DC-only baseline images (ITU-T T.81 (1992)). Internal to the tests, not exported from testing.ts.

// ITU-T T.81 (1992), B.1.1.4: a marker, then a two-byte length that counts itself, then the parameters.
export const segment = (marker: number, payload: ReadonlyArray<number>): Array<number> => [
  0xff,
  marker,
  Math.floor((payload.length + 2) / 256),
  (payload.length + 2) % 256,
  ...payload,
];

// ITU-T T.81 (1992), B.2.4.1: Pq and Tq in one byte, then 64 elements.
export const dqt = (selector: number, values: ReadonlyArray<number>): Array<number> => segment(0xdb, [selector, ...values]);

// ITU-T T.81 (1992), B.2.4.2: Tc and Th in one byte, 16 code-length counts, then the values.
export const dht = (selector: number, counts: ReadonlyArray<number>, symbols: ReadonlyArray<number>): Array<number> =>
  segment(0xc4, [selector, ...counts, ...Array.from({ length: 16 - counts.length }, () => 0), ...symbols]);

// ITU-T T.81 (1992), B.2.2: P, Y, X, Nf, then Ci, Hi and Vi, Tqi for each component.
export const sof = (input: {
  readonly height: number;
  readonly width: number;
  readonly components: ReadonlyArray<ReadonlyArray<number>>;
  readonly marker?: number;
}): Array<number> =>
  segment(input.marker ?? 0xc0, [
    8,
    Math.floor(input.height / 256),
    input.height % 256,
    Math.floor(input.width / 256),
    input.width % 256,
    input.components.length,
    ...input.components.flat(),
  ]);

// ITU-T T.81 (1992), B.2.3: Ns, then Csj and Tdj, Taj for each component, then Ss, Se and Ah, Al.
export const sos = (components: ReadonlyArray<ReadonlyArray<number>>, spectral: ReadonlyArray<number> = [0, 63, 0]): Array<number> =>
  segment(0xda, [components.length, ...components.flat(), ...spectral]);

// ITU-T T.81 (1992), B.2.4.4: the restart interval in MCUs.
export const dri = (interval: number): Array<number> => segment(0xdd, [Math.floor(interval / 256), interval % 256]);

export const jpeg = (headers: ReadonlyArray<ReadonlyArray<number>>, entropy: ReadonlyArray<number>): Uint8Array =>
  Uint8Array.from([0xff, 0xd8, ...headers.flat(), ...entropy, 0xff, 0xd9]);

// A quantisation table of 8 for the DC coefficient and 1 for every AC coefficient (ITU-T T.81 (1992), B.2.4.1).
export const Q_EIGHT: Array<number> = dqt(0, [8, ...Array.from({ length: 63 }, () => 1)]);

// One one-bit code, 0, for the AC end-of-block symbol.
export const AC_EOB: Array<number> = dht(0x10, [1], [0]);

// DC categories 0 to 11 as the four-bit codes 0000 to 1011 (ITU-T T.81 (1992), Table F.1 and Annex C).
export const DC_CATEGORIES: Array<number> = dht(
  0x00,
  [0, 0, 0, 12],
  Array.from({ length: 12 }, (_, index) => index),
);

// ITU-T T.81 (1992), F.1.2.1.1: a DC difference is its category's code followed by the category's count of magnitude bits, negative values in ones' complement.
export const dcBits = (difference: number): string => {
  const magnitude = Math.abs(difference);
  const category = magnitude === 0 ? 0 : magnitude.toString(2).length;
  const value = difference >= 0 ? difference : difference + 2 ** category - 1;
  return category.toString(2).padStart(4, '0') + (category === 0 ? '' : value.toString(2).padStart(category, '0'));
};

// ITU-T T.81 (1992), B.1.1.5 and F.1.2.3: the bits are padded with ones to a byte boundary, and a 0xFF byte is followed by a stuffed 0x00.
export const entropyBytes = (bits: string): Array<number> => {
  const padded = bits.padEnd(Math.ceil(bits.length / 8) * 8, '1');
  return Array.from({ length: padded.length / 8 }, (_, index) => Number.parseInt(padded.slice(index * 8, index * 8 + 8), 2)).flatMap(value =>
    value === 0xff ? [0xff, 0] : [value],
  );
};

export interface DcImage {
  readonly width: number;
  readonly height: number;
  /** The sampling factor byte of each component, whose identifiers run from 1; one grey component by default. */
  readonly sampling?: ReadonlyArray<number>;
  /** One DC difference per data unit in decoding order; every data unit then ends its AC coefficients at once. */
  readonly differences: ReadonlyArray<number>;
  readonly interval?: number;
  readonly dnl?: { readonly frameHeight: number; readonly lines: number };
  readonly before?: ReadonlyArray<ReadonlyArray<number>>;
}

export interface Layout {
  /** Each component's horizontal and vertical data units per MCU. */
  readonly factors: ReadonlyArray<{ readonly horizontal: number; readonly vertical: number }>;
  readonly maxHorizontal: number;
  readonly maxVertical: number;
  readonly mcuColumns: number;
  readonly mcuRows: number;
  readonly unitsPerMcu: number;
}

// ITU-T T.81 (1992), A.2.2 and A.2.3: a scan of one component is non-interleaved, one data unit per MCU in raster order over the component, while an interleaved scan's MCU holds Hi × Vi data units of each component.
export const layout = (image: { readonly width: number; readonly height: number; readonly sampling?: ReadonlyArray<number> }): Layout => {
  const sampling = image.sampling ?? [0x11];
  const factors = sampling.map(value =>
    sampling.length === 1 ? { horizontal: 1, vertical: 1 } : { horizontal: Math.floor(value / 16), vertical: value % 16 },
  );
  const maxHorizontal = Math.max(...factors.map(factor => factor.horizontal));
  const maxVertical = Math.max(...factors.map(factor => factor.vertical));
  return {
    factors,
    maxHorizontal,
    maxVertical,
    mcuColumns: Math.ceil(image.width / (8 * maxHorizontal)),
    mcuRows: Math.ceil(image.height / (8 * maxVertical)),
    unitsPerMcu: factors.reduce((sum, factor) => sum + factor.horizontal * factor.vertical, 0),
  };
};

// A baseline JPEG whose data units hold only a DC coefficient, quantised by 8, so that each data unit is the uniform value 128 plus its predicted DC.
export const dcJpeg = (image: DcImage): Uint8Array => {
  const sampling = image.sampling ?? [0x11];
  const { unitsPerMcu, mcuColumns, mcuRows } = layout(image);
  const mcus = mcuColumns * mcuRows;
  if (image.differences.length !== mcus * unitsPerMcu) {
    throw new Error(`a ${String(image.width)} × ${String(image.height)} image needs ${String(mcus * unitsPerMcu)} DC differences`);
  }
  const interval = image.interval ?? 0;
  const entropy: Array<number> = [];
  let bits = '';
  let restarts = 0;
  for (let mcu = 0; mcu < mcus; mcu++) {
    // ITU-T T.81 (1992), B.2.1 and E.1.4: RSTm follows every interval of MCUs, numbered modulo 8.
    if (interval > 0 && mcu > 0 && mcu % interval === 0) {
      entropy.push(...entropyBytes(bits), 0xff, 0xd0 + (restarts % 8));
      restarts++;
      bits = '';
    }
    for (let unit = 0; unit < unitsPerMcu; unit++) {
      bits += `${dcBits(image.differences[mcu * unitsPerMcu + unit] ?? 0)}0`;
    }
  }
  entropy.push(...entropyBytes(bits));
  if (image.dnl !== undefined) {
    entropy.push(...segment(0xdc, [image.dnl.lines >> 8, image.dnl.lines & 255]));
  }
  const components = sampling.map((factors, index) => [index + 1, factors, 0]);
  return jpeg(
    [
      ...(image.before ?? []),
      Q_EIGHT,
      DC_CATEGORIES,
      AC_EOB,
      ...(interval > 0 ? [dri(interval)] : []),
      sof({ height: image.dnl?.frameHeight ?? image.height, width: image.width, components }),
      sos(components.map(([id = 0]) => [id, 0x00])),
    ],
    entropy,
  );
};

// A progressive grey frame (SOF2) of 16 × 16 samples, four data units, coded in `count` DC scans, from 1 to 14: a first scan at Al = count - 1, then count - 1 refinements, each one bit lower (ITU-T T.81 (1992), G.1.1.1.2); every DC is 0.
export const dcRefinementJpeg = (count: number): Uint8Array => {
  const al = count - 1;
  const parts: Array<Array<number>> = [
    Q_EIGHT,
    DC_CATEGORIES,
    sof({ width: 16, height: 16, components: [[1, 0x11, 0]], marker: 0xc2 }),
    sos([[1, 0x00]], [0, 0, al]),
    entropyBytes(Array.from({ length: 4 }, () => dcBits(0)).join('')),
  ];
  for (let refinement = 1; refinement < count; refinement++) {
    const ah = al - refinement + 1;
    // ITU-T T.81 (1992), G.1.2.1: a DC refinement scan codes one bit per data unit.
    parts.push(sos([[1, 0x00]], [0, 0, ah * 16 + (ah - 1)]), entropyBytes('0000'));
  }
  return Uint8Array.from([0xff, 0xd8, ...parts.flat(), 0xff, 0xd9]);
};

// The same progressive grey frame coded in `count` scans, up to 883: one DC first scan, then for each AC coefficient from 1 to 63 in turn a first scan at Al = 13 and its 13 refinements, each one bit lower, every data unit ending its band at once (ITU-T T.81 (1992), G.1.1.1.2 and G.1.2.2).
export const acBandJpeg = (count: number): Uint8Array => {
  const parts: Array<Array<number>> = [
    Q_EIGHT,
    DC_CATEGORIES,
    AC_EOB,
    sof({ width: 16, height: 16, components: [[1, 0x11, 0]], marker: 0xc2 }),
    sos([[1, 0x00]], [0, 0, 0]),
    entropyBytes(Array.from({ length: 4 }, () => dcBits(0)).join('')),
  ];
  let scans = 1;
  for (let band = 1; band <= 63 && scans < count; band++) {
    parts.push(sos([[1, 0x00]], [band, band, 13]), entropyBytes('0000'));
    scans++;
    for (let bit = 13; bit >= 1 && scans < count; bit--) {
      parts.push(sos([[1, 0x00]], [band, band, bit * 16 + bit - 1]), entropyBytes('0000'));
      scans++;
    }
  }
  return Uint8Array.from([0xff, 0xd8, ...parts.flat(), 0xff, 0xd9]);
};
