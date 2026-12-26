import { expect, it } from 'vitest';

import { runChecked } from '../../../../scripts/readerOracle.ts';

import { encodeRgba } from './encodePng.ts';
import { RenderMemory } from './renderMemory.ts';

const decodeRgba = `
import struct
import sys
import zlib

png = sys.stdin.buffer.read()
width, height, depth, color, compression, method, interlace = struct.unpack_from(">IIBBBBB", png, 16)
assert depth == 8 and color in (2, 6) and compression == method == interlace == 0
channels = 4 if color == 6 else 3
packed = bytearray()
offset = 8
while offset < len(png):
    length, kind = struct.unpack_from(">I4s", png, offset)
    if kind == b"IDAT":
        packed.extend(png[offset + 8:offset + 8 + length])
    offset += length + 12
data = zlib.decompress(packed)
stride = width * channels
assert len(data) == height * (stride + 1)
previous = bytearray(stride)
out = bytearray()
for y in range(height):
    start = y * (stride + 1)
    tag = data[start]
    row = bytearray(data[start + 1:start + 1 + stride])
    for i in range(stride):
        left = row[i - channels] if i >= channels else 0
        above = previous[i]
        corner = previous[i - channels] if i >= channels else 0
        estimate = left + above - corner
        predictions = (0, left, above, (left + above) // 2, min((left, above, corner), key=lambda v: abs(estimate - v)))
        row[i] = (row[i] + predictions[tag]) % 256
    previous = row
    if channels == 4:
        out.extend(row)
    else:
        for i in range(0, stride, 3):
            out.extend(row[i:i + 3])
            out.append(255)
sys.stdout.buffer.write(out)
`;

it.each([false, true])('reconstructs every sample when opaque output is %s', async opaque => {
  const width = 67;
  const height = 45;
  const rgba = Uint8Array.from({ length: width * height * 4 }, (_, index) => {
    const channel = index % 4;
    const x = Math.floor(index / 4) % width;
    const y = Math.floor(index / (4 * width));
    return opaque && channel === 3 ? 255 : x * (channel + 1) + y * (7 - channel) + channel * 19;
  });
  const png = encodeRgba(width, height, rgba, 1, new RenderMemory());
  const { stdout } = await runChecked('python3', ['-c', decodeRgba], png);
  expect(stdout).toEqual(rgba);
});
