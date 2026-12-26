import type { CreatedMetadataOptions, SuppliedMetadata } from '../metadata/createdMetadata.ts';
import type { DocumentInfo } from '../metadata/documentInfo.ts';
import type { PdfDirectObject, PdfObject, PdfReference } from '../object/pdfObject.ts';
import type { PdfObject as PublicPdfObject } from '../object/publicObject.ts';
import type { StreamBytes } from '../object/streamBytes.ts';
import type { ObjectStreamMode } from '../save/objectStreamWriter.ts';
import type { BufferedSavedPdf } from '../write/savedPdf.ts';
import type { IndirectObject, PdfVersion } from '../write/writeDocument.ts';
import type { ContentBuilder } from './contentBuilder.ts';
import type { DocumentHost } from './documentHost.ts';
import type { FontNumbers, FontRecord, WritingMode } from './fontRecord.ts';
import type { FormCatalogEdit, FormObjects } from './formRecord.ts';
import type { ImageRecord, SoftMaskRecord } from './image.ts';
import type { DocumentPieceInfoInput, PieceInfoInput, PieceInfoRecord } from './pieceInfo.ts';
import type { PdfRect } from './rect.ts';
import type { GroupRecord, ImageObjectNumbers, ResourceNumbers, ResourceRecord } from './resourceRecord.ts';
import type { OptionalContentGroupRecord, OptionalContentOrderRecord, PdfOptionalContentGroup } from './writeOptionalContent.ts';

import { hexText } from '../bytes/hexText.ts';
import { pdfDateObject } from '../date/pdfDate.ts';
import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { ValidationError } from '../error/validationError.ts';
import { deflateZlib } from '../flate/deflate.ts';
import { streamMd5 } from '../hash/streamMd5.ts';
import { formatLength } from '../length/length.ts';
import { createdPacket, packetStream, validateCreatedMetadata } from '../metadata/createdMetadata.ts';
import { documentInfoDictionary } from '../metadata/documentInfo.ts';
import { DEFAULT_FRACTION_DIGITS } from '../number/formatNumber.ts';
import { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import { pdfArray, pdfDictionary, pdfInteger, pdfName, pdfReal, pdfReference } from '../object/pdfObject.ts';
import { retainStreamBytes, sameStreamBytes } from '../object/streamBytes.ts';
import { currentMeter, defaultMaxImageBytes, defaultMaxProcessedBytes, withOperation } from '../operation/operation.ts';
import { readObjectStreamMode } from '../save/objectStreamWriter.ts';
import { writeDocument } from '../write/writeDocument.ts';

import { createContentBuilder, isolateContent } from './contentBuilder.ts';
import { createDocumentHandles } from './documentHandles.ts';
import { dropAdded } from './dropAdded.ts';
import { registerFontHost, undoUnitsOnFailure } from './fontRecord.ts';
import { registerFormRecords } from './formRecord.ts';
import { groupObject } from './group.ts';
import { imageObject, softMaskObject } from './image.ts';
import { pieceInfoRecord } from './pieceInfo.ts';
import { rect } from './rect.ts';
import { checkpointResources, createContentHooks, createResourceRecord, resourceDictionary } from './resourceRecord.ts';
import {
  optionalContentGroupObject,
  optionalContentGroupState,
  optionalContentOrderRecord,
  optionalContentProperties,
  orderPlacedGroups,
} from './writeOptionalContent.ts';

/** Settings for a new PDF: five fractional digits by default, XMP with Info by default, and no ASCII-only colourant policy unless selected; XMP without modificationDate raises ValidationError reason `metadata-date-required` under ISO 32000-1:2008, 14.3–14.4. */
export interface DocumentOptions {
  /**
   * The PDF version the file header declares (ISO 32000-1:2008, 7.5.2), 1.7 by default; any other value throws InvalidArgumentError.
   * The document is not checked against it, so a lower version is for a caller that writes nothing later versions introduced: among what this package writes, a locked optional content group needs PDF 1.6 (8.11.4.3, Table 101) and an ICC-based colour space with a profile of version 4.1 or later needs PDF 1.6 or 1.7 (8.6.5.5, Table 67).
   */
  version?: PdfVersion;
  /** Decimal places for newly written reals, an integer from 0 to 10, rounded with ties to even; defaults to five. */
  fractionDigits?: number;
  /** Two file identifier byte strings written to the trailer. */
  fileIdentifier?: [Uint8Array, Uint8Array];
  /** Whether new colorant names must use ASCII bytes 0x21 through 0x7E, excluding spaces. */
  colorantPolicy?: { asciiOnly?: boolean };
  /** Information dictionary values for the new PDF. */
  info?: DocumentInfo;
  /** Info writes an agreeing XMP packet by default; { xmp: false } opts out. An XMP packet requires info.modificationDate. { packet } writes a packet of the caller's in its place, for a document without info: with it, InvalidArgumentError, since the two could disagree. */
  metadata?: CreatedMetadataOptions | SuppliedMetadata | { xmp: false };
}

/** Options for saving a created document. */
export interface CreatedSaveOptions {
  /** Defaults to 'preserve', which writes every object top-level and uses a classic cross-reference table. 'generate' packs eligible objects under ISO 32000-1:2008, 7.5.7 when the resulting file is readable by readers that limit object numbers based on file length. */
  readonly objectStreams?: ObjectStreamMode;
}

/** Defines required MediaBox and optional CropBox, BleedBox, TrimBox, ArtBox, and transparency group; each box must have nonzero area within MediaBox or raises ValidationError under ISO 32000-1:2008, 7.7.3.3, Table 30. */
export interface PageOptions {
  /** Required page boundary rectangle. */
  mediaBox: PdfRect;
  /** Optional visible page boundary. */
  cropBox?: PdfRect;
  /** Optional bleed boundary. */
  bleedBox?: PdfRect;
  /** Optional finished-page boundary. */
  trimBox?: PdfRect;
  /** Optional artwork boundary. */
  artBox?: PdfRect;
  /** Page transparency group and its compositing colour space. */
  group?: { colorSpace: 'DeviceCMYK' | 'DeviceRGB' | 'DeviceGray' };
}

/** Creates pages, plates, images, groups, optional content, objects, and page-piece data, then saves buffered bytes under ISO 32000-1:2008, 7.7–8.11 and 14.5. */
export interface PdfDocument extends DocumentHost {
  addPage: (options: PageOptions) => PdfPage;
  /**
   * Adds an indirect object, keeping the value and snapshotting a stream's span list.
   * Stream arrays in shared or resizable memory are copied. The fixed arrays are borrowed and must stay unchanged.
   * Invalid segmented data throws InvalidArgumentError with reason `invalid-stream-data`.
   */
  object: (value: PublicPdfObject) => PdfReference;
  pieceInfo: (input: DocumentPieceInfoInput) => void;
  /** Returns buffered chunks and reads only recognised option keys. Throws InvalidArgumentError with reason 'invalid-save-options' for a non-object argument other than undefined, or 'invalid-object-stream-mode' for an unsupported objectStreams value. */
  save: (options?: CreatedSaveOptions) => BufferedSavedPdf;
}

/** Draws content and writes page-piece data on a new page; content uses the page coordinates and `PieceInfoInput` requires a caller date under ISO 32000-1:2008, 7.7.3.3 and 14.5. */
export interface PdfPage {
  draw: (render: (content: ContentBuilder) => void) => void;
  pieceInfo: (input: PieceInfoInput) => void;
}

interface PageBuildContext {
  fractionDigits: number;
  contentStart: number;
  resourceNumbers: ResourceNumbers;
}

interface PageRecord extends ResourceRecord {
  options: PageOptions;
  contents: Array<Uint8Array>;
  pieceInfo?: PieceInfoRecord;
}

const normalize = (box: PdfRect): PdfRect => rect(...box);

const rounded = (box: PdfRect, fractionDigits: number): Array<number> => box.map(length => Number(formatLength(length, fractionDigits)));

const validateBox = (box: PdfRect, mediaBox: PdfRect, fractionDigits: number): void => {
  const [left, bottom, right, top] = rounded(box, fractionDigits);
  const [mediaLeft, mediaBottom, mediaRight, mediaTop] = rounded(mediaBox, fractionDigits);
  if (
    left === undefined ||
    bottom === undefined ||
    right === undefined ||
    top === undefined ||
    mediaLeft === undefined ||
    mediaBottom === undefined ||
    mediaRight === undefined ||
    mediaTop === undefined
  ) {
    throw new ValidationError('page box has missing coordinates');
  }
  if (left >= right || bottom >= top) {
    throw new ValidationError('page box has zero area after rounding; writer policy requires non-zero area');
  }
  if (left < mediaLeft || bottom < mediaBottom || right > mediaRight || top > mediaTop) {
    throw new ValidationError('page box extends beyond MediaBox; writer policy requires every effective box to fit inside it');
  }
};

// What a soft mask's samples are read by: masks alike in it, with the same encoded data, are one mask. DecodeParms of predictor 1 say what their absence does (ISO 32000-1:2008, 7.4.4.3, Table 8).
const softMaskLayout = ({ width, height, filter, decodeParms }: SoftMaskRecord): string =>
  JSON.stringify([
    width,
    height,
    filter,
    ...(decodeParms === undefined || decodeParms.predictor === 1
      ? []
      : [decodeParms.predictor, decodeParms.colors, decodeParms.bitsPerComponent, decodeParms.columns]),
  ]);

const allocateImageNumbers = (images: ReadonlyArray<ImageRecord>, firstNumber: number) => {
  let nextNumber = firstNumber;
  const numbersByImage = new Map<ImageRecord, ImageObjectNumbers>();
  const masks = new Map<string, Array<{ readonly data: StreamBytes; readonly number: number }>>();
  for (const image of images) {
    const numbers: ImageObjectNumbers = { parent: nextNumber };
    if (image.softMask !== undefined) {
      const mask = image.softMask;
      const key = `${hexText(streamMd5(mask.data))} ${softMaskLayout(mask)}`;
      const candidates = masks.get(key) ?? [];
      const shared = candidates.find(candidate => sameStreamBytes(candidate.data, mask.data));
      if (shared === undefined) {
        numbers.mask = nextNumber++;
        candidates.push({ data: mask.data, number: numbers.mask });
        masks.set(key, candidates);
      } else {
        numbers.mask = shared.number;
      }
      numbers.parent = nextNumber;
    }
    nextNumber++;
    numbersByImage.set(image, numbers);
  }
  return { numbers: numbersByImage, nextNumber };
};

const appendImageObjects = (objects: Array<IndirectObject>, images: ReadonlyArray<ImageRecord>, numbersByImage: Map<ImageRecord, ImageObjectNumbers>): void => {
  const emittedMasks = new Set<number>();
  for (const image of images) {
    const numbers = numbersByImage.get(image);
    if (numbers === undefined) {
      throw new ValidationError('image reference is missing');
    }
    if (image.softMask !== undefined) {
      if (numbers.mask === undefined) {
        throw new ValidationError('soft mask reference is missing');
      }
      if (!emittedMasks.has(numbers.mask)) {
        objects.push({ objectNumber: numbers.mask, generation: 0, value: softMaskObject(image.softMask) });
        emittedMasks.add(numbers.mask);
      }
    }
    objects.push({ objectNumber: numbers.parent, generation: 0, value: imageObject(image, numbers.mask) });
  }
};

const allocateGroupNumbers = (groups: ReadonlyArray<GroupRecord>, firstNumber: number): Map<GroupRecord, number> => {
  let nextNumber = firstNumber;
  const numbers = new Map<GroupRecord, number>();
  for (const group of groups) {
    numbers.set(group, nextNumber++);
  }
  return numbers;
};

// Fonts some page or group draws, in the order embedFont added them; a font no content draws is not written. Each drawn font's block starts with the Type 0 font of its horizontal handle when content draws that, else of its vertical one, and the vertical Type 0 font of a font drawn both ways follows every block, so a document that draws only horizontal handles numbers its fonts as it would without vertical writing.
const allocateFontNumbers = (fonts: ReadonlyArray<FontRecord>, users: ReadonlyArray<ResourceRecord>, firstNumber: number) => {
  const drawn = new Map<FontRecord, Set<WritingMode>>();
  for (const user of users) {
    for (const face of user.fonts.keys()) {
      const modes = drawn.get(face.font) ?? new Set();
      modes.add(face.writingMode);
      drawn.set(face.font, modes);
    }
  }
  const numbers = new Map<FontRecord, FontNumbers>();
  let nextNumber = firstNumber;
  for (const font of fonts) {
    const modes = drawn.get(font);
    if (modes !== undefined) {
      const first = nextNumber;
      numbers.set(font, modes.has('horizontal') ? { first, horizontal: first, vertical: undefined } : { first, horizontal: undefined, vertical: first });
      nextNumber += font.objectCount;
    }
  }
  for (const [font, fontNumbers] of numbers) {
    if (fontNumbers.horizontal !== undefined && drawn.get(font)?.has('vertical') === true) {
      numbers.set(font, { ...fontNumbers, vertical: nextNumber++ });
    }
  }
  return { numbers, nextNumber };
};

const pageObject = (record: PageRecord, context: PageBuildContext): PdfDirectObject => {
  const page = record.options;
  // ISO 32000-1:2008, 7.7.3.3, Table 30 makes MediaBox required and Contents optional; an absent Contents means an empty page.
  const entries = new PdfDictionaryEntries([
    [pdfName('Type').bytes, pdfName('Page')],
    [pdfName('Parent').bytes, pdfReference(2, 0)],
    [pdfName('MediaBox').bytes, pdfArray(page.mediaBox.map(length => pdfReal(length)))],
  ]);
  if (record.pieceInfo !== undefined) {
    // ISO 32000-1:2008, 7.7.3.3, Table 30 requires page LastModified when PieceInfo is present.
    entries.set(pdfName('LastModified').bytes, pdfDateObject(record.pieceInfo.lastModified));
    entries.set(pdfName('PieceInfo').bytes, record.pieceInfo.value);
  }
  if (page.group !== undefined) {
    // ISO 32000-1:2008, 11.4.7 recommends an explicit blending colour space for a page transparency group.
    const group = new PdfDictionaryEntries([
      [pdfName('S').bytes, pdfName('Transparency')],
      [pdfName('CS').bytes, pdfName(page.group.colorSpace)],
    ]);
    entries.set(pdfName('Group').bytes, pdfDictionary(group));
  }
  const resources = resourceDictionary(record, context.resourceNumbers);
  if (resources !== undefined) {
    entries.set(pdfName('Resources').bytes, resources);
  }
  for (const [key, box] of [
    ['CropBox', page.cropBox],
    ['BleedBox', page.bleedBox],
    ['TrimBox', page.trimBox],
    ['ArtBox', page.artBox],
  ] as const) {
    if (box !== undefined) {
      entries.set(pdfName(key).bytes, pdfArray(box.map(length => pdfReal(length))));
    }
  }
  const references = record.contents.map((_, index) => pdfReference(context.contentStart + index, 0));
  if (references.length === 1) {
    const [reference] = references;
    if (reference !== undefined) {
      entries.set(pdfName('Contents').bytes, reference);
    }
  } else if (references.length > 1) {
    entries.set(pdfName('Contents').bytes, pdfArray(references));
  }
  return pdfDictionary(entries);
};

const documentVersion = (value: unknown): PdfVersion => {
  const version = value === undefined ? '1.7' : value;
  if (version !== '1.5' && version !== '1.6' && version !== '1.7') {
    throw new InvalidArgumentError('the version of a new document must be 1.5, 1.6 or 1.7', undefined, 'options.version');
  }
  return version;
};

/** Creates a new PDF document with pages and resources supplied by the caller. */
export const createDocument = (options: DocumentOptions = {}): PdfDocument => {
  const version = documentVersion(options.version);
  const metadata = options.metadata ?? (options.info === undefined ? undefined : ({ xmp: true } as const));
  if (metadata !== undefined && 'packet' in metadata) {
    if (options.info !== undefined) {
      throw new InvalidArgumentError('a supplied XMP packet is for a document without info', undefined, 'options.metadata');
    }
  } else if (metadata?.xmp === true) {
    validateCreatedMetadata(options.info, metadata);
  }
  const pages: Array<PageRecord> = [];
  const callerObjects: Array<PdfObject> = [];
  const optionalContentGroups: Array<OptionalContentGroupRecord> = [];
  let optionalContentOrder: OptionalContentOrderRecord | undefined;
  // Whether a created group of each name is hidden or locked, for the refusal of equal names in different states.
  const optionalContentNames = new Map<string, boolean>();
  let documentPieceInfo: PieceInfoRecord | undefined;
  const limits = { maxProcessedBytes: defaultMaxProcessedBytes(0), maxImageBytes: defaultMaxImageBytes(0) };
  const fractionDigits = options.fractionDigits ?? DEFAULT_FRACTION_DIGITS;
  const handles = createDocumentHandles({
    fractionDigits,
    asciiOnlyColorants: options.colorantPolicy?.asciiOnly === true,
    object: value => document.object(value),
  });
  const { records, images, groups } = handles;

  const document: PdfDocument = {
    optionalContentGroup: (name, groupOptions): PdfOptionalContentGroup => {
      const object = optionalContentGroupObject(name);
      const { visible, locked } = optionalContentGroupState(groupOptions);
      const altered = !visible || locked;
      const earlier = optionalContentNames.get(name);
      if (earlier !== undefined && (earlier || altered)) {
        throw new ValidationError(
          'an optional content group with the name of an earlier group must be visible and unlocked, as must the earlier group',
          'optional-content-duplicate',
        );
      }
      const reference = document.object(object);
      const handle: PdfOptionalContentGroup = Object.freeze({ kind: 'PdfOptionalContentGroup' });
      records.optionalContentGroups.set(handle, reference);
      optionalContentGroups.push({ reference, visible, locked });
      optionalContentNames.set(name, altered);
      return handle;
    },
    optionalContentOrder: (order): void => {
      optionalContentOrder = optionalContentOrderRecord(order, records);
    },
    iccBased: handles.iccBased,
    shading: handles.shading,
    object: (value): PdfReference => {
      return withOperation([document], limits, () => {
        const meter = currentMeter();
        const reference = pdfReference(callerObjects.length + 3, 0);
        callerObjects.push(value.kind === 'stream' ? { ...value, data: retainStreamBytes(value.data, meter) } : value);
        return reference;
      });
    },
    pieceInfo: (input): void => {
      const modificationDate = options.info?.modificationDate;
      if (modificationDate === undefined) {
        throw new ValidationError('document PieceInfo requires info.modificationDate');
      }
      documentPieceInfo = pieceInfoRecord(modificationDate, input.data);
    },
    group: handles.group,
    image: handles.image,
    separation: handles.separation,
    addPage: (page: PageOptions): PdfPage => {
      const normalized: PageOptions = { mediaBox: normalize(page.mediaBox) };
      if (page.cropBox !== undefined) {
        normalized.cropBox = normalize(page.cropBox);
      }
      if (page.bleedBox !== undefined) {
        normalized.bleedBox = normalize(page.bleedBox);
      }
      if (page.trimBox !== undefined) {
        normalized.trimBox = normalize(page.trimBox);
      }
      if (page.artBox !== undefined) {
        normalized.artBox = normalize(page.artBox);
      }
      if (page.group !== undefined) {
        normalized.group = { ...page.group };
      }
      // ISO 32000-1:2008, 7.7.3.3, Table 30 defaults CropBox to MediaBox and the other production boxes to CropBox.
      const cropBox = normalized.cropBox ?? normalized.mediaBox;
      for (const box of [normalized.mediaBox, cropBox, normalized.bleedBox ?? cropBox, normalized.trimBox ?? cropBox, normalized.artBox ?? cropBox]) {
        validateBox(box, normalized.mediaBox, fractionDigits);
      }
      const record: PageRecord = { options: normalized, contents: [], ...createResourceRecord() };
      pages.push(record);
      // The draws of the page in progress, each inside the one before.
      let drawing = 0;
      return {
        draw: (render): void => {
          // Writer policy: without a page group the blending space is the device's own, and print devices are DeviceCMYK.
          const commitResources: Array<() => void> = [];
          const hooks = createContentHooks(record, records, {
            blendingSpace: normalized.group?.colorSpace ?? 'DeviceCMYK',
            useResource: use => {
              if (!use.drawn) {
                commitResources.push(() => {
                  use.drawn = true;
                });
              }
            },
          });
          hooks.maxDepth = 27;
          const session = createContentBuilder(fractionDigits, hooks);
          // A draw that fails leaves nothing in the page's resources, unless other content of the page may name what was registered since: a draw it made on this page that committed, or one it runs inside, whose content can be drawn on meanwhile. The committed one may name a font only when it showed text, and then the fonts keep their units too.
          const forgetResources = checkpointResources(record);
          const forgetFonts = dropAdded(record.fonts);
          const drawn = record.contents.length;
          const outermost = drawing === 0;
          const { draws } = handles.fontHost.commits;
          let data: Uint8Array;
          drawing++;
          try {
            data = undoUnitsOnFailure(handles.fontHost, 'draw', () => {
              render(session.content);
              return session.finish().data;
            });
          } catch (error: unknown) {
            if (outermost && record.contents.length === drawn) {
              forgetResources();
            } else if (handles.fontHost.commits.draws === draws) {
              forgetFonts();
            }
            throw error;
          } finally {
            drawing--;
          }
          record.contents.push(isolateContent(data));
          for (const commit of commitResources) {
            commit();
          }
        },
        pieceInfo: (input): void => {
          record.pieceInfo = pieceInfoRecord(input.lastModified, input.data);
        },
      };
    },
    save: (saveOptions): BufferedSavedPdf => {
      const objectStreams = readObjectStreamMode(saveOptions);
      const catalog = new PdfDictionaryEntries([
        [pdfName('Type').bytes, pdfName('Catalog')],
        [pdfName('Pages').bytes, pdfReference(2, 0)],
      ]);
      if (documentPieceInfo !== undefined) {
        catalog.set(pdfName('PieceInfo').bytes, documentPieceInfo.value);
      }
      if (optionalContentGroups.length > 0) {
        catalog.set(pdfName('OCProperties').bytes, optionalContentProperties(optionalContentGroups, optionalContentOrder));
      }
      const pageStart = callerObjects.length + 3;
      const kids = pages.map((_, index) => pdfReference(index + pageStart, 0));
      const pageTree = new PdfDictionaryEntries([
        [pdfName('Type').bytes, pdfName('Pages')],
        [pdfName('Kids').bytes, pdfArray(kids)],
        [pdfName('Count').bytes, pdfInteger(pages.length)],
        [pdfName('Resources').bytes, pdfDictionary()],
      ]);
      const objects: Array<IndirectObject> = [
        { objectNumber: 1, generation: 0, value: pdfDictionary(catalog) },
        { objectNumber: 2, generation: 0, value: pdfDictionary(pageTree) },
      ];
      for (let index = 0; index < callerObjects.length; index++) {
        const value = callerObjects[index];
        if (value !== undefined) {
          objects.push({ objectNumber: index + 3, generation: 0, value });
        }
      }
      const contentStart = pageStart + pages.length;
      const imageStart = contentStart + pages.reduce((sum, page) => sum + page.contents.length, 0);
      const imageAllocation = allocateImageNumbers(images, imageStart);
      const imageNumbers = imageAllocation.numbers;
      const groupNumbers = allocateGroupNumbers(groups, imageAllocation.nextNumber);
      const { numbers: fontNumbers, nextNumber: formStart } = allocateFontNumbers(
        handles.fontHost.fonts,
        [...pages, ...groups],
        imageAllocation.nextNumber + groups.length,
      );
      const resourceNumbers: ResourceNumbers = {
        imageNumbers,
        groupNumbers,
        fontNumbers,
        formNumbers: new Map(),
        copiedNumbers: new Map(),
        registeredOptionalContent: new Set(),
      };
      const formObjects: Array<PdfObject> = [];
      let nextFormNumber = formStart;
      const formWriter: FormObjects = {
        copies: resourceNumbers.copiedNumbers,
        registered: resourceNumbers.registeredOptionalContent,
        catalogEdits: new Set<FormCatalogEdit>(),
        // The document is written outside any operation, so the forms' data still in a paged source is read as they are built.
        sourceData: 'read',
        reserve: () => nextFormNumber++,
        write: (number, value) => {
          formObjects[number - formStart] = value;
        },
      };
      const resolve = (number: number): PdfObject | undefined => (number < pageStart ? callerObjects[number - 3] : formObjects[number - formStart]);
      // Building the forms and editing the catalog for them is one operation, so that the reads of every form's data from a paged source share one allowance of that source.
      withOperation([document], limits, () => {
        for (const record of [...pages, ...groups]) {
          for (const [form, use] of record.forms) {
            if (use.drawn && !resourceNumbers.formNumbers.has(form)) {
              resourceNumbers.formNumbers.set(form, form.build(formWriter));
            }
          }
          for (const [target, use] of record.optionalContentGroups) {
            if (use.drawn && target.kind === 'placed') {
              target.register(formWriter);
            }
          }
        }
        for (const update of formWriter.catalogEdits) {
          update(catalog, {
            generationOf: number => (resolve(number) === undefined ? undefined : 0),
            resolve: number => resolve(number) ?? { kind: 'null' },
          });
        }
      });
      orderPlacedGroups(catalog, optionalContentGroups, optionalContentOrder, resourceNumbers.copiedNumbers);
      let nextContentNumber = contentStart;
      for (let index = 0; index < pages.length; index++) {
        const record = pages[index];
        if (record === undefined) {
          continue;
        }
        const value = pageObject(record, { fractionDigits, contentStart: nextContentNumber, resourceNumbers });
        objects.push({ objectNumber: index + pageStart, generation: 0, value });
        nextContentNumber += record.contents.length;
      }
      for (const record of pages) {
        for (const data of record.contents) {
          // ISO 32000-1:2008, 7.4.4 identifies FlateDecode as the stream filter for zlib-compressed data.
          const dictionary = new PdfDictionaryEntries([[pdfName('Filter').bytes, pdfName('FlateDecode')]]);
          objects.push({ objectNumber: objects.length + 1, generation: 0, value: { kind: 'stream', dictionary, data: deflateZlib(data) } });
        }
      }
      appendImageObjects(objects, images, imageNumbers);
      for (const record of groups) {
        const number = groupNumbers.get(record);
        if (number === undefined) {
          throw new ValidationError('group reference is missing');
        }
        const resources = resourceDictionary(record, resourceNumbers) ?? pdfDictionary();
        objects.push({ objectNumber: number, generation: 0, value: groupObject(record.attributes, record.content, resources, record.pieceInfo) });
      }
      // Each font's subset tag is chosen apart from the tags of the fonts written before it, so the order fonts were embedded in decides any collision, and apart from the tags the document already holds, such as those of fonts copied into it.
      const taken = new Set<string>(handles.fontHost.existingTags);
      for (const [font, numbers] of fontNumbers) {
        const built = font.build(numbers, taken, fractionDigits);
        if (built.tag !== undefined) {
          taken.add(built.tag);
        }
        for (const [index, value] of built.objects.entries()) {
          objects.push({ objectNumber: numbers.first + index, generation: 0, value });
        }
        if (built.second !== undefined) {
          objects.push({ objectNumber: built.second.number, generation: 0, value: built.second.value });
        }
      }
      for (const [index, value] of formObjects.entries()) {
        objects.push({ objectNumber: formStart + index, generation: 0, value });
      }
      const trailer = new PdfDictionaryEntries([[pdfName('Root').bytes, pdfReference(1, 0)]]);
      if (options.info !== undefined) {
        const info = documentInfoDictionary(options.info);
        if (info.size > 0) {
          const number = objects.length + 1;
          objects.push({ objectNumber: number, generation: 0, value: pdfDictionary(info) });
          trailer.set(pdfName('Info').bytes, pdfReference(number, 0));
        }
      }
      const { info } = options;
      // ISO 32000-1:2008, Table 28, Metadata: the catalog names the document packet, the last object.
      const packetNumber = objects.length + 1;
      if (metadata !== undefined && 'packet' in metadata) {
        catalog.set(pdfName('Metadata').bytes, pdfReference(packetNumber, 0));
        objects.push({ objectNumber: packetNumber, generation: 0, value: packetStream(metadata.packet) });
      }
      if (metadata === undefined || 'packet' in metadata || !metadata.xmp || info === undefined) {
        return writeDocument(objects, trailer, { version, fractionDigits, fileIdentifier: options.fileIdentifier, objectStreams });
      }
      catalog.set(pdfName('Metadata').bytes, pdfReference(packetNumber, 0));
      const created = createdPacket({ objects, trailer, info, options: metadata, fileIdentifier: options.fileIdentifier, fractionDigits });
      objects.push({ objectNumber: packetNumber, generation: 0, value: created.packet });
      return writeDocument(objects, trailer, { version, fractionDigits, fileIdentifier: created.fileIdentifier, objectStreams });
    },
  };
  registerFontHost(document, handles.fontHost);
  registerFormRecords(document, records);
  return document;
};
