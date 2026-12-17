# Editing an existing file

The [README](../README.md#editing-an-existing-file) shows an edit that adds a plate and compares the result with its input.

## Loading

`loadDocument` reads a file without copying it and parses objects when they are used. Encrypted files throw `EncryptedDocumentError`.

### Unreadable Resources

A page whose `Resources` cannot be parsed or is not a dictionary still loads, and `page(index).resources()` throws `ParseError`. The other operations treat such a page as follows:

- `resourcesEntry` returns a `Resources` entry that is not a dictionary as written, and throws `ParseError` for one that refers to an object that cannot be parsed.
- `appendContent` still adds content that needs no resources to the page and leaves its `Resources` as it is.
- `addResource` and drawn content that uses a resource throw `ParseError` before anything changes.
- `listFonts`, `listColorants` and `extractText` report a `Resources` entry that cannot be parsed or is neither a dictionary nor a stream on that page.
- `compareDocuments` reports a `Resources` entry that cannot be parsed as an `undecodable` difference, compares no resources on that page, and compares its fonts as if that page had none.

### Page tree depth

The `maxPageTreeDepth` load option limits page tree levels from the root through a page to 256 by default and throws `ResourceLimitError` when exceeded.

### Resource limit errors

A `ResourceLimitError` has a typed `reason` that identifies the limit or recursion guard, such as `function-depth` when PDF functions nest too deeply. See the [list of resource limit reasons](../packages/core/README.md#resource-limit-errors).

## Saving

Edits change only the objects they touch: [the README example](../README.md#editing-an-existing-file) sets a trim box and adds a Varnish plate to the first page.

### Save modes

`save()` appends the changes to an intact file as an incremental update. It rewrites the whole file when its structure had to be repaired, when a cross-reference entry of a document loaded with `headerValidation: 'on-read'` does not hold its object, or when an edit such as colour conversion requires it. The `mode` option (`'auto'`, `'incremental'` or `'full'`) chooses one, and `'incremental'` throws `InvalidArgumentError` for an edit that requires a rewrite. Either way it returns views of the input plus the new bytes, so the input is never copied.

### Object number limit

A save in any mode that would number an object above 2,147,483,647, the largest object number pdfwright reads back, throws `InvalidArgumentError` `object-number-limit`.

A cross-reference table entry holds an offset of at most 9,999,999,999 in its ten digits (ISO 32000-1:2008, 7.5.4). A save that would write a table entry for a larger offset throws `InvalidArgumentError` `table-offset-limit`, which an incremental update after a table reaches once the source is that long. A full rewrite of a source longer than 9,999,999,999 bytes writes a cross-reference stream instead of a table, raising a header below 1.5 to 1.5 with a `version-raised` warning.

### Page box validation

`save({ fractionDigits })` validates changed page boxes using the coordinates it will write. It throws `ValidationError` if a changed box has zero area or extends outside MediaBox. Unchanged input boxes are preserved without validation.

### Deleting objects

The low-level `delete(reference)` throws `InvalidArgumentError` when the reference names no object in use, or names an object stream that holds objects in use. Other references to the object are not checked and read as null, so `save()` may then throw or write a file that fails to load.

## Buffer ownership

A save returns views of the input plus the new bytes, and the entry points listed below borrow the byte arrays they are given. The sections below say what is borrowed, what is copied, and what changing a borrowed array changes.

### What is borrowed and what is copied

| Data                                                                                                                                           | Borrowed or copied                               | Notes                                                                            |
| ---------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------ | -------------------------------------------------------------------------------- |
| Stream data of 16,384 bytes or more that a save writes for an object                                                                           | View                                             | Whether it is a new stream's data or the input's                                 |
| Shorter contiguous stream data in a save                                                                                                       | Copied                                           |                                                                                  |
| Cross-reference and object streams a save builds                                                                                               | Written into the save's own buffers              |                                                                                  |
| Stream data that one chunk holds, in a save loaded again                                                                                       | Read as a view of it                             |                                                                                  |
| Stream data split across input segments                                                                                                        | Read as ordered spans that borrow those segments | A full rewrite emits each span as a view, whatever its size                      |
| `read(reference)`                                                                                                                              | Borrows the object and any stored stream data    | The value and its contents must stay unchanged                                   |
| A loaded page's `resourcesEntry().value`                                                                                                       | Borrowed                                         | The value and its contents must stay unchanged                                   |
| `get(reference)`                                                                                                                               | Copies the object and each stream span           |                                                                                  |
| `decodeStream(reference)`                                                                                                                      | Returns an owned contiguous array                |                                                                                  |
| Byte arrays passed to `loadDocument`, a loaded document's `set` and `object`, a loaded page's `addResource`, and a created document's `object` | Borrowed                                         | Fixed-length views over the original buffers for segmented input and stream data |
| Shared and resizable buffers supplied as segments                                                                                              | Borrowed                                         |                                                                                  |
| A single array in shared or resizable memory                                                                                                   | Copied                                           |                                                                                  |

Growing a borrowed buffer does not extend its retained range.

### Changing a kept array

Changing a kept array afterwards changes what the document reads from then on and what later saves write. In a save already returned it changes the input bytes the save carried over, segmented stream spans of any size and contiguous stream data of 16,384 bytes or more. Shorter contiguous stream data was copied and stays as saved.

Within one call, data the call has already read, such as decoded form content, fonts and tint transforms, may be reused. `walkPaints` with `forms: 'once-per-state'` skips a form drawn again in a state it has walked. So a change to a kept array made during the call may not be seen until the next call.

### Edits after a save

Edits made through the document after a save, such as `set`, `replaceStreamData`, `delete` and `appendContent`, replace arrays rather than write into them, so they never change a save already returned.

### Views that run the other way

A chunk, whether read from `chunks` or from `toStream()`, can be the input's bytes or the document's own stream data, such as what `replaceStreamData` or a colour conversion wrote. Changing a chunk therefore changes the document and its later saves. When `encodedStream(reference).data` is an array or spans borrowed from the input or an edit, changing those bytes changes later decodes and what later saves write.

### Detached buffers

Keep borrowed buffers attached and preserve their byte ranges while the document or a save uses them. A read that reaches a detached buffer or one shrunk below its retained range throws `InvalidArgumentError` with reason `detached-input`, including `toBytes()` and `toStream()` when they read a borrowed save chunk.

### Memory held by a view

A view keeps its whole buffer reachable, so a PDF given as a subarray of a larger buffer keeps all of that buffer in memory while the document or a save holding one of its chunks is in use. A copy that outlives later changes comes from `toBytes()`.

### A random-access source

`loadDocument` also takes a `RandomAccessSource`, a `byteLength` and a synchronous `read(offset, target)`, and borrows none of its memory: each page it reads, and each range of stream data it reads for a caller, is a new array that belongs to the document or to the caller. What it borrows is the file itself, so every read of a range must return the same bytes while the document is in use. `get`, `read`, `encodedStream` and the `read` that `decodeStream` and `imageRows` pass to `onIndirectRead` give stream data in memory, as the same file given as an array of segments of `sourcePageBytes` would: one array for data within a page, else one span per page it touches. Where segments would lend views of data across pages, `read` and `encodedStream` read it into new arrays and charge that copy by its length before reading it; the `read` given to `onIndirectRead` makes the copy uncharged. `maxSourceReadBytes`, unbounded by default, bounds the bytes one operation, loading included, asks the source for in all, each page counted every time it is read, so a page the cache of `sourceCacheBytes` dropped counts again; a read past it is refused with `ResourceLimitError` reason `max-source-read-bytes` before its array is allocated. A source can declare `maxReadBytes`, at least `sourcePageBytes`, to bound the length of one read: a longer read the document needs, such as the whole data of a stream across pages, is refused with `ResourceLimitError` reason `max-read-bytes` before its array is allocated, and a read whose array the engine cannot allocate is refused with reason `source-read-allocation-failed`, in both cases before the source is asked. A parse, of an object or of a classic cross-reference section, and a read of the original syntax of an object or trailer that a save or `compareDocuments` reuses, read the source a page at a time however long they run, so `maxReadBytes` never refuses them. A reconstruction of a damaged file parses each object it finds the same way, taking its stream data from the source as a range, and searches through the source for the `endstream` of a stream whose Length does not hold. Like a load, it reads the data of an object stream that no filter encodes whole to decode it, so a source whose `maxReadBytes` is shorter than that data refuses it.
Edits are kept as for any loaded document. Such a document saves in either mode, and the bytes the result keeps from the file, the original file of an incremental update or the unchanged objects and the stream data of a full rewrite, stay in the source and are read again at every read of the result, so the source must keep returning the same bytes for as long as the result is read. `copyPage` and `placePage` copy from such a document as from any other. With `streamData: 'view'`, the default, the stream data they copy stays in the source and the target reads it whenever it needs it, at each save and at each read of a streamed save among others, so the source must keep returning the same bytes for as long as the target or its saves are read; each such read counts against the operation that makes it and against the source document's `maxSourceReadBytes`, an allowance of its own for each operation on the target. With `streamData: 'copy'` the data is read into the target during the call, a page of `sourcePageBytes` at a time, so a source whose `maxReadBytes` is one page can be copied from, and the target no longer needs the source for it.

A file whose bytes arrive asynchronously, such as one fetched over the network, cannot be read by `read` directly, since `read` is synchronous. [Serving a remote source](../README.md#serving-a-remote-source) in the README shows miss and retry, which works in every runtime but holds in the caller's memory every chunk one call reads. A call whose chunks do not fit in that memory is served by a blocking bridge or by staging, which keep the document's own bound of `sourceCacheBytes`. A bridge runs the document in a worker whose `read` posts the range it needs to another thread and waits in `Atomics.wait` on a `SharedArrayBuffer` until that thread has fetched the bytes into a shared buffer and called `Atomics.notify` (ECMA-262 16th edition (ES2025), 25.2 and 25.4). The wait takes a timeout, and `read` throws when `Atomics.wait` returns `'timed-out'`, so that a fetch that stalls ends the call with `ResourceLimitError` reason `source-read-failed` rather than blocking it for ever. The source declares `maxReadBytes` equal to the length of the shared buffer, so that no read asks for more than the buffer holds: a longer read the document needs is refused with `max-read-bytes` before the source is asked. Node, Deno and Bun offer a bridge, and a browser offers one only in a worker of a cross-origin isolated page, since only such a page has `SharedArrayBuffer` (WHATWG HTML, cross-origin isolation). Staging writes the file first where a synchronous read reaches it, such as a temporary file read with `readSync`, or the origin private file system read through `FileSystemSyncAccessHandle` in a worker (WHATWG File System). A Workers isolate has no blocking bridge, and its only synchronous file system, the `/tmp` of `node:fs`, is held in memory for one request, so staging there holds the whole file in memory, as passing `loadDocument` the bytes does: there a call whose chunks do not fit in the cache cannot be served in bounded memory.

Loading reads the header `n g obj` at every in-use cross-reference entry by default, to rebuild a file whose entries do not hold their objects (ISO 32000-1:2008, 7.5.4), and so reads every page of the source that begins an object. With `headerValidation: 'on-read'`, loading reads only the headers of the objects it reads itself, the catalog, the page tree with each page's `Resources` and the first object of the file, and still rebuilds the file when one of those does not hold its object. Every other entry is checked at the first read of its object, and one that does not hold its object throws `ParseError` with reason `xref-entry-offset` at each read of it instead of rebuilding the file, so the document's status and warnings describe only what loading read. A document held in memory and loaded this way checks its remaining entries before a save that is not full: `'auto'` then rewrites the file when an entry does not hold its object, which throws that `ParseError` unless the object was deleted, and `'incremental'` throws `InvalidArgumentError` with reason `xref-entry-offset`.

### Prepared images

Every save that writes a prepared image uses the same encoded bytes, including saves from other documents that attach the source.

Keep borrowed save chunks and image stream spans unchanged and do not transfer their buffers. Transferring a shared image buffer makes subsequent saves that write it throw `InvalidArgumentError` with reason `detached-input`.

## Object streams

A loaded save defaults to `objectStreams: 'preserve'`. Use `save({ objectStreams: 'generate' })` to force a full rewrite that packs eligible objects into new object streams, including eligible members of any object stream the rewrite had to unpack. Both modes copy untouched object streams. Explicit modes and signed sources behave as follows:

- An explicit `mode: 'incremental'` with `'generate'` throws `InvalidArgumentError` with reason `object-streams-incremental`.
- Automatic object-stream generation from a signed source requires `invalidateSignatures: true`, otherwise the save throws `InvalidArgumentError` with reason `signed-document`.
- Explicit `mode: 'full'` can rewrite a signed source without that acknowledgement unless an earlier edit required an incremental save to preserve signatures.

The packed layout writes a cross-reference stream and raises a header below PDF 1.5 to 1.5. If its highest object number would exceed one third of the final byte length, rounded down, the full rewrite writes exactly the `'preserve'` bytes and reports `object-streams-skipped` in the save result's `warnings`.

## Cross-reference data and versions

A full rewrite gives every object number from 0 to the highest an entry. With `'preserve'`, it writes a cross-reference stream when the source is PDF 1.5 or later or used one, and a classic table otherwise. A full rewrite compresses its cross-reference stream with Flate and PNG Up prediction. The save options `maxTableGapEntries` (default 100,000) and `maxGeneratedXrefEntries` (default 10,000,000) limit the entries a table or a stream may hold for unused object numbers, and `save()` throws `ResourceLimitError` past them.

A rewrite that writes a cross-reference stream raises a header below 1.5 to 1.5. New content that uses transparency sets the catalog `Version` to 1.4 when the file declares less. `save()` reports either as a `version-raised` warning. Placing optional content requires PDF 1.5, or PDF 1.6 when it writes visibility expressions or locked groups.

Drawing a progressive JPEG requires PDF 1.3. When a loaded file declares less, a full or incremental save sets the catalog `/Version` to `/1.4`, the first PDF version that supports the entry, and reports a `version-raised` warning.

## Comparing documents

`compareDocuments` reports what differs between two documents by page count, page box, content, resources, fonts, page and document attributes and page-piece data, never by object number. Its `include` option selects those areas. A page's `Resources` that cannot be parsed is reported only when `include` names `resources`, `fonts`, `pieceInfo` or `lastModified`, the areas that use it.

Page comparison reads spans directly and treats the division between content streams as white space, inserting a line feed that also ends comments. When differing content needs lexing, the content reader's limits apply: 16,384 pending operands and 16,384 values in one operand, with `ResourceLimitError` past either limit.

## Memory

The input stays in memory for as long as the document and its saves are in use, so a runtime needs room for the input plus the working memory described below. Two measurements follow.

### Saving a large file

`scripts/printMemory.node.test.ts` builds a ten-page A4 file of 80–90 MB, each page holding a 5000 × 5000 CMYK image, two stroked rectangles and a Separation colour space. It loads the file, adds a plate and a TrimBox, saves it in full and reads the save through `toStream()`. It asserts that `process.memoryUsage().heapUsed + process.memoryUsage().external` stays at or below 120,000,000 bytes throughout.

`external` is summed because Node counts `arrayBuffers` in it.

### Colour conversion

A generated 81.7 MB file with ten A4 300 dpi RGB pages (2480 × 3508 pixels), vector strokes and a Separation plate is converted with `convertToCmyk` and `pdfx`, then consumed through the saved PDF's `toStream()`. A fresh process samples `heapUsed + external` during conversion and streaming, with two forced collections at live-memory samples.

The ten-page peak measured 110.3 MB against a 120 MB ceiling, and a smaller file runs the same conversion in workerd. The unconstrained allocation peak was 197.3 MB before collection, so the 120 MB check measures live memory rather than an enforced workerd isolate limit.

## Reading objects and streams

### Borrowed objects

`document.read(reference)` returns a `ReadonlyPdfObject` from the loaded document or its edits. Free, absent and deleted references return a PDF null object, and generation mismatches follow the same policy as `get`.

`document.read(reference, { streamData: 'omit' })` returns a stream's dictionary without its data, reading from a `RandomAccessSource` no page that holds only the data of a stream whose Length holds when the object lies in one page up to its data, though an object that runs past that page is parsed from copies that can reach into its data, and generating none for a converted image; every other object reads as it does without the option.

The borrowed value stays valid while the document is in use. Keep the value and its contents unchanged, including dictionary keys and byte arrays, and keep their buffers attached. A repeat read reuses the same parsed object while it is cached. After eviction another read parses it again.

Changing a cached value can make later reads and inspections silently wrong, even when a full save still copies the object's untouched source bytes.
The read-only types allow some values taken from a borrowed object to be assigned to mutable types, so use `get(reference)` or `ownedCopy(value)` for a copy you can change. `set`, `object` and a loaded page's `addResource` take a borrowed value as it is, since they copy what they are given. They also take a dictionary of borrowed values in any object that implements `ReadonlyPdfDictionary`, such as a small class over a `Map` that holds values from `read`, and read it once and copy it, checking each name it yields as `PdfDictionaryEntries.set` checks one (ISO 32000-1:2008, 7.3.5 and Annex C, Table C.1): a name longer than 127 bytes or holding a zero byte throws `InvalidArgumentError`. `PdfDictionaryEntries` holds owned values only, because its `get` gives back what it stores as a value you can change, so a borrowed value stored in it could be changed through it and change what later reads return. The copy is made at the call, not at save, so a change the caller makes afterwards to the dictionary it passed does not reach the save. `ownedCopy` reads no document and charges no budget; it shares a stream's data, which stays borrowed. To put one value in several places, write it once with `object` and insert the reference it returns in each place: that holds the value once and writes it once (ISO 32000-1:2008, 7.3.10). Reusing one owned copy in several dictionaries saves only the `get` or `ownedCopy` each place would otherwise need, since `set`, `object` and `addResource` each copy the value again and the save writes it in each place.

A borrowed stream holds its bytes as stored, including ordered spans when the data crosses input segments. A converted image generates fresh bytes on each read. The read leaves `/F`, `/Filter` and `/DecodeParms` as written and returns streams even when those entries make `encodedStream` reject them. Parsing still resolves an indirect `/Length`, which can require decoding an object stream.

### Reads of the source

The `beforeRead` load option is called before every parse of an object and every decode of an object stream that the document makes, including the hidden ones, such as an indirect `/Length`, `/Filter` or `/DecodeParms` held in an object stream. Reads the caches serve are not reported. Throwing from it refuses the read before any of it runs, with `ResourceLimitError` reason `read-refused`, which inspections and conversions let through as they let an exhausted budget through. The callback must not read or change the document it observes. See [observing reads of the source](../packages/core/README.md#observing-reads-of-the-source).

### Encoded read

`document.encodedStream(reference)` returns `{ dictionary, data, filters }` for a stream in a loaded document, including edits. The dictionary is a copy of the entries as written, including edits, so `Length` may differ from `data.byteLength`.

The filter list pairs full filter names with copies of their parameter dictionaries. The stored bytes use `StreamBytes`: a `Uint8Array` for contiguous data or `{ byteLength, spans }` for segmented data. The array or spans can share memory with the input or an edit, so treat them like a save's chunks and leave their bytes and buffers intact.

`contiguousStreamBytes(data)` returns a contiguous array unchanged or joins segmented spans into a new array. A converted image generates new bytes on each read.

### Decoded read

`document.decodeStream(reference, options)` returns `{ data, filterOutputBytes, remainingFilters, warnings }`. `filterOutputBytes` counts the bytes produced by the filters and predictors that ran. It applies Flate and LZW with their predictors, ASCIIHex, ASCII85, RunLength and Identity Crypt in filter order.

Decoder warnings, such as a repaired Flate checksum, belong to the result. The caller owns `data` and can change it, including when the stream has no filters or the read stops before the first filter.

`onIndirectRead(reference, read)` is called before the read follows each indirect reference after the stream itself: `F`, then `Filter` and its items, then `DecodeParms` and its items, then the decoder values of the filters the read reaches (`Predictor`, `Colors`, `BitsPerComponent`, `Columns` and `EarlyChange`, ISO 32000-1:2008, 7.4.4.3, Table 8, and the Crypt filter's `Name`, 7.4.10, Table 14). Each follow is reported, cache hits and repeats of one reference included, so a caller can cap the objects a decode reaches. `reference` is a fresh copy, and `read()` returns the object the decode resolves, resolving it at most once. When the callback throws or returns a thenable, an iterator or an async iterable before calling `read()`, a later call resolves nothing and throws the error the decode throws. The object is borrowed from the document: leave it, its contents and its byte arrays unchanged, since a change can reach this decode and later reads of the document. An edit of the document from the callback is not refused, and one made while the decode runs can leave it inconsistent. A throw refuses the decode before any filter runs and propagates unchanged.

An indirect `Length` is read with the stream and is not reported. Neither are the objects the generated data of an image `convertToCmyk` converted is produced from, nor the references the decode does not follow: an image filter's own parameters and any key the decode does not use. A caller that caps JBIG2Decode's `JBIG2Globals` reads it itself. With `'stop'`, the decoder values of the byte filters after the first image filter are followed and reported like those before it, and the parameter dictionaries in `remainingFilters` keep their references unresolved.

### Image filters and `'stop'` mode

DCTDecode, JPXDecode, CCITTFaxDecode and JBIG2Decode throw `UnsupportedFeatureError` with reason `stream-filter` by default. Pass `{ imageFilters: 'stop' }` to get the bytes before the first image filter, followed in `remainingFilters` by that filter and the rest of the chain with their parameter dictionaries. For example, after stripping ASCII85 from a DCT stream, pass the returned bytes to `decodeJpeg`.

In `'stop'` mode the whole chain is checked before any filter is applied. The same checks apply to the filters before and after the image filter.

### Errors

Both reads refuse external-file streams and require a stream reference.

| Condition                                                                      | Error                     | Reason                   |
| ------------------------------------------------------------------------------ | ------------------------- | ------------------------ |
| An external-file stream                                                        | `UnsupportedFeatureError` | `external-stream`        |
| A free, absent, deleted or non-stream object                                   | `InvalidArgumentError`    | `not-a-stream`           |
| Malformed filter names and parameter dictionary entries                        | `ParseError`              | `stream-filter`          |
| An `onIndirectRead` that is not a function                                     | `InvalidArgumentError`    | `stream-options`         |
| An `onIndirectRead` that returned a thenable, an iterator or an async iterable | `InvalidArgumentError`    | `read-observer-callback` |

The chain checks raise these errors:

| Condition                                                                                      | Error                     | Reason          |
| ---------------------------------------------------------------------------------------------- | ------------------------- | --------------- |
| A malformed filter entry, malformed byte-decoder parameter or Crypt outside the first position | `ParseError`              | `stream-filter` |
| An unknown filter or unsupported predictor                                                     | `UnsupportedFeatureError` | `stream-filter` |
| A first-position Crypt that needs decryption                                                   | `UnsupportedFeatureError` | `crypt-filter`  |

A warning of `listColorants`, `walkPaints`, `extractText` or `renderPage` built from one of these errors carries its reason without its class, so a warning's `stream-filter` has either meaning ([Inspecting a file](inspecting.md#errors)).

The decoded read throws `ParseError` with reason `stream-data` for filtered data that is damaged or cut short, such as a deflate stream that ends inside a block, an LZWDecode code that is not in the table or a PNG predictor tag above 4. Its `offset` counts bytes in the input of the filter that fails, except that an error in FlateDecode's deflate data counts from the byte after the 2-byte zlib header (RFC 1950, 2.2) and a PNG predictor's tag error counts in the predictor's input, the output of the filter whose DecodeParms it reads (ISO 32000-1:2008, 7.4.4.4).

A mismatched reference into the source file throws a `ParseError` whose `name` is `'GenerationMismatchError'` by default, and the subclass is not exported. With `generationMismatch: 'null'`, it reads as absent. A mismatched reference to an object that was set follows the same policy, because a changed object keeps its generation (ISO 32000-1:2008, 7.5.6). A mismatched reference to an added object reads as absent, as it did before the object was added, since the file holds no object of that number, and a reference to a deleted object reads as absent at any generation, as one to a free entry does (7.3.10).

The two reads treat filter parameters differently.

- The encoded read lists filter names and parameters without interpreting the parameters.
- The decoded read follows references to the values its decoders use.

### Limits

`decodeStream` defaults to the document's `maxDecodedBytes` (16 MiB by default). An explicit limit can be higher or lower; a caller that means only to lower it passes the smaller of its value and the document's `limits.maxDecodedBytes`. The limit applies to every filter's output and to the returned bytes, with `ResourceLimitError` reason `max-decoded-bytes` past it.

PNG predictors count the sample bytes after stripping row tags. Flate or LZW output before prediction is separately capped at the sample limit plus the possible row tags. Both stages count against `maxProcessedBytes`.

A raised limit is bounded only by that operation budget, and the read can allocate buffers up to the requested limit plus space for row tags and decoder work.

Each method is one [document operation](../packages/core/README.md#work-per-operation), and a budget from [`createBudget`](../packages/core/README.md#one-budget-across-several-calls) charges several to one allowance. The decoded read charges the stream to `maxProcessedBytes` and the encoded read charges the work of resolving objects. Both reads run any pending conversion that produces the stream.

### Row read

`document.imageRows(reference, options)` returns a generator of an image XObject's rows, top first, so that a large image can be read, for example to downscale it, without holding its decoded data. Each row holds `ceil(Width × components × BitsPerComponent / 8)` bytes of packed samples, each row starting on a byte (ISO 32000-1:2008, 8.9.3), or for a DCTDecode image what its JPEG frame gives, below, and is a fresh `Uint8Array<ArrayBuffer>` the caller owns and can keep or change. Width, Height, BitsPerComponent and ColorSpace come from the image dictionary (8.9.5.1, Table 89): an image mask has one component of 1 bit, and the colour space family gives the component count, Indexed 1, ICCBased its `N`, DeviceN the number of its colorant names and Lab 3. A value that gives no row size throws `ParseError` with reason `image-invalid`, and so does a ColorSpace that names a colour space resource: an image XObject's ColorSpace is a colour space family name or array (Table 89), and only an inline image may name a resource (8.9.7).

The generator carries the layout of its rows as readonly fields, typed `ImageRows`: `width` and `height`, the samples in a row and the rows, `components`, `bitsPerComponent`, `rowBytes`, `colorSpaceFamily`, the family name of ColorSpace, such as `DeviceRGB`, `ICCBased` or `Indexed`, or `undefined` for an image mask, which has no colour space (8.9.6.2), and `jpeg`, the fields of a DCTDecode image's JPEG headers, below, or `undefined` for any other image. The call resolves them with the geometry, before it returns, so they can be read before the first row and reading them follows, charges and reports nothing more. For a DCTDecode image, `width`, `height` and `rowBytes` give the JPEG frame, as its rows do, and `bitsPerComponent` is 8. The rows hold codes, not colours, and Decode (8.9.5.2) stays the caller's to read from the image dictionary and apply. An Indexed image's samples are indices into its lookup table (8.6.6.3): Decode maps each sample to its index (8.9.5.2, Table 90), and the caller looks each index up in the table and averages the base-space colours after that, never the samples. For every other family Decode maps the codes to colour components, and since the mapping is linear, a caller that downscales averages the codes first and applies Decode after, so a DeviceGray image with `/Decode [1 0]` turns an averaged code of 0 into white rather than black.

It decodes the filters the decoded read decodes, FlateDecode and LZWDecode with their predictors, ASCIIHexDecode, ASCII85Decode, RunLengthDecode and the Identity Crypt filter, each filter reading the output of the one before it in chunks of 64 KiB as the rows are read. A predictor works on rows that its own DecodeParms size, from Colors, BitsPerComponent and Columns (7.4.4.3, Table 8), which can differ from the image's rows, and the read cuts image rows from its output. It undoes each byte of a predictor row as it arrives, so a read does work in proportion to the bytes it decodes however long the row. A predictor row longer than the image row throws `ResourceLimitError` with reason `predictor-row-bytes` from the call unless the option `predictorRows` is `'any'`; one as long as the image row or shorter is read either way. A partial last predictor row is undone as far as it goes, a TIFF Predictor 2 row as far as its whole components go, as the decoded read undoes it. JPXDecode, JBIG2Decode, CCITTFaxDecode, DCTDecode before another filter and filters this library does not implement throw `UnsupportedFeatureError` with reason `stream-filter`.

DCTDecode is read as the last filter, through the decoder [rendering](rendering.md) uses. Its rows follow the JPEG frame, which takes precedence over Width and Height, since ISO 32000-1:2008, 7.4.8 and 8.9.5.1 do not say which applies: each row holds the frame's width times its components bytes, one per sample, and there are as many rows as the frame has lines. The call decodes the filters before DCTDecode whole, as the decoded read decodes them, and reads the JPEG's headers, so the refusals they need are thrown by the call as well: what `decodeJpeg` refuses in the headers, a BitsPerComponent other than 8 or a frame whose component count is not the colour space's with `image-invalid`, a ColorTransform other than 0 or 1 (7.4.8, Table 13) with `stream-filter`, a frame row past `maxRowBytes` with `max-row-bytes`, a frame whose coefficients pass `maxCoefficientBytes`, 32 MiB by default as for `decodeJpeg`, with `max-coefficient-bytes`, and a JPEG of more scans than `maxScans`, 500 by default as for `decodeJpeg`, with `max-scans`, thrown at the SOS marker past it (ITU-T T.81 (1992), B.2.3), since Annex G sets no limit on a progressive frame's scans and the rows decode every scan before the first row. `predictorRows` does not apply to the filters before DCTDecode, whose predictor rows only `maxRowBytes` bounds. The rows are the samples the decoder yields under DecodeParms ColorTransform, which an Adobe marker overrides; a CMYK JPEG's Adobe inversion is not undone, and is the caller's to apply through the image's Decode array, as `decodeJpeg` documents. The read holds one MCU row and, for a progressive frame or one in several scans, the coefficients `maxCoefficientBytes` bounds, beside the decoded data of the filters before DCTDecode, which it holds from the call until it ends. Data alone in a `RandomAccessSource` across pages is read a page at a time, by the call for the headers and again by the rows, and no page after the one that holds the EOI marker is read. A sequential scan whose data ends early yields the rows decoded before the end and then throws `image-truncated`.

The `jpeg` field of a DCTDecode image, typed `ImageRowsJpegLayout`, gives what `decodeJpeg` reports of the JPEG's headers, which the call has read: `scans`, the scans of the frame (ITU-T T.81 (1992), B.2.3, and Annex G for a progressive frame), `coefficientBytes`, the coefficients the frame keeps, which `maxCoefficientBytes` bounds, `sofHeight` and `hasDnl`, the SOF height and whether a DNL segment gives the height instead (B.2.2 and B.2.5), `frameComponents`, each SOF component's identifier, sampling factors and quantization table (B.2.2), and `adobeColorTransform`, the transform of an Adobe APP14 segment (Adobe Technical Note #5116), which overrides ColorTransform (ISO 32000-1:2008, 7.4.8, Table 13). With them a caller can refuse a frame that PDF readers draw differently, such as one whose height comes from DNL or whose identifiers are `R`, `G` and `B`, and can size the read before the first row. For DCTDecode alone, a read of every row charges `encoded + coefficientBytes × scans + rowBytes × height` processed bytes, where `encoded` is the byte length of the stream data as read, bytes after the EOI marker included, not the `Length` entry, which can be indirect or corrected; the first row charges all of it up to the end of its MCU row, and each later MCU row charges its own rows when its first row is read. After other filters, the call charges their input and output, and the rows charge `coefficientBytes × scans` and their own output.

The call resolves the stream, its filters, its geometry and the decode parameters its filters read, and checks the options, those decode parameters and every row size, so each of those refusals is thrown by the call rather than by the first row. The decode itself runs as the generator is read.

`onIndirectRead(reference, read)` works as it does for the [decoded read](#decoded-read), and the call makes every follow it reports before it returns: `F`, then `Filter` and its items, then `DecodeParms` and its items (7.3.8.2, Table 5), then `Width`, `Height`, `ImageMask` and `BitsPerComponent`, then, unless `ImageMask` is true, `ColorSpace` and what counting its components reads (8.9.5.1, Table 89): the family name, an ICCBased stream and its `N`, a DeviceN names array or an Indexed `hival`, but not a `Range` or a Lab dictionary, which bound the components' values and not their count. Then come the decoder values of every filter (7.4.4.3, Table 8, the Crypt filter's `Name`, 7.4.10, Table 14, and DCTDecode's `ColorTransform`, 7.4.8, Table 13). A reference that appears several times is reported each time it is followed, and each `read()` returns the object its own follow resolves, so two references to one object can give two equal objects, as when the document keeps no parsed object. Reading the rows follows nothing more and reports nothing, so a throw from the callback refuses the call. From a `RandomAccessSource`, the data `read()` gives of a stream across pages, such as an ICCBased profile, is read into new arrays without charging that copy, as for the decoded read, and a first call after the call returns reads it in an operation of its own, as `read` of the document does.

| Condition                                                                                                                                                      | Error                     | Reason                   |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------- | ------------------------ |
| An image row, or a predictor's row, past `maxRowBytes`                                                                                                         | `ResourceLimitError`      | `max-row-bytes`          |
| A predictor's row longer than the image row, unless `predictorRows` is `'any'`                                                                                 | `ResourceLimitError`      | `predictor-row-bytes`    |
| More than 32 filters that decode                                                                                                                               | `ResourceLimitError`      | `render-filter-stages`   |
| JPXDecode, JBIG2Decode, CCITTFaxDecode, DCTDecode before another filter, or a filter this library does not implement                                           | `UnsupportedFeatureError` | `stream-filter`          |
| A Predictor that Table 10 does not define                                                                                                                      | `UnsupportedFeatureError` | `stream-filter`          |
| A Crypt filter that needs decryption                                                                                                                           | `UnsupportedFeatureError` | `crypt-filter`           |
| A decode parameter that is not an integer, predictor parameters outside Table 8, a Crypt filter after the first or a Crypt Name that is not a name             | `ParseError`              | `stream-filter`          |
| A DCTDecode ColorTransform other than 0 or 1                                                                                                                   | `ParseError`              | `stream-filter`          |
| A Width, Height, BitsPerComponent or ColorSpace with no row size                                                                                               | `ParseError`              | `image-invalid`          |
| A DCTDecode image whose BitsPerComponent is not 8, or whose frame's component count is not the colour space's                                                  | `ParseError`              | `image-invalid`          |
| A JPEG frame whose coefficients pass `maxCoefficientBytes`                                                                                                     | `ResourceLimitError`      | `max-coefficient-bytes`  |
| A JPEG of more scans than `maxScans`                                                                                                                           | `ResourceLimitError`      | `max-scans`              |
| A JPEG whose headers or scans take more steps than `decodeJpeg`'s default `maxDecodeSteps`                                                                     | `ResourceLimitError`      | `max-decode-steps`       |
| Options that are not an object, or an invalid `maxRowBytes`, `maxProcessedBytes`, `maxFilterOutputBytes`, `maxCoefficientBytes`, `maxScans` or `predictorRows` | `InvalidArgumentError`    | `stream-options`         |
| An `onIndirectRead` that is not a function                                                                                                                     | `InvalidArgumentError`    | `stream-options`         |
| An `onWarning` that is not a function                                                                                                                          | `InvalidArgumentError`    | `stream-options`         |
| An `onIndirectRead` that returned a thenable, an iterator or an async iterable                                                                                 | `InvalidArgumentError`    | `read-observer-callback` |

`maxRowBytes` defaults to 4 MiB and bounds the image row and each predictor's row, without a PNG row's tag byte. With it and the limit of 32 filters, what the read holds at once is bounded: at most 288.25 KiB for each filter and 128 KiB for each predictor, besides each predictor's rows and the row being cut. A PNG predictor keeps two rows, its tagged row of up to `maxRowBytes` + 1 bytes and the row above, and TIFF Predictor 2 keeps one, so a chain of 32 FlateDecode filters with PNG predictors can hold about 64 times `maxRowBytes` in rows, 256 MiB at the default; lower `maxRowBytes` to bound that for untrusted files. A converted image adds its encoded data, which the read generates whole when the first row is read and holds until it ends. A row within `maxRowBytes` that the engine cannot allocate throws `ResourceLimitError` with reason `allocation-failed` from the step that reads it, which `mustPropagate` lets through.

`maxFilterOutputBytes` bounds what the filters and predictors produce, summed across every row the generator reads, inside a budget's entry or not, and has no default. A filter's output can far exceed the rows: ASCIIHexDecode ignores white space (7.4.2), so a FlateDecode filter before it can inflate a few hundred kilobytes into gigabytes of spaces that yield no row. The sum counts what the decoded read counts in `filterOutputBytes`, each filter's output and each predictor's, its row tags included, and neither the encoded data nor the copy of data that no filter decodes. Each chunk of up to 64 KiB is counted once it is decoded, and a chunk that passes the limit throws `ResourceLimitError` with reason `max-filter-output-bytes`, or `max-processed-bytes` when the read's processed bytes have the same bytes left or fewer; in the step after the last row that `onWarning` asks for, it ends the read without error instead. Since the read decodes no chunk past the one that holds the last row and that step, it counts less than the decoded read for data that runs past Height rows, and can read such an image under a limit the decoded read refuses.

When the data ends before Height rows, the generator yields every whole row and then throws `ParseError` with reason `image-truncated`, whose `offset` is the length of the decoded data after every filter and predictor. A filter's own error for damaged data, such as a deflate stream cut short, `ParseError` with reason `stream-data` at the offset the decoded read reports, is thrown once the rows before the damage are yielded, as the decoded read would throw it, unless every row came before it. So that an earlier filter's error takes precedence, as in the decoded read, a filter that ends or fails reads on through the output of the filters before it, but only while each of those outputs is within `maxDecodedBytes`, with a tag for each row before a PNG predictor, the limit past which the decoded read refuses it with `max-decoded-bytes`. Once one passes it, the read throws the error of the filter that read on, or ends without one after that filter's end of data, having decoded at most a chunk of 64 KiB more of each earlier filter's output, however much a filter between them reads without output. The rows yielded before then stand, so the read can yield rows the decoded read refuses, such as the bytes of a final ASCII85Decode group whose filter reads on past the limit. The read stops at the last row and reads no further chunk, so a missing Flate trailer, bytes after the data or a damaged row past Height do not fail it. With `onWarning`, once the last row of an image whose filters include FlateDecode is yielded, the generator takes one step more when it is asked for the row after it, as a `for…of` loop asks, so that each FlateDecode filter can reach its Adler-32 trailer, which a decompressor checks (RFC 1950, 2.2 and 2.3). The step decodes what each filter has left while the filters and predictors produce at most 64 KiB more, counted as `maxFilterOutputBytes` counts them, and ends at the chunk that would pass that bound. Nothing the step meets is thrown, whether a limit, a `shouldStop` stop or damage such as a deflate stream cut before its end, since every row came first. A failure of the engine or of the document's source, such as `allocation-failed` or `source-read-failed`, is still thrown. A read without `onWarning`, one of an image with no FlateDecode filter, whose other filters give no warning, or one that stops at the last row, such as one that calls `next()` Height times and then `return()`, takes no step.

`onWarning(warning)` receives the FlateDecode trailer warnings the decoded read gives for the same data, `flate-truncated-trailer`, `flate-checksum-mismatch` and `flate-trailing-data`, in the decoded read's order, once every filter has reached its end within the step. The generator calls it synchronously in the call that ends it, after the last row, so a warning a filter finds before the last row is held until the filters after it end too. Data whose filters do not all end within the step, such as decoded data that runs on past Height rows by more than 64 KiB, reports none, and neither does a step that a limit, a stop or damage ends. A throw from `onWarning` ends the read and propagates unchanged.

Each step of the generator runs under budgets of the document's limits that the read keeps for itself across its steps, with `maxProcessedBytes` from the options when it is lower than the document's, and a step run inside an entry of a budget from `createBudget` on the document charges that budget as well, so a job's budget bounds the rows it reads, while a read left unfinished holds no operation open. A step run while a call on the document capped by its `maxProcessedBytes` option runs, such as from a `walkPaints` callback, counts against that cap as well. Rows read outside any entry and any capped call charge only the read's own budgets, wherever the generator was made, and once the budget has run out, a row read inside its entry is refused before it decodes anything. When a filter in the chain decodes, the read is charged the encoded data and every byte of each chunk of up to 64 KiB that a filter or predictor decodes, and no chunk past the one that holds the last row is decoded but those of the step after it that `onWarning` asks for, so a read of every row is charged what `decodeStream` charges when the decoded data ends in that chunk and less when it runs past the step. With no filter or the Identity crypt filter alone, nothing decodes, and a read is charged the encoded data once, bytes past the last row included, where `decodeStream` is also charged a copy of the data whenever it makes one. A converted image generates its data when the first row is read. Through DCTDecode, the call is charged the decode of the filters before it, as `decodeStream` charges it, which `maxProcessedBytes` and `maxFilterOutputBytes` bound on their own, and the read is charged the encoded data when no filter precedes DCTDecode, the coefficient bytes of each scan of a frame that keeps them before its first row, and each MCU row's output before that row is decoded; the JPEG's own output does not count toward `maxFilterOutputBytes`. With `onWarning`, the FlateDecode trailer warnings of the filters before DCTDecode are given in the call that ends the generator once the last row is yielded, with no step.

A damaged or amplifying image costs charged work and adds nothing to what the read holds, the buffers and rows bounded above. A filter's output can far exceed the rows, and `maxFilterOutputBytes` has no default derived from the image's geometry, since ASCIIHexDecode and ASCII85Decode ignore white space (7.4.2, 7.4.3), so conforming data padded with it has no size the rows fix (CWE-409). A filter or predictor that ends or fails, such as a PNG predictor that refuses a row's tag, reads on through the output of each filter before it up to the bound given above, about `maxDecodedBytes` of each, and the step after the last row that `onWarning` asks for is charged at most 65,536 more bytes of output, summed across the filters and predictors, and decodes at most one more chunk of up to 64 KiB that the bound refuses and that is not charged. The read is charged each chunk as it is decoded, so `shouldStop` is asked as that work goes on, as for any other call. What bounds the work is `maxProcessedBytes`, which defaults to 1 GiB or 64 times the file's length, whichever is larger, 256 GiB for a 4 GiB file, and which each generator keeps for itself across its rows. A caller lowers it in the load options, which bounds every call on the document, in the options of the `imageRows` call, which bounds that read only, or in the options of `createBudget`, which bounds the rows read inside the budget's entries together with every other call made there, while a row read outside any entry charges the budget nothing. `maxFilterOutputBytes` bounds what the filters and predictors of one read produce, the reading on and the step included. Either refuses a row of an intact image when the chunk that holds the row passes it, and `maxProcessedBytes` counts the encoded data as well, so a limit set to bound damaged data also refuses large intact images; past the last row, a limit ends the step without an error, as described above. The sum counts each filter's output and each predictor's, so an image behind FlateDecode with a PNG predictor counts its samples twice and a tag byte for each row.
