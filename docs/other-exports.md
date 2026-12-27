# Other exports

- `createColorTransform` and `parseIccProfile` evaluate and inspect ICC colour profiles, and `srgbColorSource` and `srgbProfileBytes` supply the bundled sRGB profile.
- `writeGtsPdfxOutputIntent`, `writePdfX4Metadata`, `preparePdfX4Pages`, `registeredPrintingConditions` and `pdfX4Rules` of the subpath `@pdfwright/core/print` expose the individual PDF/X-4 preparation and checking steps.
- `PdfDocument` also exposes image placement, transparency groups and page-piece data for new documents.
- `createPdfFunction` and `createPdfFunctionReader` evaluate supported PDF function objects, as [PDF functions](#pdf-functions) describes.
- The subpath `@pdfwright/core/codec` exports the low-level functions of the next four items; every name here without a subpath is an export of `@pdfwright/core`.
- `createDeflateStream`, `createFlateRunEncoder`, `deflateRaw`, `deflateZlib`, `inflateChunks`, `inflateRaw`, `inflateZlib`, `joinFlateRuns`, `md5`, `createMd5` and `adler32` expose compression and digest helpers.
- `decodeJpeg`, `decodePng` and `pngToRgba8` decode JPEG and PNG files with their ICC profiles, Exif orientation and PNG colour chunks.
- `isUint8Array` tells a `Uint8Array` of any realm, and `allocateBytes` makes one and reports a refusal of the engine as `ResourceLimitError` with reason `allocation-failed`. A length that is not a non-negative safe integer throws `AllocationLengthError`, which holds it as `length`. That error is no `PdfwrightError`, since it reports a defect of the caller and never a result of input.
- `sampleAt` reads one sample of a row whose samples, of 1, 2, 4, 8 or 16 bits, are packed from the most significant bit (ISO 32000-1:2008, 8.9.3).
- The [`@pdfwright/core` README](../packages/core/README.md#decoding-images) documents the output, errors and limits of `decodeJpeg`, `decodePng` and `pngToRgba8`.
- `readContentOperations` reads the operations of decoded content with their parsed operands.
- The [`@pdfwright/core` README](../packages/core/README.md#reading-content) documents what `readContentOperations` yields, its limits and what it throws.
- `writeContentOperations` writes content operations back to the bytes of one content stream, as the [`@pdfwright/core` README](../packages/core/README.md#writing-content) describes.
- The `pdfArray`, `pdfDictionary`, `pdfInteger`, `pdfLiteralString`, `pdfName`, `pdfNameFromBytes`, `pdfReal`, `pdfReference` and `pdfString` constructors work with `PdfDictionaryEntries` and `serializeObject`.
- `serializeObject` needs `fractionDigits`, the most digits it writes after the decimal point, from 0 to 10; `DEFAULT_FRACTION_DIGITS`, 5, is the default of the `fractionDigits` option of `createDocument`.
- `formatNumber(value, fractionDigits)` writes a finite number as PDF does, without an exponent (ISO 32000-1:2008, 7.3.3), rounded to that many digits with ties to even, and `formatInteger(value)` writes an integer from −2,147,483,647 to 2,147,483,647 (Annex C, Table C.1). Both throw `InvalidArgumentError` for a value outside their range.
- The length helpers `add`, `compare`, `equals`, `formatLength`, `inch`, `mm`, `multiply`, `negate`, `pt` and `subtract` use the `Length` type.
- `parsePdfDate`, `pdfDate`, `pdfDateFromDate` and `pdfDateString` handle PDF date values.
- `readTextString` decodes the bytes of a text string of a loaded document, as [Metadata](metadata.md#how-info-text-strings-are-decoded) describes.
- `deterministicAtanDegrees` gives the angle of a direction in degrees, in [0, 360), with the same value in every runtime.
- `CORE_BOX_TOLERANCE` of the subpath `@pdfwright/core/inspect` is the glyph-cover tolerance in ems.

## PDF functions

`createPdfFunction` evaluates supported PDF function objects, and `createPdfFunctionReader` builds several functions through one resolver.

### Reading functions

- `createPdfFunction` reads every entry and array element that is an indirect reference through its resolver.
- The function `createPdfFunction` returns exposes its `domain`.

Both `createPdfFunction` and `createPdfFunctionReader`:

- Build each indirect function object once however many stitching functions refer to it.
- Read a stitching function whose `Bounds` are not in increasing order inside its `Domain` (7.10.4, which also allows the last bound at the end of the `Domain`) as written, the first subfunction whose bound is past the input applying, as Poppler does.

### Resource limits

Both `createPdfFunction` and `createPdfFunctionReader` throw `ResourceLimitError` when functions:

- nest deeper than 16,
- refer to themselves, or
- need more than 65,536 function objects for one reader.

A type 4 (PostScript calculator) function throws `ResourceLimitError` with these reasons:

- `calculator-tokens` past 10,000 tokens.
- `calculator-procedure-depth` past 16 levels of braces including the outer braces.
- `calculator-stack-values` past 100 stack values.

### Calculator errors

A type 4 (PostScript calculator) function whose PostScript code cannot be read or run throws `ParseError`.
Its `reason` names the error kind of [ISO 32000-1:2008, 7.10.5.2](https://opensource.adobe.com/dc-acrobat-sdk-docs/standards/pdfstandards/pdf/PDF32000_2008.pdf) and the PostScript Language Reference:

- `'calculator-syntax'` for code outside the type 4 language, such as an unknown operator or braces that do not delimit the expressions of `if` and `ifelse`, which Ghostscript and Poppler refuse too and with which `convertToCmyk` throws it for a tint transform or shading function.
- `'calculator-stack-underflow'` for an operator without enough operands.
- `'calculator-type'` for an operand or output of the wrong type.
- `'calculator-range'` for an operand outside the operator's range, such as `-1 sqrt`.
- `'calculator-undefined-result'` for a result that is not a finite number, such as `1 0 div`.
- `'calculator-dimension'` for fewer outputs than `Range` gives, the error ISO 32000-1:2008, 7.10.5.1 defines; of a program that leaves more values, the ones on top of the stack are the outputs, as Ghostscript, MuPDF and Poppler read it.
