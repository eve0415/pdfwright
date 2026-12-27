import type { Clut } from '../icc/iccLut.ts';

import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { compileClut } from './clut.ts';

const modes = ['trilinear', 'tetrahedral'] as const;

const evaluateClut = (clut: Clut, input: ReadonlyArray<number>, mode: (typeof modes)[number]): Array<number> => {
  const output = new Float64Array(clut.outputChannels);
  compileClut(clut, mode)(input, output);
  return [...output];
};

const oneChannel = (gridPoints: ReadonlyArray<number>, values: Uint8Array | Uint16Array): Clut => ({
  gridPoints,
  inputChannels: gridPoints.length,
  outputChannels: 1,
  values,
});

// Every node of a 2-point grid is zero except the one at flat index `index`, which is full scale for lut8 or lut16 samples.
const singleNode = (inputs: number, index: number, samples: 'lut8' | 'lut16'): Clut => {
  const count = 2 ** inputs;
  const values = samples === 'lut8' ? new Uint8Array(count) : new Uint16Array(count);
  values[index] = samples === 'lut8' ? 255 : 65_535;
  return oneChannel(
    Array.from({ length: inputs }, () => 2),
    values,
  );
};

// Node (x, y, z) of a 3 by 3 by 3 grid sits at flat index 9x + 3y + z and holds (37 · index) mod 251, which is not affine in the node coordinates.
const nodeValue = (index: number): number => (index * 37) % 251;

describe('icc CLUT interpolation', () => {
  it('interpolates trilinearly or tetrahedrally as requested', () => {
    const clut = singleNode(3, 7, 'lut8');
    expect(evaluateClut(clut, [0.7, 0.5, 0.3], 'trilinear')[0]).toBeCloseTo(0.105, 12);
    expect(evaluateClut(clut, [0.7, 0.5, 0.3], 'tetrahedral')[0]).toBeCloseTo(0.3, 12);
  });

  it('scales lut16 samples by 65,535 as lut8 samples are scaled by 255', () => {
    const clut = singleNode(3, 7, 'lut16');
    expect(evaluateClut(clut, [0.7, 0.5, 0.3], 'trilinear')[0]).toBeCloseTo(0.105, 12);
    expect(evaluateClut(clut, [0.7, 0.5, 0.3], 'tetrahedral')[0]).toBeCloseTo(0.3, 12);
  });

  it('interpolates the first dimension of a four-input CLUT between tetrahedral planes', () => {
    const values = new Uint8Array(16);
    values.fill(255, 8);
    const clut = { gridPoints: [2, 2, 2, 2], inputChannels: 4, outputChannels: 1, values };
    expect(evaluateClut(clut, [0.4, 0.7, 0.5, 0.3], 'tetrahedral')[0]).toBeCloseTo(0.4, 12);
  });

  // ICC.1:2022, 10.10 and 10.12: the last input varies fastest, so flat index 1 is the corner where only the third input is high.
  it.each([
    { mode: 'trilinear' as const, expected: 0.8 * 0.7 * 0.6 },
    { mode: 'tetrahedral' as const, expected: 0.6 - 0.3 },
  ])('stores the last input fastest under $mode interpolation', ({ mode, expected }) => {
    const clut = singleNode(3, 1, 'lut8');
    expect(evaluateClut(clut, [0.2, 0.3, 0.6], mode)[0]).toBeCloseTo(expected, 12);
  });

  it.each(modes)('clips inputs outside [0, 1] to the grid under %s interpolation', mode => {
    const clut = oneChannel([2, 2, 2], Uint8Array.of(0, 10, 20, 30, 40, 50, 60, 255));
    // Inputs (0, 1, 0.3) run from node (0, 1, 0) = 20 to node (0, 1, 1) = 30.
    expect(evaluateClut(clut, [-0.5, 1.5, 0.3], mode)[0]).toBeCloseTo(23 / 255, 12);
    expect(evaluateClut(clut, [0, 1, 0.3], mode)[0]).toBeCloseTo(23 / 255, 12);
  });

  describe('a 3 by 3 by 3 grid with distinct node values', () => {
    const clut = oneChannel(
      [3, 3, 3],
      Uint8Array.from({ length: 27 }, (_, index) => nodeValue(index)),
    );

    it.each(modes)('returns the node value at a node and the last node at 1 under %s interpolation', mode => {
      expect(evaluateClut(clut, [0.5, 0, 1], mode)[0]).toBeCloseTo(nodeValue(11) / 255, 12);
      expect(evaluateClut(clut, [1, 1, 1], mode)[0]).toBeCloseTo(nodeValue(26) / 255, 12);
      expect(evaluateClut(clut, [1, 0.5, 0], mode)[0]).toBeCloseTo(nodeValue(21) / 255, 12);
    });

    it.each(modes)('interpolates between the second and third nodes of an axis under %s interpolation', mode => {
      expect(evaluateClut(clut, [0, 0, 0.75], mode)[0]).toBeCloseTo((nodeValue(1) + nodeValue(2)) / 2 / 255, 12);
      expect(evaluateClut(clut, [0.75, 0, 0], mode)[0]).toBeCloseTo((nodeValue(9) + nodeValue(18)) / 2 / 255, 12);
    });
  });

  it.each(modes)('interpolates a one-input CLUT linearly between its grid points under %s interpolation', mode => {
    const clut = oneChannel([3], Uint8Array.of(0, 100, 250));
    expect(evaluateClut(clut, [0.25], mode)[0]).toBeCloseTo(50 / 255, 12);
    expect(evaluateClut(clut, [0.75], mode)[0]).toBeCloseTo(175 / 255, 12);
    expect(evaluateClut(clut, [1], mode)[0]).toBeCloseTo(250 / 255, 12);
  });

  it.each(modes)('interpolates a two-input CLUT bilinearly, with the second input fastest, under %s interpolation', mode => {
    // Flat index 1 is the corner where only the second input is high.
    const clut = singleNode(2, 1, 'lut8');
    expect(evaluateClut(clut, [0.2, 0.7], mode)[0]).toBeCloseTo(0.8 * 0.7, 12);
  });

  it.each([
    { high: 'first', start: 16, expected: 0.3 },
    { high: 'second', start: 8, expected: 0.6 },
  ])('interpolates a five-input CLUT along its $high input through two levels of recursion', ({ start, expected }) => {
    const values = new Uint8Array(32);
    for (let index = 0; index < 32; index++) {
      values[index] = Math.floor(index / start) % 2 === 1 ? 255 : 0;
    }
    const clut = oneChannel([2, 2, 2, 2, 2], values);
    expect(evaluateClut(clut, [0.3, 0.6, 0.5, 0.2, 0.9], 'tetrahedral')[0]).toBeCloseTo(expected, 12);
  });

  it.each(modes)('interpolates each output channel independently under %s interpolation', mode => {
    const channels = [
      [0, 200, 30, 90, 255, 10, 70, 140],
      [255, 0, 0, 0, 0, 0, 0, 0],
      [5, 60, 120, 180, 240, 30, 15, 100],
    ];
    const interleaved = Uint8Array.from({ length: 24 }, (_, index) => channels[index % 3]?.[Math.floor(index / 3)] ?? 0);
    const input = [0.6, 0.25, 0.8];
    const combined = evaluateClut({ gridPoints: [2, 2, 2], inputChannels: 3, outputChannels: 3, values: interleaved }, input, mode);
    const separate = channels.map(values => evaluateClut(oneChannel([2, 2, 2], Uint8Array.from(values)), input, mode)[0]);
    expect(combined).toStrictEqual(separate);
    expect(new Set(combined).size).toBe(3);
  });
});

// Sample k of each table below is (k · 40,503 + 12,345) mod 256 for lut8 or mod 65,536 for lut16, a sequence with no affine structure, so that every interpolation step moves the result.
const sequenceClut = (gridPoints: ReadonlyArray<number>, outputChannels: number, samples: 'lut8' | 'lut16'): Clut => {
  const count = gridPoints.reduce((product, points) => product * points, outputChannels);
  const modulus = samples === 'lut8' ? 256 : 65_536;
  const sequence = Array.from({ length: count }, (_, index) => (index * 40_503 + 12_345) % modulus);
  return { gridPoints, inputChannels: gridPoints.length, outputChannels, values: samples === 'lut8' ? Uint8Array.from(sequence) : Uint16Array.from(sequence) };
};

// The doubles the evaluator returned, recorded when it allocated an array for each corner, at grid nodes, both ends, inputs outside [0, 1], equal fractions on two or three axes and several orders of distinct fractions; a change to the order of its additions and products moves some of them by an ulp or more.
const RECORDED = [
  {
    name: 'one-input',
    clut: sequenceClut([5], 2, 'lut16'),
    inputs: [[0], [0.37], [0.5], [1], [-0.4], [1.2]],
    trilinear: [
      [0.18837262531471732, 0.8064087891966125],
      [0.5377370870527199, 0.15575799191271839],
      [0.6604867627985046, 0.2785076676585031],
      [0.1325856412603952, 0.7506218051422904],
      [0.18837262531471732, 0.8064087891966125],
      [0.1325856412603952, 0.7506218051422904],
    ],
    tetrahedral: [
      [0.18837262531471732, 0.8064087891966125],
      [0.5377370870527199, 0.15575799191271839],
      [0.6604867627985046, 0.2785076676585031],
      [0.1325856412603952, 0.7506218051422904],
      [0.18837262531471732, 0.8064087891966125],
      [0.1325856412603952, 0.7506218051422904],
    ],
  },
  {
    name: 'two-input',
    clut: sequenceClut([3, 4], 3, 'lut8'),
    inputs: [
      [0, 0],
      [0.31, 0.77],
      [0.5, 1 / 3],
      [1, 1],
      [-1, 2],
    ],
    trilinear: [
      [0.2235294117647059, 0.4392156862745098, 0.6549019607843137],
      [0.3334635294117647, 0.5491498039215686, 0.5718823529411764],
      [0.4470588235294118, 0.6627450980392157, 0.8784313725490196],
      [0.3137254901960784, 0.5294117647058824, 0.7450980392156863],
      [0.1568627450980392, 0.37254901960784315, 0.5882352941176471],
    ],
    tetrahedral: [
      [0.2235294117647059, 0.4392156862745098, 0.6549019607843137],
      [0.3334635294117647, 0.5491498039215686, 0.5718823529411764],
      [0.4470588235294118, 0.6627450980392157, 0.8784313725490196],
      [0.3137254901960784, 0.5294117647058824, 0.7450980392156863],
      [0.1568627450980392, 0.37254901960784315, 0.5882352941176471],
    ],
  },
  {
    name: 'three-input',
    clut: sequenceClut([3, 3, 3], 3, 'lut16'),
    inputs: [
      [0, 0, 0],
      [1, 1, 1],
      [0.5, 0.5, 0.5],
      [0.13, 0.71, 0.42],
      [0.42, 0.13, 0.71],
      [0.3, 0.3, 0.3],
      [0.2, 0.7, 0.2],
      [0.7, 0.2, 0.7],
      [0.65, 0.65, 0.15],
      [-0.2, 1.3, 0.55],
    ],
    trilinear: [
      [0.18837262531471732, 0.8064087891966125, 0.42442969405661096],
      [0.3944609750514992, 0.012481879911497674, 0.6305180437933928],
      [0.2914168001831083, 0.9094529640650034, 0.5274738689250019],
      [0.47193364156557566, 0.5274332218204013, 0.5987890440222782],
      [0.5355286764019225, 0.440625961699855, 0.7218569863431754],
      [0.49020279240100706, 0.48422943465323876, 0.6302583962767987],
      [0.5518358129243914, 0.5058618448157473, 0.6278904402227817],
      [0.530396887159533, 0.4844229190508888, 0.6064515144579233],
      [0.5312530403601129, 0.4432784313725489, 0.49430594338902867],
      [0.15234149691004803, 0.7703776607919433, 0.3883985656519417],
    ],
    tetrahedral: [
      [0.18837262531471732, 0.8064087891966125, 0.42442969405661096],
      [0.3944609750514993, 0.012481879911497684, 0.6305180437933928],
      [0.2914168001831083, 0.9094529640650034, 0.5274738689250019],
      [0.6227359426260777, 0.40075928892957957, 0.5987890440222782],
      [0.4441992828259708, 0.48222659647516597, 0.6802563515678643],
      [0.2501991302357519, 0.868235294117647, 0.4862561989776455],
      [0.7918394750896467, 0.4098603799496453, 0.6278904402227818],
      [0.7704005493247882, 0.3884214541847868, 0.6064515144579233],
      [0.4682520790417334, 0.08627298390173188, 0.7043091477836271],
      [0.15234149691004803, 0.7703776607919433, 0.3883985656519417],
    ],
  },
  {
    name: 'four-input',
    clut: sequenceClut([3, 3, 3, 3], 3, 'lut16'),
    inputs: [
      [0, 0, 0, 0],
      [1, 1, 1, 1],
      [0.5, 0, 1, 0.5],
      [0.13, 0.71, 0.42, 0.88],
      [0.88, 0.42, 0.42, 0.06],
      [0.37, 0.37, 0.37, 0.37],
      [0.61, 0.29, 0.83, 0.29],
    ],
    trilinear: [
      [0.18837262531471732, 0.8064087891966125, 0.42442969405661096],
      [0.5147936217288471, 0.13281452658884565, 0.7508506904707408],
      [0.22710002288853284, 0.845136186770428, 0.4631570916304265],
      [0.4654133533238728, 0.6437295276112002, 0.36488928624521255],
      [0.6202883710994125, 0.28423125667322807, 0.6036695843137254],
      [0.5015513298237583, 0.592403449515526, 0.545205462729839],
      [0.49078759233997105, 0.6103921507591363, 0.4448403580376898],
    ],
    tetrahedral: [
      [0.18837262531471732, 0.8064087891966125, 0.42442969405661096],
      [0.5147936217288471, 0.13281452658884565, 0.7508506904707407],
      [0.22710002288853282, 0.845136186770428, 0.4631570916304265],
      [0.5546294346532387, 0.5926567483024339, 0.3290794598306249],
      [0.48588632028686957, 0.2927101060502023, 0.7219433890287633],
      [0.30914839398794536, 0.9271845578698404, 0.5452054627298389],
      [0.8487690547035935, 0.5291909117265583, 0.16481208514534218],
    ],
  },
  {
    name: 'five-input',
    clut: sequenceClut([2, 2, 2, 2, 2], 2, 'lut8'),
    inputs: [
      [0.1, 0.9, 0.3, 0.6, 0.45],
      [0.5, 0.5, 0.25, 0.25, 0.75],
      [1, 0, 1, 0, 1],
    ],
    trilinear: [
      [0.5474039215686275, 0.5191372549019608],
      [0.5352941176470588, 0.5],
      [0.24705882352941178, 0.4627450980392157],
    ],
    tetrahedral: [
      [0.6324862745098039, 0.7111372549019607],
      [0.47254901960784323, 0.5627450980392157],
      [0.24705882352941178, 0.4627450980392157],
    ],
  },
];

describe('recorded outputs', () => {
  it.each(
    RECORDED.flatMap(({ name, clut, inputs, trilinear, tetrahedral }) => [
      { name, clut, inputs, mode: 'trilinear' as const, expected: trilinear },
      { name, clut, inputs, mode: 'tetrahedral' as const, expected: tetrahedral },
    ]),
  )('returns the recorded doubles for the $name CLUT under $mode interpolation', ({ clut, inputs, mode, expected }) => {
    expect(inputs.map(input => evaluateClut(clut, input, mode))).toStrictEqual(expected);
  });
});

// Multilinear interpolation written from the order the evaluator documents: each input before the last three interpolates linearly between its two nodes, and the last three, or all inputs when there are fewer, sum their cell's corners in order, corner k taking the high node on axis a where bit a of k is set and weighing 1 times each axis's fraction or its complement, axis by axis.
const multilinear = (clut: Clut, input: ReadonlyArray<number>): Array<number> => {
  const { values, inputChannels: inputs, outputChannels: outputs, gridPoints } = clut;
  const scale = values.BYTES_PER_ELEMENT === 1 ? 255 : 65_535;
  const lower: Array<number> = [];
  const fractions: Array<number> = [];
  for (let axis = 0; axis < inputs; axis++) {
    const max = (gridPoints[axis] ?? 2) - 1;
    const position = Math.min(1, Math.max(0, input[axis] ?? 0)) * max;
    const low = Math.min(Math.floor(position), max - 1);
    lower.push(low);
    fractions.push(position - low);
  }
  const sample = (node: ReadonlyArray<number>, channel: number): number => {
    const index = node.reduce((flat, coordinate, axis) => flat * (gridPoints[axis] ?? 2) + coordinate, 0);
    return (values[index * outputs + channel] ?? 0) / scale;
  };
  const first = Math.max(0, inputs - 3);
  const cell = (prefix: ReadonlyArray<number>): Array<number> => {
    const sums = Array.from({ length: outputs }, () => 0);
    for (let corner = 0; corner < 2 ** (inputs - first); corner++) {
      let weight = 1;
      const node = [...prefix];
      for (let axis = first; axis < inputs; axis++) {
        const high = (corner >> (axis - first)) & 1;
        const fraction = fractions[axis] ?? 0;
        weight *= high === 1 ? fraction : 1 - fraction;
        node.push((lower[axis] ?? 0) + high);
      }
      for (let channel = 0; channel < outputs; channel++) {
        sums[channel] = (sums[channel] ?? 0) + weight * sample(node, channel);
      }
    }
    return sums;
  };
  const level = (axis: number, prefix: ReadonlyArray<number>): Array<number> => {
    if (axis === first) {
      return cell(prefix);
    }
    const low = level(axis + 1, [...prefix, lower[axis] ?? 0]);
    const high = level(axis + 1, [...prefix, (lower[axis] ?? 0) + 1]);
    const fraction = fractions[axis] ?? 0;
    return low.map((value, channel) => value + fraction * ((high[channel] ?? 0) - value));
  };
  return level(0, []);
};

describe('properties', () => {
  const grid = fc.tuple(fc.integer({ min: 2, max: 5 }), fc.integer({ min: 2, max: 5 }), fc.integer({ min: 2, max: 5 }));
  const coefficient = fc.integer({ min: 0, max: 4000 });
  const unit = fc.double({ min: 0, max: 1, noNaN: true });

  it('reproduces an affine CLUT exactly at any input in both modes', async () => {
    await fc.assert(
      fc.property(
        grid,
        fc.tuple(coefficient, coefficient, coefficient, coefficient),
        fc.tuple(unit, unit, unit),
        fc.constantFrom(...modes),
        (points, [a, b, c, d], input, mode) => {
          const [nx, ny, nz] = points;
          const values = new Uint16Array(nx * ny * nz);
          for (let x = 0; x < nx; x++) {
            for (let y = 0; y < ny; y++) {
              for (let z = 0; z < nz; z++) {
                values[(x * ny + y) * nz + z] = d + a * x + b * y + c * z;
              }
            }
          }
          const [u, v, w] = input;
          const expected = (d + a * u * (nx - 1) + b * v * (ny - 1) + c * w * (nz - 1)) / 65_535;
          expect(evaluateClut(oneChannel(points, values), input, mode)[0]).toBeCloseTo(expected, 12);
        },
      ),
    );
  });

  it('returns the node value at every grid node in both modes', async () => {
    await fc.assert(
      fc.property(
        grid,
        fc.uint16Array({ minLength: 125, maxLength: 125 }),
        fc.tuple(fc.nat(), fc.nat(), fc.nat()),
        fc.constantFrom(...modes),
        (points, pool, coordinates, mode) => {
          const [nx, ny, nz] = points;
          const values = pool.slice(0, nx * ny * nz);
          const x = coordinates[0] % nx;
          const y = coordinates[1] % ny;
          const z = coordinates[2] % nz;
          const expected = (values[(x * ny + y) * nz + z] ?? 0) / 65_535;
          expect(evaluateClut(oneChannel(points, values), [x / (nx - 1), y / (ny - 1), z / (nz - 1)], mode)[0]).toBeCloseTo(expected, 12);
        },
      ),
    );
  });

  // CLUTs of two to four inputs on grids of 2 to 4 nodes an axis, with 1 to 4 outputs of 8-bit or 16-bit samples.
  const anyClut = fc
    .tuple(
      fc.array(fc.integer({ min: 2, max: 4 }), { minLength: 2, maxLength: 4 }),
      fc.integer({ min: 1, max: 4 }),
      fc.boolean(),
      fc.uint16Array({ minLength: 1024, maxLength: 1024 }),
    )
    .map(([gridPoints, outputChannels, lut8, pool]): Clut => {
      const count = gridPoints.reduce((product, points) => product * points, outputChannels);
      const samples = pool.slice(0, count);
      return { gridPoints, inputChannels: gridPoints.length, outputChannels, values: lut8 ? Uint8Array.from(samples, value => value & 255) : samples };
    });
  // Inputs mostly spread evenly between 0 and 1, where the weights round, which fc.double, spread evenly over the doubles and so mostly near 0, gives few of, and also at the ends, at nodes of any grid up to 4 nodes an axis, and outside [0, 1].
  const clutInput = fc.oneof(
    { arbitrary: fc.integer({ min: 0, max: 999_983 }).map(step => step / 999_983), weight: 6 },
    { arbitrary: fc.constantFrom(0, 1, 1 / 3, 0.5, 2 / 3), weight: 1 },
    { arbitrary: fc.oneof(fc.double({ min: -0.25, max: 0, noNaN: true }), fc.double({ min: 1, max: 1.25, noNaN: true })), weight: 1 },
  );

  it('interpolates trilinearly to the doubles of multilinear interpolation in the documented order', async () => {
    await fc.assert(
      fc.property(anyClut, fc.array(fc.array(clutInput, { minLength: 4, maxLength: 4 }), { minLength: 1, maxLength: 30 }), (clut, inputs) => {
        const used = inputs.map(input => input.slice(0, clut.inputChannels));
        expect(used.map(input => evaluateClut(clut, input, 'trilinear'))).toStrictEqual(used.map(input => multilinear(clut, input)));
      }),
    );
  });
});
