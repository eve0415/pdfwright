# Fixture PDFs for tests

`@pdfwright/core/testing` exports `buildPdf`, which writes a small PDF for a test from a list of sections and computes every offset, `Size`, `First` and `Length` it writes. The first section is the original file and each later one an incremental update.

## What a section can hold

A section has one of these cross-reference forms:

- a classic cross-reference table
- a cross-reference stream
- in an update, a hybrid of the two

A section can hold free entries and object streams, unfiltered or compressed with Flate.

A cross-reference stream is one of these:

- unfiltered
- compressed with Flate
- compressed with Flate after the PNG Up predictor

## What it writes as given

Object bodies, trailer entries and dictionary additions are written as given, so a test can write malformed objects, duplicate objects or contradictory entries. The returned `text` and `offsets` let it damage the file further, for example by moving `startxref` or cutting the file short.

`latin1Bytes`, `latin1Text` and `streamBody` put binary data such as a compressed stream into an object body.

From well-formed object bodies the cross-reference data it writes follows ISO 32000-1, and a shape the standard does not allow, such as a hybrid original section, is written only when `nonConforming` in the options names it.

## Errors

Input it does not write throws `BuildPdfError`, a subclass of `InvalidArgumentError` whose `buildReason` names the refusal. Two examples are an object number no cross-reference entry can hold and an original classic table of more than 65,536 rows.

The limits are checked before anything is written.

## Status of the subpath

The subpath is for tests. The files it writes follow what pdfwright's own tests need rather than what a production writer emits, and its API may change in any minor release.

Importing `@pdfwright/core` does not load it. Importing it loads only the builder, Flate compression and the error classes, which are the same classes the main entry exports.
