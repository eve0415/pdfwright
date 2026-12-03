// Generated JPEG fixtures: constant, unequal component samples encoded with DC coefficients only.
// ITU-T T.81 (1992), B.1.1.4, B.2.2–B.2.4 and Annex G define the segments and progressive DC scan.
const segment = (marker: number, payload: ReadonlyArray<number>): Array<number> => [0xff, marker, 0, payload.length + 2, ...payload];

/** An 8 by 8 baseline or progressive JPEG, with optional Adobe APP14 and no colour transform. */
export const imageJpeg = (components: 1 | 3 | 4, progressive = false, adobe = true): Uint8Array => {
  const samples = [32, 97, 205, 55].slice(0, components);
  const entries = samples.map((_, index) => [index + 1, 0x11, 0]);
  const scans = samples.map((_, index) => [index + 1, 0]);
  const bits = samples
    .map(sample => {
      const difference = sample - 128;
      const category = Math.abs(difference).toString(2).length;
      const magnitude = difference < 0 ? difference + 2 ** category - 1 : difference;
      return category.toString(2).padStart(4, '0') + magnitude.toString(2).padStart(category, '0') + (progressive ? '' : '0');
    })
    .join('');
  const padded = bits.padEnd(Math.ceil(bits.length / 8) * 8, '1');
  const entropy = Array.from({ length: padded.length / 8 }, (_, index) => Number.parseInt(padded.slice(index * 8, index * 8 + 8), 2)).flatMap(value =>
    value === 255 ? [255, 0] : [value],
  );
  return Uint8Array.from([
    0xff,
    0xd8,
    ...(adobe ? segment(0xee, [65, 100, 111, 98, 101, 0, 100, 0, 0, 0, 0, 0]) : []),
    ...segment(0xdb, [0, 8, ...Array.from({ length: 63 }, () => 1)]),
    ...segment(0xc4, [0, 0, 0, 0, 12, ...Array.from({ length: 12 }, () => 0), ...Array.from({ length: 12 }, (_, index) => index)]),
    ...segment(0xc4, [0x10, 1, ...Array.from({ length: 15 }, () => 0), 0]),
    ...segment(progressive ? 0xc2 : 0xc0, [8, 0, 8, 0, 8, components, ...entries.flat()]),
    ...segment(0xda, [components, ...scans.flat(), 0, progressive ? 0 : 63, 0]),
    ...entropy,
    0xff,
    0xd9,
  ]);
};

// Entropy-coded data for blankImageJpeg: two zero bits per data unit, padded with ones (B.1.1.5); a padded byte is never 0xFF.
const blankEntropy = (units: number): Array<number> => [
  ...Array.from({ length: Math.floor(units / 4) }, () => 0),
  ...(units % 4 === 0 ? [] : [0xff >> ((units % 4) * 2)]),
];

/** A baseline JPEG of uniform mid-grey data units, each coded as DC category 0 and an end of block under one-code tables, so that any size and sampling costs two bits per data unit. */
export const blankImageJpeg = (input: {
  readonly width: number;
  readonly height: number;
  /** The sampling byte, Hi × 16 + Vi, of each component. */
  readonly sampling: ReadonlyArray<number>;
  /** Segments after SOI. */
  readonly before?: ReadonlyArray<ReadonlyArray<number>>;
  /** Segments before the second scan; when given, each component is coded in a scan of its own. */
  readonly between?: ReadonlyArray<ReadonlyArray<number>>;
  /** Write height 0 in SOF and the height in a DNL segment after the first scan. */
  readonly dnl?: boolean;
}): Uint8Array => {
  const { width, height, sampling } = input;
  const factors = sampling.map(value => ({ horizontal: Math.floor(value / 16), vertical: value % 16 }));
  const maxHorizontal = Math.max(...factors.map(factor => factor.horizontal));
  const maxVertical = Math.max(...factors.map(factor => factor.vertical));
  // ITU-T T.81 (1992), A.1.1, A.2.2 and A.2.3: a scan of one component codes each data unit of that component's grid, and an interleaved MCU holds Hi × Vi data units of each component.
  const ownUnits = factors.map(
    factor => Math.ceil(Math.ceil((width * factor.horizontal) / maxHorizontal) / 8) * Math.ceil(Math.ceil((height * factor.vertical) / maxVertical) / 8),
  );
  const interleavedUnits =
    Math.ceil(width / (8 * maxHorizontal)) *
    Math.ceil(height / (8 * maxVertical)) *
    factors.reduce((sum, factor) => sum + factor.horizontal * factor.vertical, 0);
  const ids = sampling.map((_, index) => index + 1);
  const scans =
    input.between === undefined || sampling.length === 1
      ? [
          [
            ...segment(0xda, [ids.length, ...ids.flatMap(id => [id, 0]), 0, 63, 0]),
            ...blankEntropy(sampling.length === 1 ? (ownUnits[0] ?? 0) : interleavedUnits),
          ],
        ]
      : ids.map((id, index) => [...segment(0xda, [1, id, 0, 0, 63, 0]), ...blankEntropy(ownUnits[index] ?? 0)]);
  const sofHeight = input.dnl === true ? 0 : height;
  return Uint8Array.from([
    0xff,
    0xd8,
    ...(input.before ?? []).flat(),
    ...segment(0xdb, [0, ...Array.from({ length: 64 }, () => 1)]),
    ...segment(0xc4, [0x00, 1, ...Array.from({ length: 15 }, () => 0), 0]),
    ...segment(0xc4, [0x10, 1, ...Array.from({ length: 15 }, () => 0), 0]),
    ...segment(0xc0, [8, sofHeight >> 8, sofHeight & 255, width >> 8, width & 255, ids.length, ...ids.flatMap((id, index) => [id, sampling[index] ?? 0, 0])]),
    ...(scans[0] ?? []),
    ...(input.dnl === true ? segment(0xdc, [height >> 8, height & 255]) : []),
    ...(input.between ?? []).flat(),
    ...scans.slice(1).flat(),
    0xff,
    0xd9,
  ]);
};

/** A JFIF APP0 segment (JFIF 1.02) with the given major version and minor version 2, cut to its first `length` bytes after the segment length; 14 holds every fixed field. */
export const jfifSegment = (major: number, length = 14): Array<number> =>
  segment(0xe0, [0x4a, 0x46, 0x49, 0x46, 0, major, 2, 0, 0, 1, 0, 1, 0, 0].slice(0, length));

/** An Adobe APP14 segment (Adobe Technical Note #5116) with the given transform flag. */
export const adobeSegment = (transform: number): Array<number> => segment(0xee, [65, 100, 111, 98, 101, 0, 100, 0, 0, 0, 0, transform]);

/** A JPEG with DNL defining or replacing its SOF height. */
export const dnlImageJpeg = (height: number): Uint8Array => {
  const data = imageJpeg(3);
  const sof = data.findIndex((value, index) => value === 0xc0 && data[index - 1] === 0xff);
  data[sof + 4] = height >> 8;
  data[sof + 5] = height & 255;
  return Uint8Array.from([...data.subarray(0, -2), ...segment(0xdc, [0, 8]), 255, 217]);
};

/** A three-component JPEG labelled R, G, B in both SOF and SOS. */
export const rgbImageJpeg = (adobe: boolean): Uint8Array => {
  const data = imageJpeg(3, false, adobe);
  const sof = data.findIndex((value, index) => value === 0xc0 && data[index - 1] === 0xff);
  const sos = data.findIndex((value, index) => value === 0xda && data[index - 1] === 0xff);
  for (const [index, id] of [82, 71, 66].entries()) {
    data[sof + 9 + index * 3] = id;
    data[sos + 4 + index * 2] = id;
  }
  return data;
};

/** A JPEG with a damaged sequential, progressive DC or progressive AC scan and an intact EOI. */
export const damagedImageJpeg = (kind: 'cut' | 'codes' | 'dc' | 'ac'): Uint8Array => {
  const data = imageJpeg(3, kind === 'dc' || kind === 'ac');
  if (kind === 'ac') {
    return Uint8Array.from([...data.subarray(0, -2), ...segment(0xda, [1, 1, 0, 1, 63, 0]), 0xbf, 255, 217]);
  }
  if (kind === 'codes') {
    data[data.length - 3] = 0;
    return data;
  }
  return Uint8Array.from([...data.subarray(0, -4), 255, 217]);
};
