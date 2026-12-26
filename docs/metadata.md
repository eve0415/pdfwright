# Metadata

This page covers reading metadata with `readMetadata` and `readXmp`, how Info and other text strings are decoded, writing it with `setMetadata`, and `createDocument({ info })`.

## Reading metadata

### What `readMetadata` reports

`readMetadata(document)` reports:

- the document information dictionary
- the catalog's XMP packet
- one row per key mapped by XMP Specification Part 3, Table 20 (Title, Author, Subject, Keywords, Creator, Producer, CreationDate, ModDate, Trapped), with both values and their `agreement` (`agree`, `differ`, `indeterminate`, `info-only`, `xmp-only` or `absent`)
- the side ISO 32000-1:2008, 14.3.2 makes authoritative (`xmp`, `info` or `indeterminate`)
- the metadata streams other objects carry
- the orphaned metadata streams nothing reachable references
- how many `<?xpacket begin=` headers a byte scan of the file finds in each place, including earlier revisions

`readMetadata` never throws for damaged metadata. What cannot be read is a finding.

### XMP limits

XMP reading accepts `readMetadata(document, { maxXmpTokens })`, and metadata edits accept the same option in `setMetadata(document, input, { maxXmpTokens })`.

The default is 160,000 XML tokens per packet, in addition to fixed limits of 64 nested elements and 256 attributes per element.

Packets past the cap are reported as unreadable with reason `too-many-tokens`. `setMetadata` refuses to discard one unless `unreadableXmp: 'replace'` is supplied.

Reading a packet also counts against `maxProcessedBytes`: its bytes, and a fixed charge for each token, attribute and element, made before each is read. A packet that passes the operation's budget throws `ResourceLimitError` with reason `max-processed-bytes` rather than being reported as unreadable.

### Scopes

`readMetadata(document, { scope })` chooses how much of the file it reads.

The default, `'all'`, reads everything above, which means parsing every object reachable from the trailer, every object in use and the whole file.

`'catalog'` reads the document information dictionary and the catalog's XMP packet and maps them, resolving only:

- the trailer's Info and Root entries
- the objects Info's values name, with what parsing them needs, such as a stream value's indirect Length
- the catalog's Version and Metadata entries
- the metadata stream's Length, Filter and DecodeParms and the objects they name
- each object stream that holds one of these, with its own Filter and DecodeParms and the objects they name

A stream among these whose Length is wrong is recovered by finding its endstream keyword in the loaded document's index of them. The index reads backward from the end of the file for the last keyword once, and forward from the stream's data to the keyword that decides it, reusing blocks already kept in the document's index. As in every read, the bytes it reads in either direction count against `maxProcessedBytes`.

So the cost of a `'catalog'` read grows with those objects, the object streams that hold them and, when a Length is wrong, the length of the file, but not with the file's other objects.

With `'catalog'`, `packets` is the string `'not-read'` rather than empty lists:

- In TypeScript, `packets.orphans` and `packets?.orphans` do not compile until the string is ruled out.
- Untyped JavaScript reads `undefined` from it, so `packets?.orphans ?? []` there turns not-read into an empty list.

With `'catalog'`, the `orphan-metadata` and `superseded-packets` findings, which only the walk and the scan report, are absent, so `findings` alone does not tell the scopes apart.

## Reading one XMP packet

### Results

`readXmp(bytes, { maxXmpTokens, maxXmpBytes })` reads one XMP packet from its bytes, in UTF-8, UTF-16 or UTF-32.

It returns `{ ok: true, packet }` with its wrapper, subject, top-level properties (each with its span in `bytes`) and findings, or `{ ok: false, reason }` when the bytes are not an XMP packet, with reasons such as `doctype`, `not-well-formed`, `undecodable` or `not-xmp`.

It refuses a DOCTYPE and every entity but the five XML predefines, so no input expands.

It reads the first packet only, up to its `<?xpacket end=` trailer. Anything after the trailer other than XML white space or NUL bytes, such as a second packet or a bare `x:xmpmeta` element, is not read and is reported as an `extra-xmp-packet` finding, here and in `readMetadata`, whose detail names the byte offset in the packet where it starts. A packet without a trailer is read to its end as XML, so a second element or text other than white space after its root element is refused as `not-well-formed`, and a character XML does not allow there, such as a NUL byte or a form feed, as `invalid-character`.

Each property's value is simple text, a URI, an array whose items are values of any kind, or a structure whose fields, each with its namespace and local name, are values of any kind in document order. Text and a structure carry the `xml:lang` in effect for them. A structure is read in each form XMP Part 1 7.6 allows: a nested `rdf:Description`, `rdf:parseType="Resource"`, and fields written as attributes. Only top-level properties carry spans. A qualified value (XMP Part 1 7.8), such as an element with an `rdf:value` child or an `rdf:li` with an attribute other than `xml:lang` and text, is `{ kind: 'opaque' }`, and so is an array or structure that holds one.

`readMetadata` compares only simple text and arrays of simple text with Info, and `setMetadata` keeps a managed property in any other form as written, with the `opaque-property-kept` finding, when the input leaves its key out and the packet holds the property once.

### Thumbnails

Illustrator's `xmp:Thumbnails` reads as an `Alt` of structures whose `xmpGImg:image` field is the base64 JPEG with a line feed after every 76 characters, which a base64 decoder that skips white space reads.

The library has no thumbnail helper; each thumbnail as `{ format, width, height, bytes }` comes from the properties in four steps:

1. Find the top-level property whose namespace is `http://ns.adobe.com/xap/1.0/` and whose local name is `Thumbnails`. Its value has `kind: 'array'` and `type: 'Alt'`.
2. For each item with `kind: 'struct'`, take the fields in the namespace `http://ns.adobe.com/xap/1.0/g/img/` with the local names `format`, `width`, `height` and `image`, each a value with `kind: 'text'` (XMP Part 2, the Thumbnail structure of the XMP Basic schema).
3. Parse `width` and `height` as integers, and skip an item whose fields are missing, not text, or not positive integers.
4. Decode `image` as base64. `atob` skips the line feeds in every supported runtime and returns one character per byte, which `Uint8Array.from(text, character => character.charCodeAt(0))` turns into bytes; `Uint8Array.fromBase64` (ECMAScript 2026) does both at once where the runtime has it. Both throw on text that is not base64.

The decoded bytes are at most three quarters of the packet's length, which `maxXmpBytes` bounds.

### Duplicate properties

A `duplicate-property` finding, here and in `readMetadata`, is reported once for each namespace and local name that occurs more than once.

Its detail shows the two joined and cut to 256 UTF-16 code units, so at the default token limit a packet yields at most 80,000 such findings of at most 279 code units each.

### Limits and errors

Before decoding anything, `readXmp` throws `ResourceLimitError` with reason `max-xmp-bytes` for more than `maxXmpBytes` bytes. `maxXmpBytes` is 16 MiB by default and at most 536,870,888, the longest string every supported runtime can hold.

Past a token, nesting or attribute limit it throws `ResourceLimitError`, refusing the token, level or attribute past the limit before reading it:

| Limit                                   | Value              | Reason           |
| --------------------------------------- | ------------------ | ---------------- |
| XML tokens                              | 160,000 by default | `max-xmp-tokens` |
| Nested elements with start and end tags | 64                 | `xmp-depth`      |
| Attributes on one element               | 256                | `xmp-attributes` |

A `maxXmpTokens` that is not a positive safe integer or a `maxXmpBytes` outside its range throws `InvalidArgumentError`.

## How Info text strings are decoded

An Info text string is decoded by the bytes that open it, and its `encoding` says which decoding was used:

| Decoding       | When                                                                                                                                                              | `encoding` |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------- |
| UTF-16BE       | After the bytes `FE FF`                                                                                                                                           | `utf-16be` |
| UTF-8          | After `EF BB BF` in a PDF 2.0 file, whose header or catalog `Version` is 2.0 and whose header `writeGtsPdfxOutputIntent` has not lowered to 1.6 for the next save | `utf8`     |
| PDFDocEncoding | Otherwise, so that in an earlier file those three bytes read as `ï»¿`                                                                                             | `pdfdoc`   |

Language escapes are removed and listed in `languages`, and `replaced` counts the undecodable bytes or code units read as U+FFFD.

`readTextString(document, bytes)` decodes the bytes of any text string of a loaded document the same way, and returns the `TextString` that `readMetadata` and `extractText` report for the same bytes.
It reads the document's version only for bytes that start with `EF BB BF`: a catalog `Version` that cannot be read counts as absent, a limit that refuses the read throws its `ResourceLimitError`, and other bytes charge nothing.
Bytes that are not a `Uint8Array` throw `InvalidArgumentError`.

`checkPdfX4` and `writeGtsPdfxOutputIntent` read output intent text the same way. When `writeGtsPdfxOutputIntent` lowers a PDF 2.0 file for PDF/X, it [rewrites the text stored as UTF-8](colour-and-pdfx.md#pdf-version), so that it reads the same afterwards.

## Writing metadata with `setMetadata`

`setMetadata(document, input)` writes Info and the document's XMP packet from one input, so that they agree.

### Keys and dates

- A key left out keeps the document's value, taken from the authoritative side where the two disagree and from Info where neither is.
- `null`, or an empty string for a text key, removes the key's value.
- `modificationDate` is required and sets ModDate, `xmp:ModifyDate` and `xmp:MetadataDate`, which are never read from a clock.
- Trapped `Unknown` has no XMP form, since `pdf:Trapped` is Boolean.

### Replacing the packet

When the catalog's metadata stream can be read and no other object shares it, the packet replaces it in place:

- Every managed and legacy property is removed wherever it occurs.
- One `rdf:Description` holding the managed values is inserted before the `rdf:RDF` end tag.
- The rest of the packet is kept apart from the white space before each removed property.
- When a `<?xpacket begin=` header follows the trailer, everything after the trailer is dropped, so that the stream holds one packet; otherwise data after the trailer is kept as written.

Dates are written to each side at its own precision.

### Repeating an edit

When the packet is replaced in place, an `rdf:Description` whose properties were all removed, and that holds nothing else such as a comment, an `rdf:ID` or an `xml:id`, is removed with the white space after it, so that repeating an edit before a save writes what one edit writes.

In a packet whose descriptions name different subjects, the one that names the subject the managed values take stays when removing it would leave another subject first.

A property kept as it is because the input leaves its key out, and that the earlier edit wrote, keeps that edit's `rdf:Description` too, so the repeated edit adds another one.

### Values the input leaves out

When the packet is replaced in place, for a key the input leaves out, these are left as they are:

- a property that occurs once and agrees with the resolved value
- a property in a form the mapping does not read, such as a qualified value
- a date or Trapped value in the packet that cannot be parsed

An Info value of the wrong type or a date that does not parse is kept unless the packet or the input gives the key a value.

Info text can hold characters that XML 1.0 cannot carry, such as U+0000. It is compared with the packet without them. When a packet property that occurs once agrees with that text, the property is left as it is, and when Info is taken, the packet gets that text. Either way Info is written without those characters, with the `info-characters-dropped` finding. Text that holds nothing else gives no value, so the packet's value is taken, or the key is removed when the packet has none.

### Legacy duplicates and orphans

- Legacy duplicates such as `pdf:Author` are removed (`removedLegacy`). With `pdfxVersion`, so are `pdfx:GTS_PDFXVersion` and `pdfx:GTS_PDFXConformance`, which would name an earlier PDF/X version.
- Orphaned metadata streams are deleted (`deletedOrphans`).

### Document and instance IDs

`xmpMM:DocumentID` is kept, or derived from the first file identifier when the packet has none. `documentId: { value }` writes the given value in place of either, and a document with neither throws `ValidationError` `document-id-required`.

Pass `instanceId` to set `xmpMM:InstanceID`. Otherwise it is derived when the document is saved from the DocumentID, the metadata date, the previous InstanceID and the objects the save writes as changed, added or deleted.

### Revisions and signed documents

With the default `revisions: 'remove'`, the next save must rewrite the file, so that it holds exactly one document packet, and `save({ mode: 'incremental' })` throws `InvalidArgumentError` `metadata-history`.

A rewrite moves the bytes signatures cover, so a document with any of these is refused with `ValidationError` `signed-document`:

- a populated signature field
- AcroForm `SigFlags` that sets SignaturesExist (bit 1) or AppendOnly (bit 2) or cannot be read as an unsigned 32-bit integer (a negative value included)
- a catalog `Perms` dictionary

`revisions: 'keep'` allows an incremental update and reports `saveMode: 'incremental-required'` for a signed document. A later full save throws `InvalidArgumentError` `signed-document` unless `save({ invalidateSignatures: true })` explicitly permits invalidation.

With `revisions: 'keep'`, `supersededPackets` counts the packets an incremental update leaves in earlier revisions.

### Errors

- A packet that cannot be read throws `ValidationError` `xmp-unreadable` unless `unreadableXmp: 'replace'`.
- A value of the input that XML 1.0 cannot carry throws `ValidationError` `xmp-unrepresentable`.
- A text value holding U+001B throws `InvalidArgumentError` instead, here and wherever the library writes a text string, since that character opens a language escape and no text string can hold it.

Everything is validated before anything changes.

## The returned `MetadataChange`

The returned `MetadataChange` lists the values the edit discarded (`reconciled`).

Its `findings` say what else a caller may need to know:

- a direct Info dictionary made indirect (`info-not-indirect`)
- a packet re-encoded as UTF-8 (`xmp-transcoded`)
- characters dropped from stored Info text (`info-characters-dropped`)
- with `pdfxVersion`, an Info `GTS_PDFXConformance` removed (`info-conformance-removed`)
- values left as they were stored (`info-value-kept`, `xmp-value-kept`, `opaque-property-kept`)

## Cost of an edit

The edit walks every object reachable from the trailer and reads every other object in use to find orphaned metadata. Parsed objects are cached up to `parsedObjectCacheBytes`, so objects that do not fit are parsed again on each pass.

Stream bytes borrowed from the input cost the cache nothing, since the document keeps the input anyway. Segmented descriptors and any contiguous copies that readers need count against the cache budget.

An edit that replaces properties in an existing packet reads the packet, then reads the packet it writes back to check that it holds the values. When the InstanceID is derived it writes the packet once more, there and at each save, and reads that back too. A packet written new, because the document has none or `unreadableXmp: 'replace'` discards it, is not read back.

A rewrite unpacks any object stream that holds a changed object.

## Metadata for a created document

`createDocument({ info })` writes an agreeing XMP packet by default. It requires `info.modificationDate` (`ValidationError` `metadata-date-required`) and derives the DocumentID from the first file identifier unless `metadata: { documentId }` gives one.

Pass `metadata: { instanceId }` to set the InstanceID, or `metadata: { xmp: false }` to write Info without XMP.

`metadata: { packet }` writes a complete XMP packet of the caller's, for properties of a namespace of its own. Its bytes, one array or spans, are written as given, unfiltered and unchecked, and `info` beside it throws `InvalidArgumentError`, since the two could disagree. `writeIllustratorPdf` of `@pdfwright/illustrator` takes the packet in a `metadata` option of the same shape.

## Example

[The README example](../README.md#setting-metadata) reads Info and XMP, updates both from one input, and checks that two saves of the same edited document produce identical bytes.
