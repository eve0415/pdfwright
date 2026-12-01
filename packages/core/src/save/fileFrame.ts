import type { ByteWriter } from '../bytes/byteWriter.ts';

/** Writes the header of a file of `version`: ISO 32000-1:2008, 7.5.2, the header line, then a comment of four bytes of 128 or more, since the file holds binary data. */
export const writeHeader = (writer: ByteWriter, version: string): void => {
  writer.writeAscii(`%PDF-${version}\n%`);
  writer.writeBytes(Uint8Array.of(0xe2, 0xe3, 0xcf, 0xd3));
  writer.writeByte(0x0a);
};

/** Writes the end of a file whose last cross-reference section starts at `xrefOffset`: ISO 32000-1:2008, 7.5.5, startxref, the offset and %%EOF. */
export const writeFooter = (writer: ByteWriter, xrefOffset: number): void => {
  writer.writeAscii(`\nstartxref\n${String(xrefOffset)}\n%%EOF\n`);
};
