import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

import { parseAst } from 'rolldown/parseAst';
import { describe, expect, it } from 'vitest';

const SOURCE = path.join(path.dirname(import.meta.dirname), 'packages', 'core', 'src');
const ILLUSTRATOR_SOURCE = path.join(path.dirname(import.meta.dirname), 'packages', 'illustrator', 'src');

// Every module under packages/core/src routes each typed array or ArrayBuffer whose length the input, a limit the caller can raise or a render reservation sets through `allocate`, `allocateBytes` or `copiedBytes` (packages/core/src/error/allocation.ts), as #409, #410, #411, #412, #414 and #449 converted them, so that the engine's refusal is a ResourceLimitError with reason `allocation-failed` (CWE-755) rather than a bare RangeError.
// The scan reads every non-test `.ts` file Git lists there, tracked or untracked and not ignored, so a new module is scanned before it is added, except the paths below, each with its reason and each required to name a file Git lists.
// It flags a `new` of a computed length and a copy made with a typed array's static `from` or `of` (ECMA-262 16th edition (ES2025), 23.2.2.1 and 23.2.2.2), which allocates as a `new` does.
// Two kinds of allocation stay outside the scan on purpose (ECMA-262 16th edition (ES2025), 6.2.9.1 and 25.1.3.1; CWE-770).
// `new TextEncoder().encode(...)` is tier D: its input is a JS string the engine already holds and its output is at most three times that string's length, while `encodeInto` into an `allocateBytes` buffer would hold three times the string up front.
// Copies made with prototype methods such as `.slice()` cannot be told from string and array methods by syntax, so the name copies in parse/parseObject.ts, content/interpreter.ts, document/place/placePage.ts and inspect/colorants/listColorants.ts go through `copiedBytes` with nothing here to keep them there.
const EXCLUDED = {
  'error/allocation.ts': 'the helper that makes the allocation and reports its refusal',
  'testing/': 'the fixture builder @pdfwright/core/testing publishes, which generates its own input and reads no untrusted input',
  'document/productionPageFixture.ts': 'a test fixture no shipped module imports',
  'flate/testData.ts': 'a test fixture no shipped module imports',
  'png/pngTestEncoder.ts': 'a test fixture no shipped module imports',
  'color/testing/iccProfiles.ts': 'a test fixture no shipped module imports',
  'document/encodedImageFixture.ts': 'a test fixture no shipped module imports',
  'font/testing/largeCidPage.ts': 'a test fixture no shipped module imports',
  'font/testing/nonFiniteOutlinePage.ts': 'a test fixture no shipped module imports',
} as const satisfies Record<string, string>;

const CONSTRUCTORS: ReadonlySet<string> = new Set([
  'ArrayBuffer',
  'BigInt64Array',
  'BigUint64Array',
  'Float16Array',
  'Float32Array',
  'Float64Array',
  'Int16Array',
  'Int32Array',
  'Int8Array',
  'Uint16Array',
  'Uint32Array',
  'Uint8Array',
  'Uint8ClampedArray',
]);

// Each raw allocation of a computed length or static copy the scanned modules keep, by the module and the expression's text, with the number of times it occurs. Each is of a size no input or raisable limit takes past a small fixed bound (tier A a size the code fixes, tier D a count bounded by the format or by what was already parsed and charged), or else is not an allocation the scan should flag, which its reason states.
const ALLOWED = {
  'color/clut.ts: new Float64Array(2 * outputs * first)': {
    sites: 1,
    why: 'D: two interpolations of at most 15 outputs for each of at most 12 inputs before the last three (ICC.1:2022, 10.10 and 10.11)',
  },
  'color/clut.ts: new Float64Array(clut.outputChannels)': { sites: 1, why: 'D: one value for each CLUT output, at most 15 (ICC.1:2022, 10.10 and 10.11)' },
  'color/clut.ts: new Float64Array(corners)': { sites: 2, why: 'D: the at most eight corners of a cell of the last three inputs' },
  'color/clut.ts: new Float64Array(inputs)': { sites: 2, why: 'D: one value for each CLUT input, at most 15 (ICC.1:2022, 10.10 and 10.11)' },
  'color/createColorTransform.ts: new Float64Array(outputChannels)': {
    sites: 1,
    why: 'D: one value for each channel of an ICC colour space, at most 15 (ICC.1:2022, 7.2.6)',
  },
  'color/lutPipeline.ts: new Float64Array(clut.outputChannels)': {
    sites: 1,
    why: 'D: one value for each CLUT output, at most 15 (ICC.1:2022, 10.10 and 10.11)',
  },
  'color/lutPipeline.ts: new Float64Array(stages.length)': {
    sites: 1,
    why: 'D: one value for each curve of a LUT stage, one for each of at most 15 channels (ICC.1:2022, 10.10 to 10.13)',
  },
  'color/profilePipeline.ts: new Float64Array(channels)': {
    sites: 1,
    why: 'D: one value for each channel of an ICC colour space, at most 15 (ICC.1:2022, 7.2.6)',
  },
  'color/rowConversion.ts: new Float64Array(inputChannels)': {
    sites: 1,
    why: 'D: one value for each channel of an ICC colour space, at most 15 (ICC.1:2022, 7.2.6)',
  },
  'color/rowConversion.ts: new Float64Array(outputChannels)': {
    sites: 1,
    why: 'D: one value for each channel of an ICC colour space, at most 15 (ICC.1:2022, 7.2.6)',
  },
  'color/srgbSource.ts: new Uint8Array(SRGB2014_HEX.length / 2)': { sites: 1, why: 'A: the bytes of the sRGB profile the module embeds as a hex constant' },
  'colorConvert/convertIndexed.ts: new Uint8Array((indexed.hival + 1) * 4)': {
    sites: 1,
    why: 'D: four bytes for each of at most 256 Indexed entries, hival being at most 255 (ISO 32000-1:2008, 8.6.6.3), checked at colorConvert/sourceSpace.ts:247',
  },
  'colorConvert/convertMeshes.ts: Float64Array.from(fn(input))': {
    sites: 1,
    why: 'D: the outputs of a mesh colour function, a JS array already held, as the components of one Gray or RGB colour',
  },
  'colorConvert/convertMeshes.ts: Float64Array.from(fn(values))': {
    sites: 1,
    why: 'D: the outputs of a mesh colour function, a JS array already held, as the components of one Gray or RGB colour',
  },
  'colorConvert/convertMeshes.ts: Float64Array.from(input)': {
    sites: 1,
    why: 'D: the Background components of a mesh, as many as its Gray or RGB space has, read into a JS array already held',
  },
  'colorConvert/convertOtherCarriers.ts: Float64Array.from(rgb)': { sites: 1, why: 'D: the components of one RGB colour, a JS array already held' },
  'colorConvert/convertShadings.ts: Float64Array.from(fn(input))': {
    sites: 1,
    why: 'D: the outputs of a shading colour function, a JS array already held, as the components of one Gray or RGB colour',
  },
  'colorConvert/convertShadings.ts: Float64Array.from(fn(values))': {
    sites: 1,
    why: 'D: the outputs of a shading colour function, a JS array already held, as the components of one Gray or RGB colour',
  },
  'colorConvert/convertShadings.ts: Float64Array.from(input)': {
    sites: 1,
    why: 'D: the Background components of a shading, as many as its Gray or RGB space has, read into a JS array already held',
  },
  'colorConvert/convertSpots.ts: Float64Array.from(original(tints))': {
    sites: 1,
    why: 'D: the outputs of a tint transform, a JS array already held, as the components of one colour of the alternate space',
  },
  'colorConvert/imageRows.ts: new Float64Array(channels)': { sites: 1, why: 'D: one double for each colour channel of a sample' },
  'colorConvert/meshBitWriter.ts: Uint8Array.from(this.bytes)': {
    sites: 1,
    why: 'D: the bytes of a JS array already held, checked against mesh-working-bytes just before',
  },
  'colorConvert/meshSamples.ts: new Float64Array(options.channels)': {
    sites: 1,
    why: 'A: the one or three channels of a Gray or RGB mesh (colorConvert/convertMeshes.ts:145)',
  },
  'colorConvert/meshSamples.ts: new Float64Array(options.outputChannels)': {
    sites: 1,
    why: 'A: the four channels of a CMYK mesh (colorConvert/convertMeshes.ts:172)',
  },
  'colorConvert/meshSubdivision.ts: Float64Array.from(rgb)': { sites: 1, why: 'D: the components of one RGB colour, a JS array already held' },
  'colorConvert/paintScan.ts: Uint8Array.from(name, character => character.codePointAt(0) ?? 0)': {
    sites: 1,
    why: "D: one byte for each code point of a JS string already held, a glyph name from the font's encoding",
  },
  'colorConvert/rewriteContent.ts: Float64Array.from(values)': { sites: 1, why: 'D: the operands of one colour operator, a JS array already held' },
  'colorConvert/sampleCmykFunction.ts: Float64Array.from({ length: 4 }, (_, channel) => ((values[index * 4 + channel] ?? 0) + (values[(index + 1) * 4 + channel] ?? 0)) / 2)':
    { sites: 1, why: 'A: the four channels of one CMYK sample' },
  'colorConvert/sampleCmykFunction.ts: new Float64Array(count * 4)': {
    sites: 1,
    why: 'A: four values for each of at most 100,000 samples of a colour function table, checked just before',
  },
  'compare/documentFonts.ts: Uint8Array.from(text, character => character.codePointAt(0) ?? 0)': {
    sites: 1,
    why: 'D: one byte for each code point of a JS string already held',
  },
  'compare/resolvedText.ts: Uint8Array.from(text, character => character.codePointAt(0) ?? 0)': {
    sites: 1,
    why: 'D: one byte for each code point of a JS string already held',
  },
  'content/bands.ts: new Int32Array(count + 1)': { sites: 1, why: 'D: one offset for each band, at most as many bands as the intervals already held' },
  'content/bands.ts: new Int32Array(entries)': { sites: 1, why: 'D: at most maxEntries entries, checked just before' },
  'content/clip.ts: Float64Array.from(edges, ([a, b]) => Math.max(a[1], b[1]) + margin)': {
    sites: 1,
    why: 'D: one value for each edge of a clipping path already held and charged',
  },
  'content/clip.ts: Float64Array.from(edges, ([a, b]) => Math.min(a[1], b[1]) - margin)': {
    sites: 1,
    why: 'D: one value for each edge of a clipping path already held and charged',
  },
  'content/clip.ts: new Int32Array(edges.length)': { sites: 1, why: 'D: one entry for each edge of a clipping path already held and charged' },
  'content/inlineImageData.ts: new Int32Array(Math.ceil(bytes.length / BLOCK))': { sites: 1, why: 'D: one entry for each 64 bytes of content already held' },
  'content/inlineImageData.ts: new Uint8Array(Math.ceil(this.bytes.length / 8) + 1)': { sites: 1, why: 'D: one bit for each byte of content already held' },
  'content/interpreter.ts: Uint8Array.from(name, character => character.codePointAt(0) ?? 0)': {
    sites: 1,
    why: "D: one byte for each code point of a JS string already held, a glyph name from the font's encoding",
  },
  'content/rawPath.ts: new Float64Array(Math.max(needed, this.points.length * 2))': {
    sites: 1,
    why: 'A: at most twice the coordinates of MAX_PATH_POINTS (1,048,576) points, since no caller passes maxPathPoints and no public option reaches it (content/interpreter.ts:1464, content/interpreter.ts:758, render/renderPage.ts:356)',
  },
  'content/rawPath.ts: new Uint8Array(this.verbs.length * 2)': {
    sites: 1,
    why: 'A: at most twice the verbs of a path of at most MAX_PATH_POINTS (1,048,576) points, since no caller passes maxPathPoints and no public option reaches it (content/interpreter.ts:1464, content/interpreter.ts:758, render/renderPage.ts:356)',
  },
  'document/editedObjects.ts: Uint8Array.from(key)': {
    sites: 1,
    why: 'A: the trailer key of the one caller, the four-byte name Info (metadata/setMetadata.ts:171)',
  },
  'document/imagePlane.ts: Uint8Array.from({ length: Math.min(count, UNIFORM_BYTES - (UNIFORM_BYTES % components)) }, (_, index) => samples[index % components] ?? 0)':
    {
      sites: 1,
      why: 'A: at most UNIFORM_BYTES (256 KiB)',
    },
  'flate/deflate.ts: new Uint32Array(Math.min(data.length, BLOCK_BYTES))': {
    sites: 1,
    why: 'A: one token for each byte of a block of at most BLOCK_BYTES (1 MiB)',
  },
  'flate/deflate.ts: new Uint32Array(data.length)': {
    sites: 1,
    why: 'A: one token for each byte of a block of at most BLOCK_BYTES (1 MiB), which write passes to encode',
  },
  'flate/deflate.ts: new Uint8Array(Math.min(this.blockBytes, Math.max(this.used + length, this.block.length * 2)))': {
    sites: 1,
    why: 'A: at most blockBytes, one block of at most 1 MiB',
  },
  'flate/huffman.ts: new Uint16Array(1 << HUFFMAN_SYMBOL_BITS)': { sites: 1, why: 'A: a table of 2^HUFFMAN_SYMBOL_BITS entries' },
  'flate/huffman.ts: new Uint32Array(1 << HUFFMAN_ROOT_BITS)': { sites: 1, why: 'A: a root table of 2^HUFFMAN_ROOT_BITS entries' },
  'flate/huffman.ts: new Uint32Array(size)': {
    sites: 1,
    why: 'A: the root and second-level tables of codes of at most 15 bits, at most 2^15 entries (RFC 1951, 3.2.2)',
  },
  'flate/huffman.ts: new Uint8Array(1 << HUFFMAN_ROOT_BITS)': { sites: 1, why: 'A: a root table of 2^HUFFMAN_ROOT_BITS entries' },
  'flate/lz77.ts: new Int32Array(end)': {
    sites: 1,
    why: 'A: one link for each byte of a block of at most BLOCK_BYTES (1 MiB), the only length flate/deflate.ts:51 passes',
  },
  'font/cff/cffCharset.ts: new Uint16Array(glyphCount)': {
    sites: 1,
    why: 'D: one identifier for each glyph, at most the 65,535 objects a CFF INDEX counts (Adobe Technical Note #5176, 5)',
  },
  'font/cff/cffSubroutines.ts: Uint8Array.from(type2Integer(number - subroutineBias(count)))': {
    sites: 1,
    why: 'A: a Type 2 integer of at most five bytes (Adobe Technical Note #5177, 3.2)',
  },
  'font/cmap/cmap.ts: Uint8Array.from(bounds)': { sites: 1, why: 'D: a copy of a JS array already held, never larger than that array' },
  'font/cmap/cmapProblems.ts: Uint32Array.from(this.values)': { sites: 1, why: 'D: a copy of a JS array already held, never larger than that array' },
  'font/cmap/cmapProblems.ts: Uint8Array.from(this.codes)': { sites: 1, why: 'D: a copy of a JS array already held, never larger than that array' },
  'font/cmap/codeMappings.ts: Float64Array.from(values)': { sites: 1, why: 'D: a copy of a JS array already held, never larger than that array' },
  'font/cmap/codeMappings.ts: Uint16Array.from(values)': { sites: 1, why: 'D: a copy of a JS array already held, never larger than that array' },
  'font/cmap/codeMappings.ts: Uint32Array.from(values)': { sites: 1, why: 'D: a copy of a JS array already held, never larger than that array' },
  "font/cmap/identityCMap.ts: Uint8Array.from('Adobe', character => character.codePointAt(0) ?? 0)": { sites: 1, why: 'A: the five bytes of a fixed string' },
  "font/cmap/identityCMap.ts: Uint8Array.from('Identity', character => character.codePointAt(0) ?? 0)": {
    sites: 1,
    why: 'A: the eight bytes of a fixed string',
  },
  'font/cmap/mappingTable.ts: Float64Array.from(values)': { sites: 1, why: 'D: a copy of a JS array already held, never larger than that array' },
  'font/cmap/mappingTable.ts: Uint16Array.from(values)': { sites: 1, why: 'D: a copy of a JS array already held, never larger than that array' },
  'font/cmap/mappingTable.ts: Uint32Array.from(order)': { sites: 1, why: 'D: a copy of a JS array already held, never larger than that array' },
  'font/cmap/mappingTable.ts: Uint32Array.from(values)': { sites: 1, why: 'D: a copy of a JS array already held, never larger than that array' },
  'font/cmap/mappingTable.ts: Uint8Array.from(values)': { sites: 1, why: 'D: a copy of a JS array already held, never larger than that array' },
  'font/embed/cidWidths.ts: new Float64Array(count + 1)': {
    sites: 1,
    why: 'D: one entry for each CID of a run, at most one for each of the 65,535 glyphs a font can hold',
  },
  'font/embed/embedFont.ts: new Uint16Array(Math.min(maxCodes, Math.max(count, glyphs.length * 2)))': {
    sites: 1,
    why: 'D: at most maxCodes entries, 65,535 or fewer',
  },
  'font/embed/fontObjects.ts: new Uint8Array(2 * (units.glyphs.length + 1))': {
    sites: 1,
    why: 'D: two bytes for each CID of a font of at most 65,535 glyphs (ISO 32000-1:2008, 9.7.4.2, Table 117)',
  },
  'font/embed/glyphClosure.ts: new Uint8Array(glyphCount)': { sites: 4, why: 'D: one mark for each glyph, at most 65,535, since numGlyphs is a uint16' },
  'font/fontFile/fontMetrics.ts: new Uint16Array(hhea.longMetrics)': {
    sites: 1,
    why: 'D: one advance for each long metric, at most numGlyphs, a uint16, checked at font/fontFile/fontMetrics.ts:95',
  },
  'font/fontFile/woffFile.ts: Uint8Array.from(padding(offset))': { sites: 1, why: 'A: at most three bytes of padding to a four-byte boundary' },
  'font/fontFile/woffFile.ts: Uint8Array.from(padding(table.stored.length))': { sites: 1, why: 'A: at most three bytes of padding to a four-byte boundary' },
  'font/glyph/fontOutlines.ts: new Uint8Array(glyphCount)': {
    sites: 1,
    why: 'D: one mark for each glyph, at most 65,535, counted against the kept bytes first',
  },
  'font/glyph/glyphPath.ts: new Float64Array(path.points.length)': {
    sites: 1,
    why: 'D: the coordinates of a glyph outline of at most MAX_OUTLINE_POINTS (65,536) points',
  },
  'font/glyph/glyphPath.ts: new Float64Array(this.points.length * 2)': {
    sites: 1,
    why: 'D: twice the coordinates of a glyph outline below MAX_OUTLINE_POINTS (65,536) points, checked just before',
  },
  'font/glyph/glyphPath.ts: new Uint8Array(this.verbs.length * 2)': {
    sites: 1,
    why: 'D: twice the verbs of a glyph outline of at most MAX_OUTLINE_POINTS (65,536) points and MAX_OUTLINE_CONTOURS contours',
  },
  'font/glyph/trueTypeOutlines.ts: new Uint8Array(count)': {
    sites: 1,
    why: 'D: one flag for each point of a simple glyph of at most MAX_OUTLINE_POINTS (65,536) points, checked just before',
  },
  'font/lineBreak/lineBreaks.ts: new Int32Array(lines.length)': { sites: 2, why: 'A: one entry for each line of a generated Unicode table' },
  'font/loadFont.ts: Uint8Array.from(text, character => character.codePointAt(0) ?? 0)': {
    sites: 1,
    why: 'D: one byte for each code point of a JS string already held',
  },
  'font/loadFont.ts: new Uint8Array(code.length)': { sites: 1, why: 'D: a CMap code of at most four bytes (ISO 32000-1:2008, 9.7.6.2)' },
  'hash/md5.ts: Uint32Array.from(state)': { sites: 1, why: 'A: the four words of the MD5 state (RFC 1321, 3.3)' },
  'hash/md5.ts: new Uint8Array(pendingLength < 56 ? 64 : 128)': { sites: 1, why: 'A: the 64- or 128-byte tail of the padded message (RFC 1321, 3.1)' },
  'icc/iccLut.ts: new Uint16Array(clutEntries)': {
    sites: 1,
    why: 'D: at most 16,777,216 CLUT entries, checked against icc-clut-entries first (ICC.1:2022, 10.10 to 10.13)',
  },
  'icc/iccLut.ts: new Uint16Array(config.count)': {
    sites: 1,
    why: 'D: a lut16 curve table of at most 4,096 entries, checked at icc/iccLut.ts:52 (ICC.1:2022, 10.10)',
  },
  'icc/iccMultiLut.ts: new Uint16Array(count)': {
    sites: 1,
    why: 'D: at most 16,777,216 CLUT entries, checked against icc-clut-entries first (ICC.1:2022, 10.10 to 10.13)',
  },
  'inspect/colorants/colorSpaceColorants.ts: Uint8Array.from(text, character => character.codePointAt(0) ?? 0)': {
    sites: 1,
    why: 'D: one byte for each code point of a JS string already held',
  },
  'inspect/paints/glyphOutlineReader.ts: new Uint8Array(length)': { sites: 1, why: 'D: a code of at most four bytes (ISO 32000-1:2008, 9.7.6.2)' },
  'inspect/text/alignment.ts: new Int32Array(2 * most)': {
    sites: 2,
    why: 'D: about one entry for each item of a range of the search text and the page clusters, both already held',
  },
  'jpeg/decodeJpeg.ts: Float64Array.from({ length: 64 }, (_, index) => cosine(Math.floor(index / 8), index % 8))': {
    sites: 1,
    why: 'A: the 64 cosine factors of the 8 × 8 inverse DCT (ITU-T T.81, A.3.3)',
  },
  'jpeg/decodeJpeg.ts: new Int8Array(state.frame.components.length * 64)': {
    sites: 1,
    why: 'D: 64 coefficients for each of at most 255 frame components (ITU-T T.81, B.2.2)',
  },
  'metadata/documentInfo.ts: Uint8Array.from(units)': { sites: 1, why: 'D: one byte for each UTF-16 code unit of a JS string the caller already holds' },
  'metadata/documentInfo.ts: new Uint8Array(units.length * 2 + 2)': {
    sites: 1,
    why: 'D: two bytes for each UTF-16 code unit of a JS string the caller already holds',
  },
  'metadata/documentInfo.ts: new Uint8Array(value.length)': {
    sites: 1,
    why: 'D: one byte for each UTF-16 code unit of a JS string the caller already holds',
  },
  'object/pdfDictionaryEntries.ts: Uint8Array.from(nameBytes)': {
    sites: 1,
    why: 'D: a name of at most 127 bytes, checked by assertNameBytes just before (ISO 32000-1:2008, Annex C, Table C.1)',
  },
  'object/pdfObject.ts: Uint8Array.from(bytes)': {
    sites: 1,
    why: 'D: a name of at most 127 bytes, checked by assertNameBytes just before (ISO 32000-1:2008, Annex C, Table C.1)',
  },
  'object/pdfObject.ts: new Uint8Array(ascii.length)': { sites: 1, why: 'D: one byte for each character of a JS string the caller already holds' },
  'object/pdfObject.ts: new Uint8Array(text.length)': { sites: 1, why: 'D: one byte for each character of a JS string the caller already holds' },
  'object/valueDigest.ts: new Uint32Array(doubles.buffer)': {
    sites: 1,
    why: 'a view over the buffer of an eight-byte Float64Array (ECMA-262 16th edition (ES2025), 23.2.5.1); a `.buffer` argument is not read as a view in general, since a field named `buffer` is a Uint8Array at flate/chunkedInflateOutput.ts:18',
  },
  'parse/endstreamIndex.ts: Uint16Array.from(entries)': {
    sites: 1,
    why: 'D: one offset for each endstream keyword in a block of at most BLOCK_BYTES, a JS array already held',
  },
  'parse/lexer.ts: Uint8Array.from(keyword, character => character.codePointAt(0) ?? 0)': {
    sites: 1,
    why: 'A: the bytes of a keyword from the fixed keyword list',
  },
  'parse/sourcePages.ts: new Uint8Array(length)': {
    sites: 1,
    why: 'wrapped by hand: a refusal is a ResourceLimitError with reason source-read-allocation-failed',
  },
  'png/decodePng.ts: Uint8Array.from(chunk.data)': { sites: 1, why: 'D: a PLTE chunk of at most 768 bytes, checked just before (PNG Third Edition, 11.2.2)' },
  'png/decodePng.ts: Uint8Array.from(data)': {
    sites: 1,
    why: 'D: a tRNS alpha table of at most 256 bytes, no more entries than PLTE, checked just before (PNG Third Edition, 11.3.1.1)',
  },
  'render/colour/defaultCmykProfile.ts: new Uint8Array(DEFAULT_CMYK_PROFILE_HEX.length / 2)': {
    sites: 1,
    why: 'A: the bytes of the CMYK profile the module embeds as a hex constant',
  },
  'render/colour/renderColour.ts: new Float64Array(alternateConverter.components)': {
    sites: 1,
    why: 'D: one value for each component of an alternate space, each named in a colour space array already parsed and counted',
  },
  'render/colour/renderColour.ts: new Float64Array(components * codes)': {
    sites: 1,
    why: 'D: a table of at most 256 codes, bitsPerComponent being 1, 2, 4 or 8 as checked just before, for each component of a colour space array already parsed and counted',
  },
  'render/colour/renderColour.ts: new Float64Array(components)': {
    sites: 2,
    why: 'D: one value for each component of a colour space, each named in a colour space array already parsed and counted',
  },
  'render/colour/renderColour.ts: new Float64Array(width)': {
    sites: 1,
    why: 'D: one value for each component of an Indexed base space, each named in a colour space array already parsed and counted',
  },
  'render/colour/renderColour.ts: new Int32Array(codes)': { sites: 1, why: 'D: a table of at most 256 codes, bitsPerComponent being 1, 2, 4 or 8' },
  'render/colour/renderColour.ts: new Int32Array(entries)': {
    sites: 1,
    why: 'D: one colour for each of at most 256 Indexed entries, hival being at most 255 (ISO 32000-1:2008, 8.6.6.3)',
  },
  'render/colour/renderColour.ts: new Int32Array(slots)': {
    sites: 1,
    why: 'A: at most ROW_CACHE_SLOTS (65,536) cache slots (render/colour/renderColour.ts:129)',
  },
  'render/colour/renderColour.ts: new Uint32Array(slots)': {
    sites: 1,
    why: 'A: at most ROW_CACHE_SLOTS (65,536) cache slots (render/colour/renderColour.ts:129)',
  },
  'render/colour/renderColour.ts: new Uint8Array(width * entries)': {
    sites: 1,
    why: 'D: one byte for each base component of each of at most 256 Indexed entries (ISO 32000-1:2008, 8.6.6.3), counted against the ledger first',
  },
  'render/encodePng.ts: new Uint8Array(values.length * 4)': { sites: 1, why: 'A: the few fixed fields of an IHDR, gAMA or cHRM chunk' },
  'render/page/warningSubject.ts: Uint8Array.from({ length: hex.length / 2 }, (_, index) => Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16))': {
    sites: 1,
    why: 'D: one byte for each two hex digits of a JS string already held',
  },
  'render/shading/meshTriangles.ts: new Float64Array(row * 2)': { sites: 1, why: 'A: two rows of at most MAX_PATCH_STEPS + 1 points of a patch grid' },
  'render/shading/meshTriangles.ts: new Float64Array(slot(4))': { sites: 4, why: 'A: four vertices' },
  'render/shading/meshTriangles.ts: new Float64Array(slot(count))': { sites: 1, why: 'A: the 12 or 16 control points of a patch' },
  'render/transparency/transfer.ts: Uint8Array.from({ length: 256 }, (_, index) => index)': { sites: 1, why: 'A: a table of 256 entries' },
  'save/objectStreamWriter.ts: Uint8Array.from(text, character => character.codePointAt(0) ?? 0)': {
    sites: 1,
    why: 'D: one byte for each code point of a JS string already held, the header of an object stream of at most MAX_MEMBERS members',
  },
  'save/objectStreamWriter.ts: new Uint8Array(header.length + offset - 1)': {
    sites: 1,
    why: 'A: at most MAX_MEMBER_BYTES (65,536) bytes of at most MAX_MEMBERS members in all, checked at save/objectStreamWriter.ts:227, with their header',
  },
  'save/xrefWriter.ts: new Uint8Array(Math.floor(PIECE_BYTES / tagged) * tagged)': {
    sites: 1,
    why: 'A: at most PIECE_BYTES, one piece of the cross-reference stream',
  },
  'save/xrefWriter.ts: new Uint8Array(rowBytes)': {
    sites: 1,
    why: 'D: one cross-reference stream row of at most a few dozen bytes (ISO 32000-1:2008, 7.5.8.2)',
  },
} as const satisfies Record<string, { readonly sites: number; readonly why: string }>;

// packages/illustrator/src is scanned the same way, its sites routed through its own `allocateBytes` (packages/illustrator/src/allocateBytes.ts), which throws core's ResourceLimitError with reason `allocation-failed`, since core's helpers are internal.
const ILLUSTRATOR_EXCLUDED = {
  'allocateBytes.ts': 'the helper that makes the allocation and reports its refusal',
  'testing/': 'test fixtures no shipped module imports, outside the exports map',
} as const satisfies Record<string, string>;

const ILLUSTRATOR_ALLOWED = {
  'native/nativeString.ts: Uint8Array.from(escaped)': {
    sites: 1,
    why: 'D: a copy of a JS array already held, the escaped bytes of one string the model holds',
  },
  'read/nativeTokenizer.ts: Uint8Array.from(bytes)': { sites: 1, why: 'D: a copy of a JS array already held, never larger than that array' },
  'read/nativeTokenizer.ts: Uint8Array.from(kept)': { sites: 1, why: 'D: a copy of a JS array already held, never larger than that array' },
  'read/nativeTokenizer.ts: Uint8Array.from(run)': { sites: 1, why: 'D: a copy of a JS array already held, never larger than that array' },
  'zstd/fseEncoder.ts: new Int16Array(size)': { sites: 1, why: 'A: at most 2^20 cells, Accuracy_Log being at most 20, checked just before (RFC 8878, 4.1.1)' },
  'zstd/fseEncoder.ts: new Uint32Array(distribution.length)': {
    sites: 1,
    why: 'A: one entry for each of at most 256 symbols, checked just before (RFC 8878, 4.1.1)',
  },
  'zstd/matchFinder.ts: new Int32Array(Math.min(input.length, RING_MASK + 1))': {
    sites: 1,
    why: 'A: at most RING_MASK + 1 (2,097,152) links, one for each position of the 2 MiB window',
  },
} as const satisfies Record<string, { readonly sites: number; readonly why: string }>;

interface Node {
  readonly type: string;
  readonly start: number;
  readonly end: number;
}

const isNode = (value: unknown): value is Node =>
  typeof value === 'object' &&
  value !== null &&
  'type' in value &&
  typeof value.type === 'string' &&
  'start' in value &&
  typeof value.start === 'number' &&
  'end' in value &&
  typeof value.end === 'number';

const identifierName = (value: unknown): string | undefined =>
  isNode(value) && value.type === 'Identifier' && 'name' in value && typeof value.name === 'string' ? value.name : undefined;

const nodeList = (value: unknown): ReadonlyArray<unknown> => (Array.isArray(value) ? value : []);

// Every node of the tree, depth first.
function* walk(value: unknown): Generator<Node> {
  if (typeof value !== 'object' || value === null) {
    return;
  }
  if (isNode(value)) {
    yield value;
  }
  const children: ReadonlyArray<unknown> = Object.values(value);
  for (const child of children) {
    yield* walk(child);
  }
}

// An array literal of a fixed number of elements, none of them spread.
const isFixedArray = (value: unknown): boolean =>
  isNode(value) &&
  value.type === 'ArrayExpression' &&
  'elements' in value &&
  nodeList(value.elements).every(element => !isNode(element) || element.type !== 'SpreadElement');

// A numeric literal, `X.BYTES_PER_ELEMENT`, a name in `constants`, or arithmetic over them.
const isConstant = (value: unknown, constants: ReadonlySet<string>): boolean => {
  if (!isNode(value)) {
    return false;
  }
  switch (value.type) {
    case 'Literal':
      return 'value' in value && typeof value.value === 'number';
    case 'Identifier':
      return constants.has(identifierName(value) ?? '');
    case 'BinaryExpression':
      return 'left' in value && 'right' in value && isConstant(value.left, constants) && isConstant(value.right, constants);
    case 'UnaryExpression':
      return 'argument' in value && isConstant(value.argument, constants);
    case 'MemberExpression':
      return 'computed' in value && value.computed === false && 'property' in value && identifierName(value.property) === 'BYTES_PER_ELEMENT';
    default:
      return false;
  }
};

// The names a top-level `const` of the module binds to a constant, in order, so that a constant may use those before it.
const moduleConstants = (program: unknown): ReadonlySet<string> => {
  const constants = new Set<string>();
  const statements = isNode(program) && 'body' in program ? nodeList(program.body) : [];
  for (const statement of statements) {
    const declaration = isNode(statement) && statement.type === 'ExportNamedDeclaration' && 'declaration' in statement ? statement.declaration : statement;
    if (
      !isNode(declaration) ||
      declaration.type !== 'VariableDeclaration' ||
      !('kind' in declaration) ||
      declaration.kind !== 'const' ||
      !('declarations' in declaration)
    ) {
      continue;
    }
    for (const declarator of nodeList(declaration.declarations)) {
      if (isNode(declarator) && 'id' in declarator && 'init' in declarator && isConstant(declarator.init, constants)) {
        constants.add(identifierName(declarator.id) ?? '');
      }
    }
  }
  return constants;
};

const isSpread = (value: unknown): boolean => isNode(value) && value.type === 'SpreadElement';

/**
 * A call of a typed array's static `from` or `of` that copies a length the source does not fix (ECMA-262 16th edition (ES2025), 23.2.2.1 and 23.2.2.2): `from` of anything but an array literal without a spread element, and `of` with a spread argument.
 */
const isStaticCopy = (node: Node): boolean => {
  if (node.type !== 'CallExpression' || !('callee' in node) || !('arguments' in node)) {
    return false;
  }
  const { callee } = node;
  if (
    !isNode(callee) ||
    callee.type !== 'MemberExpression' ||
    !('object' in callee) ||
    !('property' in callee) ||
    !('computed' in callee) ||
    callee.computed !== false
  ) {
    return false;
  }
  const constructor = identifierName(callee.object);
  if (constructor === undefined || constructor === 'ArrayBuffer' || !CONSTRUCTORS.has(constructor)) {
    return false;
  }
  const [first, ...rest] = nodeList(node.arguments);
  switch (identifierName(callee.property)) {
    case 'from':
      return first !== undefined && !isFixedArray(first);
    case 'of':
      return [first, ...rest].some(isSpread);
    default:
      return false;
  }
};

/**
 * A `new` of a typed array or an ArrayBuffer whose length is not a constant.
 * A typed array constructed with no argument is empty, and one constructed with two or more is a view over an existing buffer (ECMA-262 16th edition (ES2025), 23.2.5.1), so neither allocates. One argument that is not a constant is a computed length or an array to copy, and both allocate, except an array literal without a spread element, whose length the source fixes. An ArrayBuffer allocates whatever its second argument (25.1.4.1).
 */
const isComputedNew = (node: Node, constants: ReadonlySet<string>): boolean => {
  if (node.type !== 'NewExpression' || !('callee' in node) || !('arguments' in node)) {
    return false;
  }
  const callee = identifierName(node.callee);
  const [length, ...rest] = nodeList(node.arguments);
  return (
    callee !== undefined &&
    CONSTRUCTORS.has(callee) &&
    length !== undefined &&
    (callee === 'ArrayBuffer' || rest.length === 0) &&
    !isConstant(length, constants) &&
    !isFixedArray(length)
  );
};

// Each allocation in `source` that `isComputedNew` or `isStaticCopy` flags, in source order, as its text with runs of white space made one space.
const rawAllocations = (source: string): ReadonlyArray<string> => {
  const program = parseAst(source, { lang: 'ts' });
  const constants = moduleConstants(program);
  const found: Array<string> = [];
  for (const node of walk(program)) {
    if (isComputedNew(node, constants) || isStaticCopy(node)) {
      found.push(source.slice(node.start, node.end).replaceAll(/\s+/gu, ' '));
    }
  }
  return found;
};

// Every non-test `.ts` file under `source` that Git lists, tracked or untracked and not ignored, relative to that directory.
const sourceModules = async (source: string): Promise<ReadonlyArray<string>> => {
  const { stdout } = await promisify(execFile)('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', '.'], { cwd: source });
  return stdout.split('\0').filter(file => file.endsWith('.ts') && !file.endsWith('.test.ts'));
};

// Each allocation `rawAllocations` finds in the modules under `source` outside the `excluded` paths, as `module: expression`, after checking that each excluded path names a module, and the sites `allowed` lists, each repeated its count of times.
const scan = async (
  source: string,
  excluded: Readonly<Record<string, string>>,
  allowed: Readonly<Record<string, { readonly sites: number }>>,
): Promise<{ readonly stale: ReadonlyArray<string>; readonly found: ReadonlyArray<string>; readonly allowed: ReadonlyArray<string> }> => {
  const modules = await sourceModules(source);
  const prefixes = Object.keys(excluded);
  const found: Array<string> = [];
  for (const file of modules.filter(module => !prefixes.some(prefix => module.startsWith(prefix)))) {
    found.push(...rawAllocations(await readFile(path.join(source, file), 'utf8')).map(site => `${file}: ${site}`));
  }
  return {
    stale: prefixes.filter(prefix => !modules.some(file => file.startsWith(prefix))),
    found: found.toSorted(),
    allowed: Object.entries(allowed)
      .flatMap(([site, { sites }]) => Array.from({ length: sites }, () => site))
      .toSorted(),
  };
};

describe('allocation sites', () => {
  it('flags a computed length or a copy and passes a constant length, an array literal without spread, an empty array or a view', () => {
    const source = [
      'const K = 64;',
      'export const L = K * 2 + 1;',
      'let m = 8;',
      'new Uint8Array(16); new Uint8Array(); new Uint8Array(K); new Float64Array(L - 1); new Int32Array(-K);',
      'new ArrayBuffer(Float64Array.BYTES_PER_ELEMENT); new Uint8Array(buffer, 0, n); new Uint16Array(buffer, 4);',
      'allocate(Uint8Array, n, "x"); new Map(n); new Uint8Array(m); new Uint8Array([1, 2]); new Float64Array([n, m]);',
      'new Uint8Array([...a]); new Uint8Array([1, ...a]);',
      'new Uint8Array(n); new Float64Array(a.length * 2); new Uint8Array(view); new ArrayBuffer(n, options); new BigInt64Array(K + n);',
      'class C { field = new Uint32Array(\n  count\n); }',
    ].join('\n');
    expect(rawAllocations(source)).toStrictEqual([
      'new Uint8Array(m)',
      'new Uint8Array([...a])',
      'new Uint8Array([1, ...a])',
      'new Uint8Array(n)',
      'new Float64Array(a.length * 2)',
      'new Uint8Array(view)',
      'new ArrayBuffer(n, options)',
      'new BigInt64Array(K + n)',
      'new Uint32Array( count )',
    ]);
  });

  it('flags a static from of anything but an array literal without spread, and an of with a spread argument', () => {
    const source = [
      'Uint8Array.from(a); Float64Array.from(a, f); Uint8Array.from([1, 2]); Uint32Array.of(1, 2); Uint8Array.of(...a);',
      'Uint8Array.from([...a]); Uint16Array.of(1, ...a); Uint8Array.from({ length: 4 }); Array.from(a); Array.of(...a); Uint8Array.of();',
    ].join('\n');
    expect(rawAllocations(source)).toStrictEqual([
      'Uint8Array.from(a)',
      'Float64Array.from(a, f)',
      'Uint8Array.of(...a)',
      'Uint8Array.from([...a])',
      'Uint16Array.of(1, ...a)',
      'Uint8Array.from({ length: 4 })',
    ]);
  });

  it('allocates a computed length or a static copy only through the allocation helpers in every module outside the excluded paths, beside the listed sites of a bounded size', async () => {
    const { stale, found, allowed } = await scan(SOURCE, EXCLUDED, ALLOWED);
    expect(stale).toStrictEqual([]);
    expect(found).toStrictEqual(allowed);
  });

  it('allocates a computed length or a static copy only through the allocation helper in every Illustrator module outside the excluded paths, beside the listed sites of a bounded size', async () => {
    const { stale, found, allowed } = await scan(ILLUSTRATOR_SOURCE, ILLUSTRATOR_EXCLUDED, ILLUSTRATOR_ALLOWED);
    expect(stale).toStrictEqual([]);
    expect(found).toStrictEqual(allowed);
  });
});
