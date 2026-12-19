import type { NativeData } from './privateData.ts';

import { ValidationError } from '@pdfwright/core';

const HEX_DIGITS_PER_LINE = 60;
const MAX_SIDE = 128;
// The letters RLE in hexadecimal, which mark run-length coded pixels.
const RUN_LENGTH_MARKER = '524C45';

const hexByte = (value: number): string => value.toString(16).toUpperCase().padStart(2, '0');

// A 256-entry RGB palette of greys from black to white, then white pixels, coded after the marker as runs of FD, a count from 1 to 255 and the palette index.
const blankThumbnail = (pixels: number): string => {
  const palette = Array.from({ length: 256 }, (_, grey) => hexByte(grey).repeat(3)).join('');
  const runs = Array.from({ length: Math.ceil(pixels / 255) }, (_, run) => `FD${hexByte(Math.min(255, pixels - run * 255))}FF`).join('');
  return `${palette}${RUN_LENGTH_MARKER}${runs}`;
};

// The longer side of the box is 128 pixels, and the shorter one is rounded up to a multiple of 4, as in files saved at compatibility 17.
const thumbnailSize = (boundingBox: string): readonly [width: number, height: number] => {
  const [left = 0, bottom = 0, right = 0, top = 0] = boundingBox.split(' ').slice(1).map(Number);
  const longer = Math.max(right - left, top - bottom, 1);
  const side = (length: number): number => Math.max(4, 4 * Math.ceil((MAX_SIDE * length) / longer / 4));
  return [side(right - left), side(top - bottom)];
};

/**
 * Private-data block 1 of a file saved by Illustrator at compatibility 17: the native header's two bounding boxes and an `%AI7_Thumbnail`, as text with CR line ends.
 * The thumbnail is blank, since the native copy holds the artwork; whether Illustrator needs the block to hold one is not known.
 */
export const thumbnailBlock = ({ bytes, metaDataLength }: NativeData): Uint8Array<ArrayBuffer> => {
  const header = new TextDecoder().decode(bytes.subarray(0, metaDataLength)).split('\r');
  const boundingBox = header.find(line => line.startsWith('%%BoundingBox: '));
  const hiRes = header.find(line => line.startsWith('%%HiResBoundingBox: '));
  if (boundingBox === undefined || hiRes === undefined) {
    throw new ValidationError('the native header has no bounding boxes', 'illustrator-model');
  }
  const [width, height] = thumbnailSize(boundingBox);
  const hex = blankThumbnail(width * height);
  const lines = Array.from({ length: Math.ceil(hex.length / HEX_DIGITS_PER_LINE) }, (_, line) => {
    return `%${hex.slice(line * HEX_DIGITS_PER_LINE, (line + 1) * HEX_DIGITS_PER_LINE)}\r`;
  }).join('');
  const size = `%AI7_Thumbnail: ${String(width)} ${String(height)} 8`;
  return new TextEncoder().encode(`${boundingBox}\r${hiRes}\r${size}\r%%BeginData: ${String(lines.length)} Hex Bytes\r${lines}%%EndData\r`);
};
