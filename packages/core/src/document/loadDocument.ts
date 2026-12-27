import type { StopCheck } from '../error/workBudget.ts';
import type { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import type { PdfObject, PdfReference } from '../object/pdfObject.ts';
import type { PdfObject as PublicPdfObject, ReadonlyPdfObject as PublicReadonlyPdfObject, ReadonlyPdfObjectWithoutData } from '../object/publicObject.ts';
import type { CallbackResult } from '../operation/deferredResult.ts';
import type { OperationLimits, SourceAllowance } from '../operation/operation.ts';
import type { LoadWarning } from '../parse/loadWarning.ts';
import type { RandomAccessSource, SourcePaging } from '../parse/sourcePages.ts';
import type { ObjectStreamMode } from '../save/objectStreamWriter.ts';
import type { SaveWarning } from '../save/saveWarning.ts';
import type { SavedPdf } from '../write/savedPdf.ts';
import type { ContentContext, ContentFeatures } from './appendContent.ts';
import type { ContentBuilder } from './contentBuilder.ts';
import type { DocumentHost } from './documentHost.ts';
import type { DocumentInternals } from './documentInternals.ts';
import type { ObjectChange } from './editedObjects.ts';
import type { FormCatalogEdit } from './formRecord.ts';
import type { GroupOptions, PdfGroup } from './group.ts';
import type { IccBased, IccBasedOptions } from './iccBased.ts';
import type { ImageOptions, ImageSourceOptions, PdfImage } from './image.ts';
import type { ImageRows, ImageRowsOptions } from './imageRows.ts';
import type { LoadedLayers } from './loadedLayers.ts';
import type { LoadedPage, ObjectResolver } from './loadedPage.ts';
import type { DecodedStream, DecodeStreamOptions, EncodedStream } from './loadedStreams.ts';
import type { ObjectStore } from './objectStore.ts';
import type { PageEntry } from './pageTree.ts';
import type { DocumentStructure, LoadPathProbe, LoadSession, ReadStructure, SaveBase } from './readStructure.ts';
import type { ResourceNumbers } from './resourceRecord.ts';
import type { Separation, SeparationOptions } from './separation.ts';
import type { PdfShading, ShadingOptions } from './shading.ts';
import type { OptionalContentGroupOptions, OptionalContentOrder, PdfOptionalContentGroup } from './writeOptionalContent.ts';

import { readPageContentStreams } from '../content/pageContent.ts';
import { GenerationMismatchError } from '../error/generationMismatchError.ts';
import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { ParseError } from '../error/parseError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { shownValue } from '../error/shownValue.ts';
import { deflateZlib } from '../flate/deflate.ts';
import { signatureProtection } from '../metadata/signatures.ts';
import { DEFAULT_FRACTION_DIGITS } from '../number/formatNumber.ts';
import { cloneDirect } from '../object/cloneObject.ts';
import { setFlateEncoded } from '../object/flateEncoded.ts';
import { cloneDictionaryShallow, parsedDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import { pdfDictionary, pdfInteger, pdfName } from '../object/pdfObject.ts';
import { inMemory } from '../object/publicObject.ts';
import { chargeSourceCopy } from '../object/streamBytes.ts';
import { HeldBytes } from '../operation/heldBytes.ts';
import {
  chargeSourceRead,
  currentMeter,
  defaultMaxImageBytes,
  defaultMaxProcessedBytes,
  isStopCallback,
  mustPropagate,
  observeCalls,
  operationSpent,
  readInSteps,
  registerSourceOwner,
  stopCheck,
  withOperation,
} from '../operation/operation.ts';
import { ByteSource } from '../parse/byteSource.ts';
import { EndstreamIndex } from '../parse/endstreamIndex.ts';
import { DEFAULT_MAX_TOKEN_BYTES } from '../parse/lexer.ts';
import { HeldWarnings } from '../parse/loadWarning.ts';
import { DEFAULT_MAX_OBJECT_VALUES } from '../parse/parseObject.ts';
import { isOfferedSource } from '../parse/sourcePages.ts';
import { fullRewrite } from '../save/fullRewrite.ts';
import { incrementalSave, refuseObjectNumber } from '../save/incrementalSave.ts';
import { readObjectStreamMode } from '../save/objectStreamWriter.ts';
import { chargeProducedImages, numberStreams } from '../save/producedStream.ts';
import { MAX_TABLE_GENERATION } from '../save/xrefWriter.ts';
import { holdLoad } from '../xref/loadHeld.ts';
import { locateHeader } from '../xref/locate.ts';
import { COMPRESSED, FREE, IN_FILE } from '../xref/objectIndex.ts';
import { defaultMaxRecoveredObjects } from '../xref/recover.ts';

import { materializeFonts } from './appendContent.ts';
import { isolationOf } from './contentScope.ts';
import { createDocumentHandles } from './documentHandles.ts';
import { internalsOf, registerInternals } from './documentInternals.ts';
import { documentVersion } from './documentVersion.ts';
import { dropAdded } from './dropAdded.ts';
import { EditedObjects } from './editedObjects.ts';
import { registerFontHost, undoUnitsOnFailure } from './fontRecord.ts';
import { registerFormRecords } from './formRecord.ts';
import { imageRowsHeld, imageRowsMaxProcessedBytes, openImageRows } from './imageRows.ts';
import { createdGroupVersion, listCreatedGroup, orderAwaits, orderLoadedGroups, separatedGroup } from './loadedLayers.ts';
import { createInheritedCache, createLoadedPage, inherited, isBoxName } from './loadedPage.ts';
import { readDecodedStream, readEncodedStream } from './loadedStreams.ts';
import { LoadLog } from './loadLog.ts';
import { defaultMaxPinnedObjectStreamBytes } from './objectStore.ts';
import { enumeratePages } from './pageTree.ts';
import { readFromChain, reconstruct, versionNumber } from './readStructure.ts';
import { ResourceSharing } from './resourceSharing.ts';
import { validateSavedPageBoxes } from './savedPageBoxes.ts';
import { optionalContentGroupObject, optionalContentGroupState, optionalContentOrderRecord } from './writeOptionalContent.ts';

/** Controls parsing and recovery. Malformed input raises ParseError and limits raise ResourceLimitError. ISO 32000-1:2008, 7.5 and 7.7 define the structures. */
export interface LoadOptions {
  /** Largest decoded size of one stream, in bytes; default 16 MiB. */
  maxDecodedBytes?: number;
  /**
   * Deepest nesting of arrays and dictionaries; default 256. Reading an object honours a larger value, keeping the arrays and dictionaries past 256 levels on an explicit stack. `maxObjectValues` also bounds how deep one object can nest.
   * `convertToCmyk` caps operand nesting at 256 levels when it rewrites content. It uses the document's `maxNesting` when it reads a Type 3 `d1` glyph procedure for its shape.
   * The cross-reference stream probe accepts up to 64 levels, including the stream dictionary itself. A full save writes trailer values into that dictionary, so reloading a full save with a trailer value nested 64 levels or more requires reconstruction. A successful reconstruction reports `xref-reconstructed`.
   * Some operations still walk a value one call per level and can exhaust the runtime's call stack with a `RangeError` on values nested thousands of levels deep. These include `compareDocuments` on content operands, `placePage` with an optional content selection, `save` when an object holding such a value has changed or a page box nests that deep, and computing value digests during reconstruction.
   */
  maxNesting?: number;
  /** Most page tree levels from the root through a page; default 256. */
  maxPageTreeDepth?: number;
  /** Most values and dictionary keys in one indirect object, object-stream member or trailer, including the root value; default 100,000. */
  maxObjectValues?: number;
  /** Most source bytes in one file-syntax name, number or keyword, including the slash and escapes in a name; default 65,536. */
  maxTokenBytes?: number;
  /**
   * Most decoded bytes of the literal strings, hexadecimal strings and names that one parse of file syntax allocates: an indirect object, an object-stream member, a trailer, a cross-reference stream dictionary, a parse made by the reconstruction of a damaged file, or a page's boxes read again at save. Counted as the bytes the values hold rather than their source bytes, which an octal escape makes up to four times as long and hexadecimal digits twice, and a name at its decoded length whether or not the document's table of shared names already holds it; each is checked before it is allocated. Stream data is not counted, and content streams are bounded by `maxDecodedBytes` instead.
   * Unbounded by default and when `Infinity`, the value `limits` reports for an unbounded parse. Past it, ResourceLimitError with reason `max-object-bytes`, which fails the load when the trailer or the page tree passes it, and the read of an object that passes it later; a value other than a non-negative safe integer or `Infinity` throws InvalidArgumentError.
   */
  maxObjectBytes?: number;
  /** Most members one object stream may declare; default 100,000. */
  maxObjectStreamMembers?: number;
  /**
   * Most bytes one operation may process, counting every stream's raw bytes and the bytes each of its filters produces (failed decodes included), plus 128 per value or dictionary key, 1 per byte of file syntax parsed and 1 per byte read finding where a stream whose Length does not hold ends, a search that reads each block of the file at most once for keywords and once for white space however many streams and calls need it, 1 per byte searched for the header past the first 1,024 bytes, for `startxref` before the last 4,096 and, in a reconstruction, for objects and trailers, and the clip tests of `extractText` by the paths and edges they visit. Stream copies count by byte length, and segmented data costs 128 bytes per wrapper plus 256 per span. The default is 1 GiB or 64 times the file's length, whichever is larger.
   * Each call that reads the document, such as `get`, a page method, `save`, `convertToCmyk` or `compareDocuments`, is one operation; each read of a streamed save is its own operation. Loading is one operation too, under `maxLoadProcessedBytes`. `createBudget` makes a budget that charges several calls to one allowance no larger than this. Past it, ResourceLimitError with reason `max-processed-bytes`.
   */
  maxProcessedBytes?: number;
  /** Most bytes loading may process, counted as `maxProcessedBytes` counts them, a reconstruction of a damaged file's index included. It may be smaller or larger than `maxProcessedBytes`, which still bounds every later call and budget; default `maxProcessedBytes`. Past it, ResourceLimitError with reason `max-processed-bytes`. */
  maxLoadProcessedBytes?: number;
  /**
   * Most decoded image bytes that colour conversion and `renderPage` may read in one operation, each image counted once at its declared size (rows times row bytes) before any of it is decoded, however many times the operation reads its rows; default 4 GiB or 64 times the file's length, whichever is larger.
   * Soft masks and inline images count as images; an image converted again in another call or another read of a streamed save counts again, and so does one `renderPage` draws again after the parsed-object cache dropped it. Past it, ResourceLimitError with reason `max-image-bytes`.
   */
  maxImageBytes?: number;
  /**
   * Approximate memory budget, in bytes, of each of two caches kept between reads: parsed objects with any joined stream data, and decoded object streams that left those read last; default 8 MiB. Up to four object streams read last stay decoded outside both, within `maxPinnedObjectStreamBytes`; 0 turns both caches off. Borrowed input buffers are free, as is stream data within one page of a RandomAccessSource. Segmented data costs 128 bytes per wrapper plus 256 per span.
   * A parsed object that alone costs more is not cached and leaves the cached ones in place: it is held for the rest of the operation that read it, until that operation reads another such object, which under a `createBudget` budget lasts as long as the budget is held, in the bytes of a streamed save as long as that read is, and in the rows `imageRows` returns as long as that read is when they are pulled outside a budget or within one entry of one.
   * A parsed object counts 40 bytes for each byte of its syntax, a stream's dictionary alone, plus 128, and a stream also the length of any data the cache holds a copy of, or the segmented-data cost above. Colour spaces, patterns, shadings and XObjects a page selects are read through this cache at each selection, so once those a page selects in turn cost more than it, beside the rest of what the call reads, every selection parses its resource again and is charged as a parse toward `maxProcessedBytes`, which refuses such a page once it is spent (CWE-400): 4,000 image XObjects of 98-byte dictionaries, about 15.4 MiB at that count, selected in turn by about 1 MB of content were charged 214,058,847 processed bytes by `walkPaints` at 1 MiB and 10,648,202 at 16.5 MiB. A caller who expects such pages raises this above what the resources they cycle through cost, and for `renderPage` keeps `keptStateScaleBytes` high enough for the graphics states they select, while `walkPaints`, `extractText`, `listColorants` and `listFonts` keep 4,096 states whatever their options and read those past that count through this cache; docs/rendering.md (Memory) gives the figures to size it from.
   */
  parsedObjectCacheBytes?: number;
  /**
   * Approximate memory budget, in bytes, of the decoded object streams kept between reads outside `parsedObjectCacheBytes`: up to four of those read last, counted as the cache of decoded object streams counts them, at 320 bytes each, plus their decoded bytes unless those are a view of the file, plus 64 per member. Those read least recently leave the four while together they cost more, for the cache of decoded object streams. A stream that alone costs more is not kept among them and leaves them in place: it is offered to the cache of decoded object streams and held for the rest of the operation that read it, which under a `createBudget` budget lasts as long as the budget is held, in the bytes of a streamed save as long as that read is, and in the rows `imageRows` returns as long as that read is when they are pulled outside a budget or within one entry of one; 0 pins no stream, and each decoded stream is offered to the cache of decoded object streams, which keeps it between operations when it fits `parsedObjectCacheBytes`.
   * The default, four times 320 bytes plus `maxDecodedBytes` plus 64 per member of `maxObjectStreamMembers`, keeps the four read last whatever their size: about 88 MiB at the other defaults. A stream that left them and its cache is decoded again when next read, which counts toward `maxProcessedBytes` again.
   */
  maxPinnedObjectStreamBytes?: number;
  /**
   * For a RandomAccessSource, the bytes of each page the source is read in, a safe integer of at least 4,096; default 1 MiB. The document reads and charges the source as it would the same file given as an array of segments of this many bytes, so this value changes what `maxProcessedBytes` counts for it, except that `read` and `encodedStream` charge the copy they make of stream data across pages by its length before reading it, where segments lend views for free.
   * Ignored, and not checked, for a Uint8Array or an array of them. An invalid value throws InvalidArgumentError with reason `source-paging`.
   */
  sourcePageBytes?: number;
  /**
   * For a RandomAccessSource, the most bytes of its pages kept between reads, the page used least recently dropped first; a safe integer of at least twice `sourcePageBytes`, default 16 MiB. What `maxProcessedBytes` counts does not depend on it, but the bytes the document asks the source's read for, which `maxSourceReadBytes` counts, grow as it shrinks, since each page it has dropped is read again.
   * Ignored, and not checked, for a Uint8Array or an array of them. An invalid value throws InvalidArgumentError with reason `source-paging`.
   */
  sourceCacheBytes?: number;
  /**
   * For a RandomAccessSource, the most bytes one operation may ask the source's `read` for, each page counted by its length every time it is read, a page the cache dropped and read again included, and each range read whole by its length; loading is one operation too. A read of this source made by an operation on another document, such as a save or render of a target holding stream data copied from this document with streamData 'view', also counts against it, as an allowance of its own for each such operation. Unbounded by default and when `Infinity`, the value `limits` reports for an unbounded allowance.
   * Unlike what `maxProcessedBytes` counts, what this counts depends on `sourceCacheBytes` and on the pages earlier calls left in the cache, so the call it refuses does too. `createBudget` makes a budget that charges several calls to one allowance no larger than this. Past it, ResourceLimitError with reason `max-source-read-bytes`, before the read's array is allocated or the source is asked.
   * Never reached for a Uint8Array or an array of them, which are not read; a value other than a non-negative safe integer or `Infinity` throws InvalidArgumentError for any input.
   */
  maxSourceReadBytes?: number;
  /**
   * The most bytes every call on the document that takes a `maxHeldBytes` option may hold at once as its holders count them, a non-negative safe integer or `Infinity`: each such call, `renderPage`, `extractText`, `walkPaints`, `listColorants`, `decodeStream`, a page's `contentStreams` and `imageRows`, which checks it when the read opens, among them, runs under the smaller of its own option and this cap, so that one value set here bounds them all (CWE-770). Unbounded by default and when `null` or `Infinity`, the value `limits` reports for an unbounded cap.
   * A bounded call made while another bounded call on the document runs, such as from a `fontProvider` callback, counts what it holds in its own bound and in the enclosing call's, so that the cap bounds what the calls hold together; what the document holds is counted once, in the outermost call. Any other value throws InvalidArgumentError naming the option.
   * It is the default of `maxLoadHeldBytes`, so that set alone it bounds loading too and the load can throw ResourceLimitError with reason `max-held-bytes`; `maxLoadHeldBytes: Infinity` leaves the load unbounded.
   */
  maxHeldBytes?: number;
  /**
   * The most bytes loading may hold at once as its holders count them, a non-negative safe integer or `Infinity`; default `maxHeldBytes`, so unbounded when neither is set, and `null` reads as absent (CWE-770). It may be smaller or larger than `maxHeldBytes`, which still bounds every later call.
   * It counts the pages a RandomAccessSource's cache keeps, the index of `endstream` keywords and the one a reconstruction keeps for its scan, at their live fill, each dropping what it keeps, least recently used first and an index all at once, before another holder is refused; the cross-reference entries of each section as they are packed, at 17 bytes an entry of the columns they fill, until the index is built from them; the cross-reference index at 16 bytes for each object number up to the highest, or at 20 for each object number with an entry where the numbering is sparse, as every later call counts it, beside 4 bytes for each entry while a sparse one is built; the rows of the copies a reconstruction finds, at 72 bytes a row of the table they fill, reserved before each growth, while the old rows are held beside the new; the warnings the load keeps, at 1,280 bytes each; and the strings of each parse in progress, at their decoded length, before each is allocated. Each is reserved before the allocation it counts.
   * Past it, ResourceLimitError with reason `max-held-bytes`, whose detail names the holder. A value other than a non-negative safe integer, `Infinity` or `null` throws InvalidArgumentError naming the option. Absent, with `maxHeldBytes` absent too, nothing is counted.
   */
  maxLoadHeldBytes?: number;
  /** A page tree whose Count disagrees with its leaves: throw ('error', the default) or use the leaves. */
  pageCountMismatch?: 'error' | 'use-leaves';
  /** A reference whose generation differs from its object's in-use entry: throw ('error', the default) or read it as null. */
  generationMismatch?: 'error' | 'null';
  /** A reconstruction that finds differing copies of one object: throw ('refuse-ambiguous', the default) or use the latest copy. */
  recovery?: 'refuse-ambiguous' | 'latest';
  /**
   * Which in-file cross-reference entries loading checks against the header "n g obj" of their object (ISO 32000-1:2008, 7.3.10 and 7.5.4): 'all' (the default) reads the header at every entry, reconstructing the file when one does not hold its object.
   * 'on-read' reads at load only the headers of the objects loading reads, which are the catalog, the page tree with each page's Resources and the first object in the file, and those of the entries for the numbers of cross-reference streams, and reconstructs the file when one of them does not hold its object, as 'all' does; an entry of offset 0 or past the end of the file is handled at load as 'all' handles it. Every other entry is checked when its object is first read, so that loading from a RandomAccessSource reads no page that holds only objects it does not read.
   * An entry found then not to hold its object throws ParseError with reason `xref-entry-offset` and the entry's offset at each read of it, and leaves `structure.status` and the warnings as they were. A save that is not full first checks every entry not yet checked, reporting none of those reads to `beforeRead`, as the check at load reports none. When one does not hold its object, 'auto' rewrites the file, which reads every object it keeps and so throws that ParseError unless the object was deleted, and 'incremental' throws InvalidArgumentError with reason `xref-entry-offset`. Any other value throws InvalidArgumentError.
   */
  headerValidation?: 'all' | 'on-read';
  /** Most readable copies of objects, top-level objects and object-stream members alike, that a reconstruction of a damaged file may find, counting an object written twice as two copies; default 1,000,000 or one per 9 bytes of the file, whichever is larger. Past it, ResourceLimitError with reason `max-recovered-objects`. Each readable copy is charged at least 72 processed bytes to `maxLoadProcessedBytes` for the row it keeps: about 170 for a top-level copy, about 160 for an object-stream member with a span of its own and about 93 for a member that shares another member's span. Measured in Node 26 on generated files, a reconstruction's peak stayed under the smaller of about 25 MiB plus 1.5 KiB for each copy and about 110 MiB plus 220 bytes for each copy, was about 45 to 80 bytes for each copy at 4,000,000, and rose by at most about 66 bytes for each further copy averaged over 1,000,000 or more, so the allowance bounds the tables too, but only at about its own size, which a caller sizes to scan its largest file. To bound the tables by memory, set `maxRecoveredObjects` to at most the memory they may take less 25 MiB, divided by 1.5 KiB, or, where it is larger, that memory less 110 MiB, divided by 220 bytes. */
  maxRecoveredObjects?: number;
  /** Whether newly added colorant names must use ASCII bytes 0x21 through 0x7E, excluding spaces. */
  colorantPolicy?: { asciiOnly?: boolean };
  /**
   * Called before the document parses an object of the source and before it decodes an object stream, from the first read of the catalog during loading through every later call, however deep in a resolution: a stream's indirect Length, Filter, DecodeParms and decoder values, the object stream that holds a member, and the reads a walk or a save makes again to check how objects are written or to copy their syntax verbatim. A member read reports the member, then the object stream's own object when it is parsed, then the object stream's decode, so a refusal at the member comes before anything of the object stream is read.
   * Reads the caches serve are not reported, so which calls report what depends on what the caches hold, as charges do. Reading an object's syntax again, to check how it is written or to copy it verbatim, is reported only when the cache does not hold its parsed object: a re-read of the syntax of an object the cache holds builds no object and is not reported, though any object-stream decode it needs is. Reading the cross-reference data and the scan that reconstructs a damaged file's index, which run before the index exists and are bounded by `maxRecoveredObjects` and `maxLoadProcessedBytes`, are not reported.
   * Throwing refuses the read: nothing of it has been parsed or decoded, and the call throws ResourceLimitError with reason `read-refused` and the thrown value as its `cause`, which every reader that tolerates damage lets through as it lets an exhausted budget through.
   * The callback must not read or change the document it observes. A read of its objects from inside the callback, served from a cache or not, throws InvalidArgumentError with reason `read-observer-reentry`, and that error leaving the callback refuses the read as any other throw does. `objectLocation`, which reads only the index, may be called. An edit is not refused, and one made while a read is in progress can leave that read inconsistent.
   * The callback is synchronous: it refuses a read by throwing before it returns. A result whose work runs when it is consumed, such as the promise of an async callback, a thenable or an iterator, would refuse nothing, so it throws InvalidArgumentError with reason `read-observer-callback` at that read, as does a value that is not a function when the document is loaded.
   */
  beforeRead?: (read: SourceRead) => void;
  /**
   * Asked whether to stop the work under way, by loading and by every later call on the document, a read of a streamed save and each step of an `imageRows` generator included: when such a call starts, each time the bytes it has charged reach another multiple of 65,536, after every 256 content operations a page executes, after every 256 blocks of a deflate stream it inflates, each time it reads a RandomAccessSource, before the read's array is allocated, each time loading or a full save has read another 65,536 bytes after the `%%EOF` marker to see whether data follows it, after every 64 KiB of cross-reference entries a full save generates, each time the reconstruction of a damaged file has walked back another 65,536 bytes from one keyword `obj` to find where its object header starts, and, while a parse of an object, a cross-reference section or a trailer at its offset in the file, not in an object stream, skips a run of white space and comments, at each 65,536 bytes of the run, counting what the parse has read toward those multiples. A call inside an entry of a budget from `createBudget` asks it too.
   * Returning true stops the call with ResourceLimitError reason `stopped`, which every reader that tolerates damage lets through, and false lets it go on; any other result, such as the promise of an async callback, stops it as true does, and a throw stops it with the thrown value as the error's `cause`. A call the callback makes itself is not stopped by it. When the callback is asked while a document is parsing an object or decoding an object stream, as it can be before a read of a RandomAccessSource, a read of that document's objects from inside the callback throws InvalidArgumentError with reason `should-stop-reentry`, whether a cache would serve it or not.
   * The library is synchronous, so the callback is the only way to stop a call from outside, and it must decide from state it can read while the call runs: a clock (`performance.now()`), or a flag another thread sets in a `SharedArrayBuffer` and the callback reads with `Atomics.load`. An `AbortSignal` that a timer or an event on the same thread aborts stays unaborted until the call returns. Cloudflare Workers advance `Date.now()` and `performance.now()` only on I/O, and a call does none, so a clock read there never passes a deadline during a call; there, `maxProcessedBytes` and `maxOperations` are what bound its time.
   * A value that is not a function throws InvalidArgumentError.
   */
  shouldStop?: () => boolean;
}

/**
 * The limits a document was loaded with: each `max` option of LoadOptions as given, or the default it took, the defaults that grow with the file's length included. A caller that wants a per-call option only to tighten a limit, such as `decodeStream`'s `maxDecodedBytes`, which may also raise it, passes the smaller of its value and the one here.
 * `maxPinnedObjectStreamBytes` bounds the decoded object streams kept between reads and is listed as a limit; the other cache and paging sizes, `parsedObjectCacheBytes`, `sourcePageBytes` and `sourceCacheBytes`, and the policies of LoadOptions are not limits and are not listed.
 */
export interface DocumentLimits {
  readonly maxDecodedBytes: number;
  readonly maxNesting: number;
  readonly maxPageTreeDepth: number;
  readonly maxObjectValues: number;
  readonly maxTokenBytes: number;
  /** `Infinity` when the option was absent, null or `Infinity`, which leaves the parse unbounded; the option accepts it back. */
  readonly maxObjectBytes: number;
  readonly maxObjectStreamMembers: number;
  readonly maxPinnedObjectStreamBytes: number;
  readonly maxProcessedBytes: number;
  readonly maxLoadProcessedBytes: number;
  readonly maxImageBytes: number;
  /** `Infinity` when the option was absent, null or `Infinity`, which leaves the allowance unbounded; the option accepts it back. */
  readonly maxSourceReadBytes: number;
  readonly maxRecoveredObjects: number;
  /** `Infinity` when the option was absent, null or `Infinity`, which leaves the cap unbounded; the option accepts it back. */
  readonly maxHeldBytes: number;
  /** `maxHeldBytes` when the option was absent or null, and `Infinity` when the load was unbounded; the option accepts it back. */
  readonly maxLoadHeldBytes: number;
}

/** A read of the source a loaded document is about to make: the parse of object `objectNumber` where the index locates it, or the decode of object stream `objectNumber`, whose object is at `offset` in the file. A read the caches serve is not made, so it is not reported. */
export type SourceRead =
  | { readonly kind: 'object'; readonly objectNumber: number; readonly location: Extract<ObjectLocation, { readonly kind: 'file' | 'object-stream' }> }
  | { readonly kind: 'object-stream'; readonly objectNumber: number; readonly offset: number };

/** Selects auto, incremental, or full save, defaulting to auto and five real fraction digits; table gaps are limited to 100,000 entries and generated cross-reference entries to ten million, with ResourceLimitError for overflow, InvalidArgumentError reason `signed-document` for a protected full rewrite, and `color-conversion` for an incremental save after colour conversion under ISO 32000-1:2008, 7.5.6–7.5.8, reason `object-number-limit` for a save that would number an object above 2,147,483,647, reason `table-offset-limit` for a save that would write a cross-reference table entry for an offset above 9,999,999,999, and reason `table-generation-limit` for an incremental save that would write one for a generation above 65,535. */
export interface SaveOptions {
  /** 'auto' (the default) appends an update to an intact file and rewrites any other, any whose edits require it or change an object whose generation the update's table cannot give, and any loaded with `headerValidation: 'on-read'` with an entry that does not hold its object; 'incremental' and 'full' choose one. Any other value throws InvalidArgumentError with reason 'invalid-save-options'. */
  mode?: 'auto' | 'incremental' | 'full';
  /** Defaults to 'preserve'. 'generate' packs eligible objects in a full rewrite, forces 'auto' to rewrite, and refuses 'incremental' with InvalidArgumentError reason 'object-streams-incremental'. A packed file whose highest object number exceeds one third of its byte length, rounded down, is written with 'preserve' and the warning 'object-streams-skipped'. */
  objectStreams?: ObjectStreamMode;
  /** Explicitly allow signature invalidation when auto mode rewrites a signed document in full, for whatever reason, or a full rewrite follows an edit that kept signed revisions. Without it such a save throws InvalidArgumentError with reason `signed-document`. */
  invalidateSignatures?: boolean;
  /** 'derive' (the default) keeps the source identifier and derives a new second string; a pair is written as given. */
  fileIdentifier?: 'derive' | [Uint8Array, Uint8Array];
  /** Fraction digits for new reals, an integer from 0 to 10, rounded with ties to even; default 5. Changed page boxes are validated as written; zero area or a changed box outside MediaBox raises ValidationError, while unchanged input boxes are preserved, with the warning `page-box-outside-media-box` for a page whose changed MediaBox leaves one outside it that lay inside. */
  fractionDigits?: number;
  /** Most entries a full rewrite's classic cross-reference table may hold for object numbers the file does not use; default 100,000. */
  maxTableGapEntries?: number;
  /** Most entries a full rewrite's cross-reference stream may hold for object numbers the file does not use; default 10,000,000. */
  maxGeneratedXrefEntries?: number;
}

const readSaveMode = (options: unknown): NonNullable<SaveOptions['mode']> => {
  const mode = typeof options === 'object' && options !== null && 'mode' in options ? options.mode : undefined;
  if (mode === undefined) {
    return 'auto';
  }
  if (mode !== 'auto' && mode !== 'incremental' && mode !== 'full') {
    throw new InvalidArgumentError("mode must be 'auto', 'incremental' or 'full'", 'invalid-save-options');
  }
  return mode;
};

/** An object's location in the loaded cross-reference index, including any recovery, without accounting for later edits or cache contents. */
export type ObjectLocation =
  | { readonly kind: 'file'; readonly offset: number }
  /** The object is member `index` of object stream `stream`; an index the cross-reference entry gives above 4,294,967,295 is given as 4,294,967,295, at which no object stream holds a member, so reading the reference throws a ParseError. */
  | { readonly kind: 'object-stream'; readonly stream: number; readonly index: number }
  /** The object number is in use with the generation `generation`, which differs from the reference's; reading the reference throws a ParseError under the default `generationMismatch` policy and reads as null under 'null'. Object-stream members have generation 0. */
  | { readonly kind: 'other-generation'; readonly generation: number }
  | { readonly kind: 'free' }
  | { readonly kind: 'absent' };

/** Options for `read`. An invalid value throws InvalidArgumentError with reason `stream-options`. */
export interface ReadOptions {
  /**
   * How a stream's data is read: 'memory', the default, reads it into memory as `read` describes; 'omit' returns the stream's dictionary alone, as written, without its data (ISO 32000-1:2008, 7.3.8.1).
   * With 'omit', from a source read in pages, a stream whose Length holds and whose object lies in one page from its object number through the `stream` keyword has no page read that holds only its data, though parsing reads the page where its data ends to find `endstream`.
   * An object that runs past that page before its data is parsed from copies of the source from its start that double in length until one holds the dictionary, so the last copy can reach into pages that hold only data, though no further from the object's start than twice the length from there to the data.
   * A stream whose Length does not hold is parsed as any read parses it, searching its data for `endstream`. A converted image's bytes are not generated. Free, absent, deleted and mismatched references read as without the option, and other objects are read as they are.
   */
  readonly streamData?: 'memory' | 'omit';
}

/** Reads and edits pages and indirect objects, then saves incrementally or in full; `page` is zero-based, decoded streams default to a 16 MiB cap, invalid calls raise InvalidArgumentError, and ISO 32000-1:2008, 7.3, 7.5, and 7.7 define its PDF objects. */
export interface LoadedDocument extends DocumentHost {
  /** A copy of the structure, so that changing it cannot change what a save writes. */
  readonly structure: DocumentStructure;
  /** The warnings so far, in the order they were reported; objects read after loading can add more, each call adding those it reported when it ends, and none when it ends with an error for which `mustPropagate` returns true. The first 1,024 are kept, and one final `warnings-truncated` warning counts the rest, repeats included. */
  readonly warnings: ReadonlyArray<LoadWarning>;
  /** The limits the document was loaded with, frozen. */
  readonly limits: DocumentLimits;
  /**
   * What loading the document charged, frozen: the processed bytes, which `maxLoadProcessedBytes` bounds, and the bytes asked of a RandomAccessSource's read, which `maxSourceReadBytes` bounds and which are 0 for bytes held in memory. Loading converts no image, so it charges no image bytes.
   * A load that fails returns no document, and the error it throws, such as ResourceLimitError with reason `max-processed-bytes`, is its report.
   */
  readonly loadSpent: { readonly processedBytes: number; readonly sourceReadBytes: number };
  readonly pageCount: number;
  /** The page at a 0-based index; InvalidArgumentError when out of range. */
  page: (index: number) => LoadedPage;
  /** Returns a fresh copy of the object, including each span of stream data. Free and absent objects read as null. */
  get: (reference: PdfReference) => PublicPdfObject;
  /**
   * Borrows an object from the loaded document or its edits, with stream data as stored and without interpreting `/F`, `/Filter` or `/DecodeParms`.
   * The borrowed value stays valid while the document is in use. Leave the value and all its contents, including byte arrays, unchanged and keep their buffers attached.
   * Changing a cached value can make later reads and inspections silently wrong, even when a full save still copies the object's untouched source bytes.
   * The read-only types allow some values taken from a borrowed object to be assigned to mutable types, so use `get(reference)` or `ownedCopy(value)` for a copy you can change. `set` and `object` take a borrowed value as it is, since they copy what they are given.
   * Reading the same reference again is a cache hit while the object is still cached. After eviction the next read parses the object again. A converted image generates fresh stream bytes on each read.
   * Free, absent and deleted references read as null, and a generation mismatch behaves as in `get`.
   * Parsing a stream resolves an indirect `/Length` (ISO 32000-1:2008, 7.3.8.2), which can decode the object stream that holds it; `LoadOptions.beforeRead` reports that before it runs.
   * With `streamData: 'omit'`, a stream is read as its dictionary alone, as `ReadOptions` describes.
   * From a RandomAccessSource, stream data across pages is read into one new array per page, which is charged by its length before any of it is read; data within one page is free, as the view a segment gives.
   */
  read: {
    (reference: PdfReference, options?: ReadOptions & { readonly streamData?: 'memory' }): PublicReadonlyPdfObject;
    (reference: PdfReference, options: ReadOptions & { readonly streamData: 'omit' }): ReadonlyPdfObjectWithoutData;
    (reference: PdfReference, options?: ReadOptions): ReadonlyPdfObjectWithoutData;
  };
  /**
   * Queries the loaded cross-reference index, including any recovery, without reading objects, decoding streams or spending an operation's budget; works inside or outside an operation.
   * A file offset counts bytes from the start of the input; an object-stream location gives the containing stream's object number and the member's zero-based index.
   * Any reference a parse can produce is accepted, whatever its numbers: object 0, numbers past 2,147,483,647, negative numbers and any generation are looked up like the rest and the answer matches what `get` of the reference does.
   * An in-use object number asked with another generation returns `other-generation` with the generation in use, regardless of generationMismatch; object-stream members have generation 0, and a free entry returns `free` regardless of generation.
   * Edited and deleted objects keep their source locations; newly added objects return `absent`, even after saving, until the saved bytes are loaded again.
   * Locations describe the index, not whether an object is readable or already cached; querying leaves warnings and caches unchanged.
   * A value that is not a PDF reference, or whose object number or generation is not a safe integer, throws InvalidArgumentError.
   */
  objectLocation: (reference: PdfReference) => ObjectLocation;
  /**
   * Decodes a stream through its filters in order.
   * Returns the bytes produced across the filters and predictors that ran, optionally limited by maxFilterOutputBytes.
   * A mismatched generation in the source throws a ParseError whose name is 'GenerationMismatchError' under the default policy; the subclass is not exported. With generationMismatch set to 'null', it is treated as absent, as is a mismatch on an edited object.
   * A free, absent, deleted or non-stream object throws InvalidArgumentError with reason `not-a-stream`.
   * Filtered data that is damaged or cut short throws ParseError with reason `stream-data`. Its offset counts bytes in the input of the filter that fails, except that an error in FlateDecode's deflate data counts from the byte after the 2-byte zlib header (RFC 1950, 2.2) and a PNG predictor's tag error counts in the predictor's input, the output of the filter whose DecodeParms it reads (ISO 32000-1:2008, 7.4.4.4).
   */
  decodeStream: (reference: PdfReference, options?: DecodeStreamOptions) => DecodedStream;
  /**
   * Reads a stream's encoded bytes and filter chain.
   * From a RandomAccessSource, data across pages is read into one new array per page, which is charged by its length before any of it is read, as `read` charges it.
   * The spans of an appended prepared image share memory with saves and with other documents that attach the same source. Keep the spans unchanged and their buffers attached.
   * A mismatched generation in the source throws a ParseError whose name is 'GenerationMismatchError' under the default policy; the subclass is not exported. With generationMismatch set to 'null', it is treated as absent, as is a mismatch on an edited object.
   * A free, absent, deleted or non-stream object throws InvalidArgumentError with reason `not-a-stream`.
   */
  encodedStream: (reference: PdfReference) => EncodedStream;
  /**
   * Reads an image XObject's rows one at a time, top first, each `ceil(Width × components × BitsPerComponent / 8)` bytes of packed samples (ISO 32000-1:2008, 8.9.3), or for a DCTDecode image the JPEG frame's width times its components, with the filters and their predictors undone, holding one row and each filter's working bytes rather than the decoded image, and for a converted image the whole encoded data the read generates. Each row is a fresh array the caller owns. A row the engine cannot allocate, which an `options.maxRowBytes` above the default can admit, throws ResourceLimitError with reason `allocation-failed` from the step that reads it, which `mustPropagate` lets through.
   * The generator carries the layout of the rows as `ImageRowsLayout` describes it, `width`, `height`, `components`, `bitsPerComponent`, `rowBytes`, `colorSpaceFamily` and `jpeg`, which the call resolves before it returns, so reading them follows, charges and reports nothing; for a DCTDecode image, `width`, `height` and `rowBytes` give the JPEG frame, and `jpeg` gives the fields of its headers from which a caller computes what the rows charge, undefined for any other image. An Indexed image's samples are indices into its lookup table (ISO 32000-1:2008, 8.6.6.3): Decode maps each to its index (8.9.5.2, Table 90) and the caller expands it through the table before averaging; for every other family Decode is the caller's to apply to the codes, after averaging when it downscales, so a DeviceGray image with `/Decode [1 0]` reads code 0 as white.
   * The call resolves the stream, its filters, its geometry and the decode parameters its filters read, telling `options.onIndirectRead` of each indirect reference it follows, and checks `options`, those decode parameters and every row size, throwing what any of them refuses, as `decodeStream` would refuse the decode parameters, before it returns. Rows are decoded as the generator is read: each step runs under budgets of the document's limits, with `options.maxProcessedBytes` when it is lower, that the read keeps for itself across its steps, and a step run inside an entry of a budget from `createBudget` on the document charges that budget too, the image bytes of a conversion that generates the data included, which, once it has run out, refuses a step inside its entry before it decodes anything. A step run while a call on the document capped by its `maxProcessedBytes` option runs counts against that cap too. Through a filter that decodes, the read is charged the encoded data and every byte of each chunk of up to 64 KiB that a filter or predictor decodes, and decodes no chunk past the one that holds the last row but, with `options.onWarning` and a FlateDecode filter in the chain, those of the step after it, which `ImageRowsOptions.onWarning` describes, of at most 64 KiB, so a read of every row is charged less than `decodeStream` only when the decoded data runs past them; with no filter or the Identity crypt filter alone, nothing decodes, and the read is charged the encoded data once, bytes past the last row included, and nothing for the copy `decodeStream` charges when it copies the data.
   * Data that ends before Height rows yields every whole row and then throws ParseError with reason `image-truncated` whose offset is the length of the decoded data, and so does encoded data that ends inside one of its elements, such as a deflate stream cut inside a code, its zlib header or a stored block, a RunLength run cut inside its data or an ASCII85 final group with no `~` after it that another character can still complete within 2^32 - 1, for which `decodeStream`, and the call for the filters before DCTDecode, throw `stream-data` (RFC 1950; RFC 1951; ISO 32000-1:2008, 7.4.3 to 7.4.5); a filter's own error for corrupt encoding, such as an invalid deflate code, ParseError with reason `stream-data` at the offset `decodeStream` reports, is thrown once the rows before it are yielded, unless every row came first. A filter that ends or fails reads the output of the filters before it no further, except FlateDecode, which reads one byte past its Adler-32 to detect data after it, and the first filter, which reads the stream's own data to its end, so the read throws the first failure in streaming order once the rows before it are yielded: a later filter that fails or ends before it has read an earlier filter's damage throws its own error, or ends, where `decodeStream` throws the earlier filter's error, and a damaged image is charged what its filters decoded up to its failure (CWE-409; OWASP Denial of Service Cheat Sheet). No chunk past the one that holds the last row is decoded without `options.onWarning`, and damage after the last row is not reported; with it, a limit, a stop or damage that the step after the last row meets ends the read without error, and FlateDecode trailer warnings go to `options.onWarning` only when every filter has reached its end within that step, which reads on the output of the filters before each filter that ended before it.
   * DCTDecode is read as the last filter, and its rows follow the JPEG frame, which takes precedence over Width and Height (ISO 32000-1:2008, 7.4.8 and 8.9.5.1 do not say which applies): the call decodes the filters before it whole, as `decodeStream` decodes them, charged to the call within `options.maxProcessedBytes` and `options.maxFilterOutputBytes`, and reads the JPEG's headers, throwing what `decodeJpeg` refuses in them, but for an ICC profile in APP2 segments, which is not read, ParseError `image-invalid` for a BitsPerComponent other than 8 or a frame whose components are not the colour space's, ParseError `stream-filter` for a ColorTransform other than 0 or 1, and ResourceLimitError `max-row-bytes` for a frame row, its width times its components, past `options.maxRowBytes`, `max-coefficient-bytes` for coefficients past `options.maxCoefficientBytes` and `max-scans` at the SOS marker past `options.maxScans`. The rows are the samples `decodeJpeg` decodes, one MCU row at a time, each charged before it is decoded, after the coefficient bytes of each scan of a frame that keeps them; the JPEG's own output does not count toward `options.maxFilterOutputBytes`. A JPEG whose data ends early yields the rows decoded before the end, for a progressive frame every row whose components all have DC coefficients, coarser for the scans that are missing, and then throws ParseError `image-truncated`; one that lacks only its EOI marker, or has table or miscellaneous segments after its last scan, yields every row with no error. Pad bits of any value, and bytes that no block codes, before a restart marker or at the end of a scan are passed over without a report (ITU-T T.81 (1992), F.1.2.3). Data alone in a `RandomAccessSource` across pages is read a page at a time and no page after the one that holds the EOI marker is read, by the call for the headers and again by the rows.
   * JPXDecode, JBIG2Decode, CCITTFaxDecode, DCTDecode before another filter and any filter this library does not implement throw UnsupportedFeatureError with reason `stream-filter` from the call.
   * An image whose ColorSpace is a name that is no colour space family throws ParseError with reason `image-invalid` from the call, since ISO 32000-1:2008, 8.9.5.1, Table 89 and 8.9.7 allow the name of a ColorSpace resource only for an inline image, unless `options.colorSpaceResources` gives the ColorSpace subdictionary of the resources in force where the caller found the image drawn (7.8.3): the name is then resolved against it, as `ImageRowsOptions.colorSpaceResources` describes, and `colorSpaceFamily` gives the family of the space it maps to. `renderPage` still refuses such an image. Setting the image's ColorSpace with `set` instead would edit an object that other pages and forms also draw, perhaps with resources that map the name apart, and a later save would write the change.
   */
  imageRows: (reference: PdfReference, options?: ImageRowsOptions) => ImageRows;
  /**
   * Replaces an object in use, keeping its number and generation.
   * It copies the object, which can be a value borrowed from `read`, and makes fixed-length views of a stream's spans. It copies a single array in shared or resizable memory.
   * Invalid segmented data throws InvalidArgumentError with reason `invalid-stream-data`.
   */
  set: (reference: PdfReference, value: PublicPdfObject | PublicReadonlyPdfObject) => void;
  /** Replaces a stream's decoded bytes and writes its data with FlateDecode, keeping its reference and unrelated dictionary entries. */
  replaceStreamData: (reference: PdfReference, data: Uint8Array, options: { readonly filter: 'FlateDecode' }) => void;
  /** Deletes an object in use; saving marks its entry free. It throws InvalidArgumentError when the reference names no object in use, or names an object stream that holds objects in use. Other references to the object are not checked and read as null (ISO 32000-1:2008, 7.3.10), so saving may then throw or write a file that fails to load. */
  delete: (reference: PdfReference) => void;
  /** Adds a new object, numbered above every number the file uses; the value, which can be borrowed from `read`, is copied as by set. */
  object: (value: PublicPdfObject | PublicReadonlyPdfObject) => PdfReference;
  /** Saves the document with its changes as chunks: views of the source and new buffers. A document read from a RandomAccessSource saves as a StreamedSavedPdf that reads the bytes it keeps from the source again at every read: the original file of an incremental update, or the unchanged objects and the stream data of a full rewrite. */
  save: (options?: SaveOptions) => SavedPdf;
  /** A fresh copy of the document catalog. */
  catalog: () => PdfDictionaryEntries;
}

const ROOT = pdfName('Root').bytes;
const PAGES = pdfName('Pages').bytes;
const RESOURCES = pdfName('Resources').bytes;
const LENGTH = pdfName('Length').bytes;
const EXTERNAL_FILE = pdfName('F').bytes;

const count = (value: number | undefined, fallback: number, name: string): number => {
  const result = value ?? fallback;
  if (!Number.isSafeInteger(result) || result < 0) {
    throw new InvalidArgumentError(`${name} must be a non-negative integer`);
  }
  return result;
};

// A limit that is unbounded when absent, null from an untyped caller, as a null leaves every other limit at its default, or the Infinity that `limits` reports for it.
const unboundedCount = (value: number | undefined, name: string): number => {
  const given: unknown = value;
  return given === undefined || given === null || given === Number.POSITIVE_INFINITY ? Number.POSITIVE_INFINITY : count(value, 0, name);
};

const headerValidation = (value: unknown): 'all' | 'on-read' => {
  if (value === undefined || value === 'all' || value === 'on-read') {
    return value ?? 'all';
  }
  throw new InvalidArgumentError("headerValidation must be 'all' or 'on-read'", undefined, 'options.headerValidation');
};

const readStreamData = (options: unknown): 'memory' | 'omit' => {
  if (options === null || typeof options !== 'object') {
    throw new InvalidArgumentError('read options must be an object', 'stream-options');
  }
  const streamData = 'streamData' in options ? options.streamData : undefined;
  if (streamData === undefined || streamData === 'memory' || streamData === 'omit') {
    return streamData ?? 'memory';
  }
  throw new InvalidArgumentError("streamData must be 'memory' or 'omit'", 'stream-options');
};

// The callback is declared to return nothing, which an async function satisfies, so the store checks whatever it returns.
const isObserver = (value: unknown): value is (read: SourceRead) => CallbackResult => typeof value === 'function';

const observer = (beforeRead: unknown): ((read: SourceRead) => CallbackResult) | undefined => {
  if (beforeRead === undefined) {
    return undefined;
  }
  if (!isObserver(beforeRead)) {
    throw new InvalidArgumentError('beforeRead must be a function', 'read-observer-callback');
  }
  return beforeRead;
};

// The check of `shouldStop`, none when it is absent.
const stopChecks = (shouldStop: unknown): ReadonlyArray<StopCheck> => {
  if (shouldStop === undefined) {
    return [];
  }
  if (!isStopCallback(shouldStop)) {
    throw new InvalidArgumentError('shouldStop must be a function', undefined, 'options.shouldStop');
  }
  return [stopCheck(shouldStop)];
};

const DEFAULT_SOURCE_PAGE_BYTES = 1024 * 1024;
const DEFAULT_SOURCE_CACHE_BYTES = 16 * 1024 * 1024;
// House limit, not a PDF rule: a page holds at least 4,096 bytes, and the cache at least two pages, so that a read across a page boundary finds both pages kept.
const MIN_SOURCE_PAGE_BYTES = 4096;

const sourcePaging = (options: LoadOptions, allowance: SourceAllowance): SourcePaging => {
  const pageBytes = options.sourcePageBytes ?? DEFAULT_SOURCE_PAGE_BYTES;
  if (!Number.isSafeInteger(pageBytes) || pageBytes < MIN_SOURCE_PAGE_BYTES) {
    throw new InvalidArgumentError(
      `sourcePageBytes ${shownValue(pageBytes)} is not a safe integer of at least 4,096`,
      'source-paging',
      'options.sourcePageBytes',
    );
  }
  const cacheBytes = options.sourceCacheBytes ?? DEFAULT_SOURCE_CACHE_BYTES;
  if (!Number.isSafeInteger(cacheBytes) || cacheBytes < 2 * pageBytes) {
    throw new InvalidArgumentError(
      `sourceCacheBytes ${shownValue(cacheBytes)} is not a safe integer of at least twice sourcePageBytes`,
      'source-paging',
      'options.sourceCacheBytes',
    );
  }
  return {
    pageBytes,
    cacheBytes,
    chargeRead: length => {
      chargeSourceRead(length, allowance);
    },
  };
};

const sessionOptions = (options: LoadOptions, sourceLength: number): Omit<LoadSession['options'], 'endstreams'> => {
  const limits = {
    maxDecodedBytes: count(options.maxDecodedBytes, 16 * 1024 * 1024, 'maxDecodedBytes'),
    maxNesting: count(options.maxNesting, 256, 'maxNesting'),
    maxObjectValues: count(options.maxObjectValues, DEFAULT_MAX_OBJECT_VALUES, 'maxObjectValues'),
    maxTokenBytes: count(options.maxTokenBytes, DEFAULT_MAX_TOKEN_BYTES, 'maxTokenBytes'),
    maxObjectBytes: unboundedCount(options.maxObjectBytes, 'maxObjectBytes'),
    maxObjectStreamMembers: count(options.maxObjectStreamMembers, 100_000, 'maxObjectStreamMembers'),
    parsedObjectCacheBytes: count(options.parsedObjectCacheBytes, 8 * 1024 * 1024, 'parsedObjectCacheBytes'),
    generationMismatch: options.generationMismatch ?? 'error',
    recovery: options.recovery ?? 'refuse-ambiguous',
    maxRecoveredObjects: count(options.maxRecoveredObjects, defaultMaxRecoveredObjects(sourceLength), 'maxRecoveredObjects'),
    headerValidation: headerValidation(options.headerValidation),
    beforeRead: observer(options.beforeRead),
  };
  const pinnedDefault = defaultMaxPinnedObjectStreamBytes(limits.maxDecodedBytes, limits.maxObjectStreamMembers);
  return { ...limits, maxPinnedObjectStreamBytes: count(options.maxPinnedObjectStreamBytes, pinnedDefault, 'maxPinnedObjectStreamBytes') };
};

const recoverySaveWarnings = (log: LoadLog): Array<SaveWarning> =>
  log.unreadableObjects.map(objectNumber => ({
    code: 'recovery-object-dropped',
    detail: `unreadable object ${String(objectNumber)} was left out after reconstruction`,
    objectNumber,
  }));

interface LoadedParts {
  readonly read: ReadStructure;
  readonly log: LoadLog;
  readonly pages: ReadonlyArray<PageEntry>;
  readonly maxNesting: number;
  readonly maxDecodedBytes: number;
  readonly limits: OperationLimits & { readonly maxSourceReadBytes: number };
  readonly asciiOnlyColorants: boolean;
  readonly documentLimits: DocumentLimits;
  readonly loadSpent: LoadedDocument['loadSpent'];
  readonly maxHeldBytes: number;
}

const VERSION = pdfName('Version').bytes;

class LoadedPdf implements LoadedDocument {
  private readonly sourceStructure: DocumentStructure;
  private readonly log: LoadLog;
  private readonly objects: EditedObjects;
  private readonly pages: ReadonlyArray<PageEntry>;
  private readonly sharing: ResourceSharing;
  private readonly handles: ReturnType<typeof createDocumentHandles>;
  private readonly placed: ResourceNumbers = {
    imageNumbers: new Map(),
    groupNumbers: new Map(),
    fontNumbers: new Map(),
    formNumbers: new Map(),
    copiedNumbers: new Map(),
    registeredOptionalContent: new Set(),
  };
  private readonly features: ContentFeatures = { transparency: false, optionalContentVersion: 0 };
  private readonly fontBuilds: ContentContext['fontBuilds'] = new Map();
  private readonly settledStreams: ContentContext['settledStreams'] = new Map();
  private readonly editKeys: ContentContext['editKeys'] = new WeakMap();
  private readonly layers: LoadedLayers = { groups: [], written: undefined };
  /** The handles of `layers.groups`, in the same order. */
  private readonly layerHandles: Array<PdfOptionalContentGroup> = [];
  private readonly base: SaveBase | undefined;
  private readonly maxDecodedBytes: number;
  private readonly operationLimits: OperationLimits & { readonly maxSourceReadBytes: number };
  private readonly documentLimits: DocumentLimits;
  private readonly spent: LoadedDocument['loadSpent'];
  private readonly internals: DocumentInternals;
  private pdfx4Version = false;
  private pdfx4CatalogLowered = false;

  constructor(parts: LoadedParts) {
    this.handles = createDocumentHandles({
      fractionDigits: DEFAULT_FRACTION_DIGITS,
      asciiOnlyColorants: parts.asciiOnlyColorants,
      object: value => this.object(value),
    });
    this.base = parts.read.base;
    this.maxDecodedBytes = parts.maxDecodedBytes;
    this.operationLimits = parts.limits;
    this.documentLimits = parts.documentLimits;
    this.spent = parts.loadSpent;
    this.sourceStructure = parts.read.structure;
    this.objects = new EditedObjects(parts.read.store);
    this.log = parts.log;
    this.pages = parts.pages;
    this.sharing = new ResourceSharing(this.objects, this.pages);
    const { store } = parts.read;
    // A call that an error every tolerant reader lets through ends, such as a failed read of the source, drops the warnings it reported and what the store came to keep during it by the reads that reported them, so that the call made again reports them again as it does on a fresh document.
    observeCalls(this, () => {
      const ends = [store.beginCall(), this.log.call()];
      return ended => {
        const warnings = ended !== undefined && mustPropagate(ended.error) ? 'drop' : 'keep';
        for (const end of ends) {
          end(warnings);
        }
      };
    });
    registerFontHost(this, this.handles.fontHost);
    registerFormRecords(this, this.handles.records);
    this.internals = {
      objects: this.objects,
      pages: this.pages,
      structure: this.sourceStructure,
      base: this.base,
      maxDecodedBytes: parts.maxDecodedBytes,
      ...parts.limits,
      maxNesting: parts.maxNesting,
      maxHeldBytes: parts.maxHeldBytes,
      loadWarnings: parts.log.warnings.length,
      lowerPdfX4Version: catalogLowered => {
        this.pdfx4Version = true;
        this.pdfx4CatalogLowered ||= catalogLowered;
      },
      pdfX4VersionState: () => [this.pdfx4Version, this.pdfx4CatalogLowered],
      restorePdfX4VersionState: state => {
        [this.pdfx4Version, this.pdfx4CatalogLowered] = state;
      },
      materializeFonts: () => {
        this.materializeFonts();
      },
      builtFontTags: () => [...this.fontBuilds.values()].flatMap(build => (build.tag === undefined ? [] : [build.tag])),
    };
    registerInternals(this, this.internals);
  }

  get structure(): DocumentStructure {
    const { sourceStructure } = this;
    return {
      ...sourceStructure,
      sections: sourceStructure.sections.map(section => ({ ...section })),
      trailer: parsedDictionaryEntries([...sourceStructure.trailer.entries()].map(([key, value]) => [key, cloneDirect(value)] as const)),
    };
  }

  get warnings(): ReadonlyArray<LoadWarning> {
    return this.log.warnings;
  }

  get limits(): DocumentLimits {
    return this.documentLimits;
  }

  get loadSpent(): LoadedDocument['loadSpent'] {
    return this.spent;
  }

  separation(options: SeparationOptions): Separation {
    return this.handles.separation(options);
  }

  image(options: ImageOptions | ImageSourceOptions): PdfImage {
    return this.handles.image(options);
  }

  group(options: GroupOptions, render: (content: ContentBuilder) => void): PdfGroup {
    return this.handles.group(options, render);
  }

  iccBased(options: IccBasedOptions): IccBased {
    return this.handles.iccBased(options);
  }

  shading(options: ShadingOptions): PdfShading {
    return this.handles.shading(options);
  }

  optionalContentGroup(name: string, options?: OptionalContentGroupOptions): PdfOptionalContentGroup {
    const object = optionalContentGroupObject(name);
    const state = optionalContentGroupState(options);
    const handle: PdfOptionalContentGroup = Object.freeze({ kind: 'PdfOptionalContentGroup' });
    this.operation(() => {
      this.undoneOnFailure(() => {
        const group = { reference: this.objects.add(object), ...state };
        this.updateCatalog(
          listCreatedGroup(group, () => {
            this.objects.set(group.reference, separatedGroup(object, this.objects.add(pdfDictionary())));
          }),
        );
        const version = createdGroupVersion(group);
        if (version > this.features.optionalContentVersion) {
          this.features.optionalContentVersion = version;
        }
        this.layers.groups.push(group);
        this.layerHandles.push(handle);
        this.handles.records.optionalContentGroups.set(handle, group.reference);
        this.handles.records.createdGroups.set(group.reference.objectNumber, handle);
      });
    }, 'defer');
    return handle;
  }

  optionalContentOrder(order: OptionalContentOrder): void {
    const record = optionalContentOrderRecord(order, this.handles.records);
    this.operation(() => {
      this.undoneOnFailure(() => {
        this.updateCatalog(orderLoadedGroups(this.layers, record, this.placed.copiedNumbers));
      });
    }, 'defer');
  }

  get pageCount(): number {
    return this.pages.length;
  }

  // Each public call that can read the source is one operation under the document's processed-bytes budget. Every one but appending content may read the objects of the fonts appended content shows, so it builds those that changed first, as part of the same operation.
  private operation<T>(run: () => T, fonts: 'materialize' | 'defer' = 'materialize'): T {
    return withOperation([this], this.operationLimits, () => {
      if (fonts === 'materialize') {
        this.materializeFonts();
      }
      return run();
    });
  }

  // The object a `read` given to onIndirectRead returns, copied inside an operation on the document, which a call it runs in joins, so that a `read` kept past the call still reads a paged source.
  private readonly shown = (object: PdfObject): PublicReadonlyPdfObject => this.operation(() => inMemory(object), 'defer');

  private materializeFonts(): void {
    materializeFonts({
      objects: this.objects,
      placed: this.placed,
      fontBuilds: this.fontBuilds,
      fractionDigits: DEFAULT_FRACTION_DIGITS,
      existingTags: this.handles.fontHost.existingTags,
    });
  }

  // Appending writes objects before it reads the page and its Contents for the last time, so a failure there, such as the budget running out, undoes every edit and every placement it made.
  // The placements but those of fonts, whose numbers can change, are only ever added to, so a failure drops those added since, and an append copies none of them.
  private undoneOnFailure(run: () => void): void {
    const { imageNumbers, groupNumbers, formNumbers, copiedNumbers, registeredOptionalContent } = this.placed;
    const groupCount = groupNumbers.size;
    const placementDrops = [
      dropAdded(imageNumbers),
      dropAdded(groupNumbers),
      dropAdded(formNumbers),
      dropAdded(copiedNumbers),
      dropAdded(registeredOptionalContent),
    ];
    const fonts = new Map(this.placed.fontNumbers);
    const fontBuilds = new Map(this.fontBuilds);
    const { transparency, optionalContentVersion } = this.features;
    const forgetHandles = this.handles.checkpoint();
    const layers = { ...this.layers, groups: this.layers.groups.length };
    try {
      this.objects.undoneOnFailure(() => {
        undoUnitsOnFailure(this.handles.fontHost, 'append', run);
      });
    } catch (error: unknown) {
      for (const group of [...groupNumbers.keys()].slice(groupCount)) {
        group.written = false;
      }
      for (const drop of placementDrops) {
        drop();
      }
      // The fonts' objects go with the objects undone, as the units the failed content recorded went.
      this.placed.fontNumbers = fonts;
      this.fontBuilds.clear();
      for (const [font, build] of fontBuilds) {
        this.fontBuilds.set(font, build);
      }
      this.features.transparency = transparency;
      this.features.optionalContentVersion = optionalContentVersion;
      this.layers.groups.length = layers.groups;
      const { createdGroups, optionalContentGroups, undone } = this.handles.records;
      for (const handle of this.layerHandles.splice(layers.groups)) {
        const reference = optionalContentGroups.get(handle);
        if (reference !== undefined) {
          undone.add(reference);
          createdGroups.delete(reference.objectNumber);
        }
        optionalContentGroups.delete(handle);
      }
      forgetHandles();
      this.layers.written = layers.written;
      throw error;
    }
  }

  page(index: number): LoadedPage {
    // A value that is not an integer is checked before it indexes the pages, which would convert it to a key.
    const entry = Number.isSafeInteger(index) ? this.pages[index] : undefined;
    if (entry === undefined) {
      throw new InvalidArgumentError(`page index ${shownValue(index)} is outside 0 to ${String(this.pages.length - 1)}`);
    }
    const page = createLoadedPage(
      {
        objects: this.objects,
        sharing: this.sharing,
        handles: this.handles,
        placed: this.placed,
        fractionDigits: DEFAULT_FRACTION_DIGITS,
        features: this.features,
        settledStreams: this.settledStreams,
        editKeys: this.editKeys,
        isolation: items => isolationOf(this.internals, items),
        updateCatalog: this.updateCatalog,
        fontBuilds: this.fontBuilds,
      },
      entry,
      index,
    );
    return {
      index: page.index,
      reference: page.reference,
      boxes: () => this.operation(() => page.boxes()),
      box: name => this.operation(() => page.box(name)),
      userUnit: () => this.operation(() => page.userUnit()),
      // A caller without type checking can pass any value, and the page dictionary would answer for an arbitrary key.
      geometry: (box: unknown = 'CropBox') => {
        if (!isBoxName(box)) {
          throw new InvalidArgumentError(
            `geometry: box ${typeof box === 'string' ? JSON.stringify(box) : typeof box} is not one of MediaBox, CropBox, BleedBox, TrimBox, ArtBox`,
            'page-box-name',
            'box',
          );
        }
        return this.operation(() => page.geometry(box));
      },
      resources: () => this.operation(() => page.resources()),
      resourcesEntry: () => this.operation(() => page.resourcesEntry()),
      contentStreams: options => this.operation(() => readPageContentStreams(this.internals, entry, options)),
      setBox: (box, rect) => {
        this.operation(() => {
          page.setBox(box, rect);
        });
      },
      addResource: (category, value, options) => this.operation(() => page.addResource(category, value, options)),
      appendContent: (content, options) => {
        this.operation(() => {
          this.undoneOnFailure(() => {
            const placements = this.placed.registeredOptionalContent.size;
            page.appendContent(content, options);
            // A placed group is written by the first content that draws it: one the order names takes its place in the tree then, and the tree follows any other.
            const { written } = this.layers;
            if (written !== undefined && (this.placed.registeredOptionalContent.size > placements || orderAwaits(this.layers, this.placed.copiedNumbers))) {
              this.updateCatalog(orderLoadedGroups(this.layers, written.order, this.placed.copiedNumbers));
            }
          });
        }, 'defer');
      },
      lastModified: () => this.operation(() => page.lastModified()),
      setLastModified: date => {
        this.operation(() => {
          page.setLastModified(date);
        });
      },
      pieceInfo: () => this.operation(() => page.pieceInfo()),
    };
  }

  get(reference: PdfReference): PublicPdfObject {
    return this.operation(() => this.objects.get(reference));
  }

  read(reference: PdfReference, options?: ReadOptions & { readonly streamData?: 'memory' }): PublicReadonlyPdfObject;
  read(reference: PdfReference, options: ReadOptions & { readonly streamData: 'omit' }): ReadonlyPdfObjectWithoutData;
  read(reference: PdfReference, options?: ReadOptions): ReadonlyPdfObjectWithoutData;
  read({ objectNumber, generation }: PdfReference, options: unknown = {}): ReadonlyPdfObjectWithoutData {
    const streamData = readStreamData(options);
    return this.operation(() => {
      const value = this.objects.resolve(objectNumber, generation);
      if (value.kind !== 'stream') {
        return value;
      }
      // ISO 32000-1:2008, 7.3.8.1: a stream's dictionary describes its data, so it is read without the data.
      if (streamData === 'omit') {
        return { kind: 'stream', dictionary: value.dictionary };
      }
      const stream = this.objects.materializeStream(objectNumber, value);
      // CWE-770: the copy of data across a paged source's pages is charged before it is allocated.
      chargeSourceCopy(stream.data, currentMeter());
      return inMemory(stream);
    });
  }

  objectLocation(reference: unknown): ObjectLocation {
    if (typeof reference !== 'object' || reference === null || !('kind' in reference) || reference.kind !== 'reference') {
      throw new InvalidArgumentError('object location requires a reference');
    }
    if (!('objectNumber' in reference) || !('generation' in reference)) {
      throw new InvalidArgumentError('object location requires an object number and generation');
    }
    const { objectNumber, generation } = reference;
    if (typeof objectNumber !== 'number' || typeof generation !== 'number') {
      throw new InvalidArgumentError('the object number and generation must be numbers');
    }
    if (!Number.isSafeInteger(objectNumber) || !Number.isSafeInteger(generation)) {
      throw new InvalidArgumentError('the object number and generation must be safe integers');
    }
    const entry = this.objects.store.index.get(objectNumber);
    if (entry.type === FREE) {
      return { kind: 'free' };
    }
    // ISO 32000-1:2008, 7.5.8.3, Table 18: type 1 stores the file offset and generation; type 2 stores the containing stream number and member index.
    if (entry.type === IN_FILE) {
      return entry.generation === generation ? { kind: 'file', offset: entry.location } : { kind: 'other-generation', generation: entry.generation };
    }
    // ISO 32000-1:2008, 7.5.7: compressed objects have generation 0.
    if (entry.type === COMPRESSED) {
      return generation === 0 ? { kind: 'object-stream', stream: entry.location, index: entry.generation } : { kind: 'other-generation', generation: 0 };
    }
    return { kind: 'absent' };
  }

  decodeStream(reference: PdfReference, options?: DecodeStreamOptions): DecodedStream {
    return this.operation(() => readDecodedStream(this.objects, reference, this.maxDecodedBytes, options, this.shown, internalsOf(this)));
  }

  encodedStream(reference: PdfReference): EncodedStream {
    return this.operation(() => readEncodedStream(this.objects, reference));
  }

  imageRows(reference: PdfReference, options?: ImageRowsOptions): ImageRows {
    const { maxProcessedBytes, rows } = this.operation(() => {
      const processed = imageRowsMaxProcessedBytes(this.operationLimits.maxProcessedBytes, options);
      return {
        maxProcessedBytes: processed,
        rows: openImageRows(this.objects, reference, this.maxDecodedBytes, options, this.shown, imageRowsHeld(this.internals, options)),
      };
    });
    return Object.assign(readInSteps(rows, [this], { ...this.operationLimits, maxProcessedBytes }), rows.layout);
  }

  set(reference: PdfReference, value: PublicPdfObject | PublicReadonlyPdfObject): void {
    this.operation(() => {
      this.objects.set(reference, value);
    });
  }

  replaceStreamData(reference: PdfReference, data: Uint8Array): void {
    this.operation(() => {
      this.replaceData(reference, data);
    });
  }

  private replaceData(reference: PdfReference, data: Uint8Array): void {
    const stream = this.objects.resolve(reference.objectNumber, reference.generation);
    if (stream.kind !== 'stream') {
      throw new InvalidArgumentError('replaceStreamData requires a stream object');
    }
    if (stream.dictionary.has(EXTERNAL_FILE)) {
      throw new InvalidArgumentError('an external-file stream cannot have its local data replaced');
    }
    if (data.length > this.maxDecodedBytes) {
      throw new ResourceLimitError('max-decoded-bytes', `replacement stream exceeds maxDecodedBytes (${String(this.maxDecodedBytes)} bytes)`);
    }
    const compressed = deflateZlib(data);
    const dictionary = cloneDictionaryShallow(stream.dictionary);
    setFlateEncoded(dictionary);
    dictionary.set(LENGTH, pdfInteger(compressed.length));
    this.objects.set(reference, { kind: 'stream', dictionary, data: compressed });
  }

  delete(reference: PdfReference): void {
    this.operation(() => {
      this.objects.delete(reference);
    });
  }

  object(value: PublicPdfObject | PublicReadonlyPdfObject): PdfReference {
    return this.operation(() => this.objects.add(value));
  }

  private readonly updateCatalog = (update: FormCatalogEdit): void => {
    const root = this.objects.trailer(this.sourceStructure.trailer).get(ROOT);
    const catalog = root?.kind === 'reference' ? this.objects.resolve(root.objectNumber, root.generation) : undefined;
    if (root?.kind !== 'reference' || catalog?.kind !== 'dictionary') {
      throw new ParseError('the document catalog is not a dictionary', 0);
    }
    const entries = cloneDictionaryShallow(catalog.entries);
    const result = update(entries, this.objects);
    if (result.changed) {
      this.objects.setOwned(root, { kind: 'dictionary', entries });
    }
    result.installed();
  };

  // ISO 32000-1:2008, 7.5.2: the catalog Version, "if present, shall be used instead of the version specified in the Header"; a transparency group or soft mask needs PDF 1.4 (11.1), and a TrueType program for a CIDFontType2 font or a CFF program for a CIDFontType0 font needs PDF 1.3 (9.9, Table 126, FontFile2 and FontFile3 with CIDFontType0C).
  private versionChange(changes: Map<number, ObjectChange>, warnings: Array<SaveWarning>): void {
    const needsTransparency =
      this.features.transparency || this.placed.groupNumbers.size > 0 || [...this.placed.imageNumbers.values()].some(numbers => numbers.mask !== undefined);
    // ISO 32000-1:2008, 14.9.4: replacement text requires PDF 1.4.
    const needsActualText = [...this.placed.fontNumbers.keys()].some(font => font.needsActualText());
    const needsEmbeddedFonts = this.placed.fontNumbers.size > 0;
    // ISO 32000-1:2008, 7.4.8: DCTDecode supports progressive JPEG beginning with PDF 1.3.
    const needsProgressiveJpeg = [...this.placed.imageNumbers.keys()].some(image => image.progressive === true);
    // The document holds the objects of its colour spaces and shadings from the calls that create them, whether or not content draws with them.
    // ISO 32000-1:2008, 8.6.5.5: ICCBased colour spaces are PDF 1.3.
    const needsIccBased = this.handles.iccSpaces.length > 0;
    // ISO 32000-1:2008, 8.6.3 and Table 74: shadings and the sh operator are PDF 1.3.
    const needsShading = this.handles.shadings.length > 0;
    // ISO 32000-1:2008, 8.11 and Tables 99 and 101: optional content requires PDF 1.5, and visibility expressions and locked layers PDF 1.6.
    const needed =
      this.features.optionalContentVersion ||
      (needsTransparency || needsActualText ? 14 : needsEmbeddedFonts || needsProgressiveJpeg || needsIccBased || needsShading ? 13 : 0);
    const root = this.sourceStructure.trailer.get(ROOT);
    if (needed === 0 || root?.kind !== 'reference' || documentVersion(this.internals) >= needed) {
      return;
    }
    const catalog = this.get(root);
    if (catalog.kind !== 'dictionary') {
      return;
    }
    // Table 28 makes the catalog Version itself "(Optional; PDF 1.4)", so a reader of PDF 1.3 or earlier would not see a 1.3 there: the entry raises a file to 1.4 whatever it needs.
    const raised = `1.${String(Math.max(needed, 14) - 10)}`;
    catalog.entries.set(VERSION, pdfName(raised));
    changes.set(root.objectNumber, { generation: root.generation, value: catalog });
    const version13Reasons = [];
    if (needsEmbeddedFonts) {
      version13Reasons.push('embedded fonts');
    }
    if (needsProgressiveJpeg) {
      version13Reasons.push('progressive JPEG images');
    }
    if (needsIccBased) {
      version13Reasons.push('ICC-based colours');
    }
    if (needsShading) {
      version13Reasons.push('gradients');
    }
    warnings.push({
      code: 'version-raised',
      detail:
        needed >= 15
          ? `the catalog Version is set to ${raised} for the optional content the new content uses`
          : needed === 14
            ? `the catalog Version is set to 1.4 for the ${needsActualText ? 'replacement text' : 'transparency'} the new content uses`
            : `the catalog Version is set to 1.4, the first version that reads it, for the ${version13Reasons.join(' and ')} added, which need PDF 1.3`,
    });
  }

  save(options: SaveOptions = {}): SavedPdf {
    return this.operation(() => this.write(options));
  }

  // Whether an incremental update would write an edited object's generation into a cross-reference table that cannot give it (ISO 32000-1:2008, 7.5.4).
  private outgrowsTable(): boolean {
    return (
      this.sourceStructure.lastSectionKind === 'classic' &&
      [...this.objects.changes.values()].some(change => !('deleted' in change) && change.generation > MAX_TABLE_GENERATION)
    );
  }

  private write(options: SaveOptions): SavedPdf {
    let mode = readSaveMode(options);
    const generate = readObjectStreamMode(options) === 'generate';
    const automatic = mode === 'auto';
    if (mode === 'incremental' && generate) {
      throw new InvalidArgumentError('generating object streams requires a full rewrite', 'object-streams-incremental');
    }
    const rewriteReason = this.objects.fullRewriteReason;
    if (mode === 'incremental' && rewriteReason !== undefined) {
      throw new InvalidArgumentError(
        `the edits require a full rewrite (${rewriteReason}); an incremental update would leave superseded content readable in the file`,
        rewriteReason,
      );
    }
    // ISO 32000-1:2008, 7.5.6: an update keeps the sections it follows, so every entry that headerValidation 'on-read' left to its object's read is checked first.
    if (mode === 'incremental') {
      const mismatch = this.objects.store.checkHeaders();
      if (mismatch !== undefined) {
        throw new InvalidArgumentError(
          `object ${String(mismatch.objectNumber)} is not at its cross-reference offset; an incremental update would keep cross-reference data that does not describe the file`,
          'xref-entry-offset',
        );
      }
    }
    if (mode === 'auto') {
      mode =
        !generate &&
        this.sourceStructure.status === 'intact' &&
        rewriteReason === undefined &&
        !this.outgrowsTable() &&
        this.objects.store.checkHeaders() === undefined
          ? 'incremental'
          : 'full';
    }
    // ISO 32000-1:2008, 12.8.1: a signature covers byte ranges of the file, which only an update keeps. A caller who asks for a full rewrite gets one, and one the auto mode chose needs the caller's word.
    if (mode === 'full' && options.invalidateSignatures !== true) {
      if (this.objects.needsIncrementalSave || (automatic && signatureProtection({ objects: this.objects, structure: this.sourceStructure }) !== undefined)) {
        throw new InvalidArgumentError('a full rewrite would invalidate signatures; set invalidateSignatures to true to allow it', 'signed-document');
      }
    }
    // New objects, then the Length objects of produced streams, are numbered above every number the source uses; the limit is checked before the save hook and the page box check serialize references to them.
    refuseObjectNumber(this.objects.size + this.objects.producedStreams.size - 1);
    const changes = new Map(this.objects.changes);
    const warnings: Array<SaveWarning> = recoverySaveWarnings(this.log);
    const lowerVersion = this.pdfx4Version && versionNumber(this.sourceStructure.headerVersion) > 16;
    if (lowerVersion || this.pdfx4CatalogLowered) {
      warnings.push({ code: 'version-lowered', detail: 'the PDF version was lowered to 1.6 for PDF/X-4 output' });
    }
    this.versionChange(changes, warnings);
    const fractionDigits = options.fractionDigits ?? DEFAULT_FRACTION_DIGITS;
    this.objects.saveHook?.(changes, { fractionDigits });
    validateSavedPageBoxes(this.objects.store, this.pages, { changes, fractionDigits }, warnings);
    const produced = numberStreams(this.objects.producedStreams, this.objects.size);
    chargeProducedImages(produced);
    const input = {
      store: this.objects.store,
      changes,
      trailerChanges: this.objects.trailerChanges,
      size: this.objects.size + produced.size,
      produced,
      structure: lowerVersion ? { ...this.sourceStructure, headerVersion: '1.6' } : this.sourceStructure,
      base: this.base,
      fractionDigits,
      maxTableGapEntries: count(options.maxTableGapEntries, 100_000, 'maxTableGapEntries'),
      maxGeneratedXrefEntries: count(options.maxGeneratedXrefEntries, 10_000_000, 'maxGeneratedXrefEntries'),
      fileIdentifier: options.fileIdentifier ?? 'derive',
      warnings,
      ...this.operationLimits,
      owner: this,
    };
    return mode === 'full' ? fullRewrite(input, generate) : incrementalSave(input);
  }

  catalog(): PdfDictionaryEntries {
    const root = this.sourceStructure.trailer.get(ROOT);
    const catalog = root?.kind === 'reference' ? this.get(root) : undefined;
    if (catalog?.kind !== 'dictionary') {
      throw new ParseError('the document catalog is not a dictionary', 0);
    }
    return catalog.entries;
  }
}

// Damage, as opposed to the unsupported features and generation mismatches the loader propagates.
const damaged = (error: unknown): error is ParseError => error instanceof ParseError && !(error instanceof GenerationMismatchError);

// Whether a page has no Resources, on itself or on an ancestor. A Resources value that does not parse or is not a dictionary is left to the page's readers, which report it on that page, and an object that does not parse is parsed once however many pages name it.
const resourcesAbsence = (store: ObjectResolver): ((entry: PageEntry) => boolean) => {
  // Pages share their ancestors' values, so each page tree node is read once however deep the tree is.
  const inheritance = createInheritedCache();
  return entry => {
    try {
      return inherited(store, entry, { key: RESOURCES, cache: inheritance }) === undefined;
    } catch (error: unknown) {
      if (damaged(error)) {
        return false;
      }
      throw error;
    }
  };
};

/**
 * Reads a PDF from its bytes, held as one array or as the segments of an earlier save, borrowing segments even in shared or resizable memory at their current lengths. A single array in shared or resizable memory is copied; stream data is read as a view or ordered spans of the input.
 * The document and its saves keep views of the bytes, which keep each whole buffer reachable, so the bytes must not change or be transferred while either is in use. Reading a borrowed buffer that was detached or shrunk below its retained range throws InvalidArgumentError with reason `detached-input`, including when a save reads its chunks.
 * Given a RandomAccessSource instead, the document reads the file on demand in pages of `sourcePageBytes`, keeping at most `sourceCacheBytes` of them, and reads the bytes of a stream only when they are used; every read of the same range must return the same bytes for as long as the document is in use. Such a document saves as a StreamedSavedPdf whose every read reads the bytes it keeps from the source again, the original file of an incremental update or the unchanged objects and the stream data of a full rewrite, so the source must keep returning them for as long as any save of the document is read, even after the document has been collected. Its pages can be copied and placed: stream data copied with `streamData: 'view'` stays in the source and is read whenever the target reads it, counted against this document's `maxSourceReadBytes` as an allowance of its own for each operation on the target, so the source must also keep returning those bytes for as long as such a target or its saves are read; `streamData: 'copy'` reads the data into the target during the call.
 * An input with a `read` property is read as a RandomAccessSource; one without a `byteLength` that is a non-negative safe integer, whose `read` is not a function, or whose `maxReadBytes` is not a safe integer of at least `sourcePageBytes`, throws InvalidArgumentError with reason `random-access-source`. A `read` that throws refuses the read with ResourceLimitError reason `source-read-failed`, the thrown value as `cause`; one that returns anything other than the number of bytes asked for, a promise included, throws InvalidArgumentError with reason `source-read-result`; and one that reads the document or the source again is refused with reason `source-read-reentry`, which leaving `read` refuses the read as any other throw does. A read past the operation's `maxSourceReadBytes` is refused before its array is allocated, with ResourceLimitError reason `max-source-read-bytes`. A read whose array cannot be allocated is refused before the source is asked, with ResourceLimitError reason `source-read-allocation-failed` and the engine's RangeError as `cause`; one longer than the source's `maxReadBytes` is refused before that, with reason `max-read-bytes`.
 * Objects are normally parsed on demand. Damage of the kinds `LoadWarningCode` names is repaired and reported as a load warning; cross-reference data that does not describe the file is rebuilt by scanning it, as far as `headerValidation` checks it at load.
 * A page whose Resources does not parse or is not a dictionary loads, and reading its resources throws ParseError. Content interpretation and inspection report one that does not parse or is neither a dictionary nor a stream on that page, and comparison reports one that does not parse as undecodable, compares no resources on that page, and compares its fonts as if that page had none.
 * Reconstruction skips unreadable objects, object streams and members, reports load warnings, and reads references to absent objects as null; resource limits still throw ResourceLimitError.
 * Encrypted documents throw EncryptedDocumentError.
 */
export const loadDocument = (input: Uint8Array | ReadonlyArray<Uint8Array> | RandomAccessSource, options: LoadOptions = {}): LoadedDocument =>
  loadDocumentHeld(input, options);

/** Loads as loadDocument does, counting what the load holds in `held` when it is given, in place of a ledger bounded by `maxLoadHeldBytes`. Internal: not exported from the package. */
export const loadDocumentHeld = (
  input: Uint8Array | ReadonlyArray<Uint8Array> | RandomAccessSource,
  options: LoadOptions = {},
  held?: HeldBytes,
): LoadedDocument => {
  const maxSourceReadBytes = unboundedCount(options.maxSourceReadBytes, 'maxSourceReadBytes');
  const maxHeldBytes = unboundedCount(options.maxHeldBytes, 'maxHeldBytes');
  // Absent or null, from an untyped caller, it takes maxHeldBytes, as maxLoadProcessedBytes takes maxProcessedBytes.
  const givenLoadHeld: unknown = options.maxLoadHeldBytes;
  const maxLoadHeldBytes = givenLoadHeld === undefined || givenLoadHeld === null ? maxHeldBytes : unboundedCount(options.maxLoadHeldBytes, 'maxLoadHeldBytes');
  const loadHeld =
    held ??
    (maxLoadHeldBytes === Number.POSITIVE_INFINITY ? undefined : new HeldBytes({ maxBytes: maxLoadHeldBytes, reason: 'max-held-bytes', call: 'loadDocument' }));
  // What the source's reads count against when an operation on another document makes them, which holds neither the source's pages nor the document.
  const allowance: SourceAllowance = { maxSourceReadBytes };
  const source = new ByteSource(input, isOfferedSource(input) ? sourcePaging(options, allowance) : undefined);
  registerSourceOwner(source, allowance);
  const limits = {
    maxProcessedBytes: count(options.maxProcessedBytes, defaultMaxProcessedBytes(source.length), 'maxProcessedBytes'),
    maxImageBytes: count(options.maxImageBytes, defaultMaxImageBytes(source.length), 'maxImageBytes'),
    maxSourceReadBytes,
    stops: stopChecks(options.shouldStop),
  };
  const maxLoadProcessedBytes = count(options.maxLoadProcessedBytes, limits.maxProcessedBytes, 'maxLoadProcessedBytes');
  // The exhaustion message names the option that set the load's allowance, so it names maxProcessedBytes when maxLoadProcessedBytes defaulted to it.
  const processedBytesOption = options.maxLoadProcessedBytes === undefined ? 'maxProcessedBytes' : 'maxLoadProcessedBytes';
  // The source stands for the document until it exists, so a load made inside another document's operation has its own budget. The load spends its own allowance, and the document keeps `limits` for every later call.
  return withOperation([source], { ...limits, maxProcessedBytes: maxLoadProcessedBytes, processedBytesOption }, () => {
    const document = load(source, { options, limits, maxLoadProcessedBytes, maxHeldBytes, maxLoadHeldBytes, held: loadHeld });
    registerSourceOwner(document, allowance);
    return document;
  });
};

const load = (
  source: ByteSource,
  {
    options,
    limits,
    maxLoadProcessedBytes,
    maxHeldBytes,
    maxLoadHeldBytes,
    held,
  }: {
    options: LoadOptions;
    limits: LoadedParts['limits'];
    maxLoadProcessedBytes: number;
    maxHeldBytes: number;
    maxLoadHeldBytes: number;
    held: HeldBytes | undefined;
  },
): LoadedDocument => {
  // One index of the source's endstream keywords and runs of white space serves the cross-reference streams and the document's reads.
  const endstreams = new EndstreamIndex(source);
  return held === undefined
    ? loadParts(source, endstreams, { options, limits, maxLoadProcessedBytes, maxHeldBytes, maxLoadHeldBytes })
    : holdLoad(held, source, endstreams, () => loadParts(source, endstreams, { options, limits, maxLoadProcessedBytes, maxHeldBytes, maxLoadHeldBytes }));
};

const loadParts = (
  source: ByteSource,
  endstreams: EndstreamIndex,
  {
    options,
    limits,
    maxLoadProcessedBytes,
    maxHeldBytes,
    maxLoadHeldBytes,
  }: { options: LoadOptions; limits: LoadedParts['limits']; maxLoadProcessedBytes: number; maxHeldBytes: number; maxLoadHeldBytes: number },
): LoadedDocument => {
  const session: LoadSession = {
    source,
    log: new LoadLog(),
    options: { ...sessionOptions(options, source.length), endstreams },
    names: new Map(),
  };
  const { log } = session;
  const maxPageTreeDepth = count(options.maxPageTreeDepth, 256, 'maxPageTreeDepth');
  const header = locateHeader(session.source);
  if (header !== undefined && header.offset > 0) {
    log.warn({ code: 'junk-before-header', detail: `${String(header.offset)} bytes precede the header`, offset: 0 });
  }
  // What loading reads past the catalog: the page tree and each page's Resources.
  const readPages = (store: ObjectStore, trailer: PdfDictionaryEntries, warn: (warning: LoadWarning) => void): Array<PageEntry> => {
    const root = trailer.get(ROOT);
    const catalog = root?.kind === 'reference' ? store.resolve(root.objectNumber, root.generation) : undefined;
    if (catalog?.kind !== 'dictionary') {
      throw new ParseError('the document catalog is not a dictionary', 0);
    }
    const pages = enumeratePages(store, catalog.entries.get(PAGES), {
      pageCountMismatch: options.pageCountMismatch ?? 'error',
      maxPageTreeDepth,
      warn,
    });
    const absent = resourcesAbsence(store);
    for (const entry of pages) {
      // ISO 32000-1:2008, Table 30, Resources: "(Required; inheritable)"; many writers omit it for pages that need no resources, which reads as an empty dictionary.
      if (absent(entry)) {
        warn({
          code: 'resources-missing',
          detail: `page ${String(entry.reference.objectNumber)} has no Resources, on itself or on an ancestor`,
          objectNumber: entry.reference.objectNumber,
        });
      }
    }
    return pages;
  };
  // Under headerValidation 'on-read', the reading of the cross-reference data reads the pages of each store it builds, so that an entry they read that does not hold its object refuses that reading; the load keeps what the reads of the store it uses gave, and reports their warnings, held as HeldWarnings holds them, and damage once it has that store.
  let probed:
    | { readonly store: ObjectStore; readonly warnings: HeldWarnings; readonly pages: Array<PageEntry> | undefined; readonly error?: ParseError }
    | undefined;
  const probe: LoadPathProbe = (store, trailer) => {
    const warnings = new HeldWarnings();
    try {
      probed = {
        store,
        warnings,
        pages: readPages(store, trailer, warning => {
          warnings.add(warning);
        }),
      };
    } catch (error: unknown) {
      if (!(error instanceof ParseError)) {
        throw error;
      }
      probed = { store, warnings, pages: undefined, error };
    }
  };
  let read: ReadStructure | undefined;
  let reason = 'no header';
  if (header !== undefined) {
    try {
      read = readFromChain(session, header, session.options.headerValidation === 'on-read' ? probe : undefined);
    } catch (error: unknown) {
      // Only damage leads to a reconstruction; pdfwright propagates encryption, resource limits, unsupported features and generation mismatches.
      if (!(error instanceof ParseError) || error instanceof GenerationMismatchError) {
        throw error;
      }
      reason = error.message;
    }
  }
  read ??= reconstruct(session, reason, header ?? { offset: 0, version: '' });
  const warn = (warning: LoadWarning): void => {
    log.warn(warning);
  };
  const kept = probed?.store === read.store ? probed : undefined;
  kept?.warnings.replay(warn);
  if (kept?.error !== undefined) {
    throw kept.error;
  }
  const pages = kept?.pages ?? readPages(read.store, read.structure.trailer, warn);
  let { status } = read.structure;
  if (status === 'intact' && log.tolerated) {
    status = 'tolerated';
  }
  // Read once loading has done all its charged work, since constructing the document charges nothing.
  const loadSpent = Object.freeze(operationSpent());
  return new LoadedPdf({
    read: { ...read, structure: { ...read.structure, status } },
    log,
    pages,
    maxNesting: session.options.maxNesting,
    maxDecodedBytes: session.options.maxDecodedBytes,
    limits,
    asciiOnlyColorants: options.colorantPolicy?.asciiOnly === true,
    documentLimits: Object.freeze({
      maxDecodedBytes: session.options.maxDecodedBytes,
      maxNesting: session.options.maxNesting,
      maxPageTreeDepth,
      maxObjectValues: session.options.maxObjectValues,
      maxTokenBytes: session.options.maxTokenBytes,
      maxObjectBytes: session.options.maxObjectBytes,
      maxObjectStreamMembers: session.options.maxObjectStreamMembers,
      maxPinnedObjectStreamBytes: session.options.maxPinnedObjectStreamBytes,
      maxProcessedBytes: limits.maxProcessedBytes,
      maxLoadProcessedBytes,
      maxImageBytes: limits.maxImageBytes,
      maxSourceReadBytes: limits.maxSourceReadBytes,
      maxRecoveredObjects: session.options.maxRecoveredObjects,
      maxHeldBytes,
      maxLoadHeldBytes,
    }),
    loadSpent,
    maxHeldBytes,
  });
};
