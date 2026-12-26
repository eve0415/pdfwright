import type { ColorSource } from '../color/createColorTransform.ts';
import type { Lut8LabEncoding } from '../color/pcs.ts';
import type { SpaceComponents } from '../content/inlineImageData.ts';
import type { DocumentInternals } from '../document/documentInternals.ts';
import type { LoadedDocument } from '../document/loadDocument.ts';
import type { PdfStream } from '../object/objectValues.ts';
import type { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import type { PdfDirectObject, PdfName, PdfObject, PdfReference } from '../object/pdfObject.ts';
import type { StreamBytes } from '../object/streamBytes.ts';
import type { CarrierContent, CarrierVisitor, Selection } from './carrierContents.ts';
import type { NamedInlineImage } from './inlineResources.ts';
import type { GrayFunctionPlan } from './luminosityShading.ts';
import type { Place, PlacedResources } from './resourcePlace.ts';
import type { OverprintNames, RewriteColorOptions } from './rewriteContent.ts';
import type { SourceSpace, SpaceCache } from './sourceSpace.ts';

import { hexText } from '../bytes/hexText.ts';
import { calibratedProfile } from '../color/calibratedSource.ts';
import { labToXyz } from '../color/pcs.ts';
import { sourceEvaluator } from '../color/profilePipeline.ts';
import { directValues, readContentByteSpans } from '../content/contentOperations.ts';
import { inlineSpaceComponents } from '../content/defaultColorSpace.ts';
import { unfilteredImageLengths } from '../content/inlineImageData.ts';
import { inlineImageParameters } from '../content/inlineImageParameters.ts';
import { NAMED_FAMILIES } from '../content/nameUses.ts';
import { SpaceReadings } from '../content/spaceReadings.ts';
import { allocateBytes } from '../error/allocation.ts';
import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { ParseError } from '../error/parseError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { UnsupportedFeatureError } from '../error/unsupportedFeatureError.ts';
import { ValidationError } from '../error/validationError.ts';
import { decodedBytes } from '../filter/readStream.ts';
import { deflateZlib } from '../flate/deflate.ts';
import { deflateStreamBytes } from '../flate/deflateStreamBytes.ts';
import { setFlateEncoded } from '../object/flateEncoded.ts';
import { dictionaryOf, latin1, nameEquals, nameOf, numberOf, referenceKey } from '../object/objectValues.ts';
import { PdfDictionaryEntries as Entries, readName } from '../object/pdfDictionaryEntries.ts';
import { pdfArray, pdfDictionary, pdfInteger, pdfName, pdfReal } from '../object/pdfObject.ts';
import { inMemory } from '../object/publicObject.ts';
import { memoryStreamBytes } from '../object/streamBytes.ts';
import { chargeItems } from '../operation/itemWork.ts';
import { chargeImage } from '../operation/operation.ts';

import { selections } from './carrierContents.ts';
import { stencilRow } from './convertImages.ts';
import { deleteDiscarded, discardedFunctionObjects } from './discardedObjects.ts';
import { grayImageRow, imageByteRows } from './imageRows.ts';
import { numbersIn } from './indirectNumbers.ts';
import { addInlineXObjects } from './inlineResources.ts';
import { jpxColorFamily } from './jpxColor.ts';
import { deviceRgbLuminosity, rewriteDeviceRgbLuminosity } from './luminosityContent.ts';
import { grayInlineImage } from './luminosityInline.ts';
import { grayFunctionShading } from './luminosityShading.ts';
import { addOverprintStates, chooseOverprintNames } from './overprintResources.ts';
import { addPatternSpace, patternSpaceIn } from './patternSpaces.ts';
import { dictionaryAt, placeKey, placeOf, PlaceEdits } from './resourcePlace.ts';
import { REWRITE_MAX_NESTING, rewriteContentColors } from './rewriteContent.ts';
import { resolveSourceSpace, spaceCache, spaceKey } from './sourceSpace.ts';

type ToGray = (values: ReadonlyArray<number>) => number;

/** How a mask group turns RGB colours into gray, with text that two of them share only when they turn every colour into the same gray. */
interface Gray {
  readonly key: string;
  readonly convert: ToGray;
}

/** The transparency group of a soft mask. */
interface GroupForm {
  readonly reference: PdfReference;
  readonly form: PdfStream;
  readonly group: PdfDictionaryEntries;
  /** The resources its names resolve in: its own, or those of the content that selects the mask. */
  readonly resources: PlacedResources;
  /** Whether they are not its own. */
  readonly inherits: boolean;
}

/** A mask group whose content becomes DeviceGray, for a luminosity mask in RGB. */
interface GrayGroup extends GroupForm {
  readonly outputSpace: 'DeviceGray';
  readonly data: StreamBytes;
  /** The new resources that its content needs, when it paints with any image, form or shading that gray ones replace. */
  readonly scope: GrayScope | undefined;
  /** How the backdrop colour of its masks, which is in its colour space, becomes gray. */
  readonly backdrop: ToGray;
}

/** A mask group whose content becomes DeviceCMYK, for an alpha mask in RGB. */
interface CmykGroup extends GroupForm {
  readonly outputSpace: 'DeviceCMYK';
  readonly data: StreamBytes;
  /** The name of the Pattern space over DeviceCMYK that its content selects, when its resources hold a Pattern space whose colours conversion turns into DeviceCMYK. */
  readonly patternSpace: PdfName | undefined;
  readonly overprintNames: OverprintNames | undefined;
  readonly newInlineImages: ReadonlyArray<NamedInlineImage>;
}

/** How the inline images of a group read with the sizes that its resources give the spaces they name. */
interface ImageReading {
  /** Where the data of each ends, which is all that the sizes decide about the operators of the content. */
  readonly ends: string;
  /** Whether every image has as many samples as its size asks for, so that every reader ends its data there, or some have too many, or too few or no known size, so that readers can take what follows for samples. */
  readonly fit: 'exact' | 'long' | 'short';
}

/** The group of an alpha mask with the resources that its names resolve in, as it reads with them. */
interface AlphaReading extends ImageReading {
  readonly groupForm: GroupForm;
}

type MaskGroup = GrayGroup | CmykGroup;

interface GrayImage {
  readonly stream: PdfStream;
  /** The stencil that replaces a colour-key mask, written beside the gray image. */
  readonly stencil: PdfStream | undefined;
}

/** A form XObject that mask content draws, converted to gray as a new object. */
interface GrayForm {
  readonly reference: PdfReference;
  readonly data: StreamBytes;
  readonly scope: GrayScope | undefined;
  /** How many levels of forms nest below it. */
  readonly height: number;
}

interface GrayShading {
  readonly dictionary: PdfDictionaryEntries;
  readonly functionPlan: GrayFunctionPlan | undefined;
  readonly data: StreamBytes | undefined;
}

type GrayXObject = { readonly kind: 'image'; readonly image: GrayImage } | { readonly kind: 'form'; readonly form: GrayForm };

/** One entry of a resource category, and what replaces it, or undefined for one that stays as it is. */
interface Replacement<Value> {
  readonly name: Uint8Array;
  readonly value: Value | undefined;
}

/** A resource dictionary as gray mask content uses it: every group and form that names it is given one copy, in which the entries that any of them paints with are replaced by gray ones. */
interface GrayScope {
  readonly resources: PlacedResources;
  /** The names that content was found to paint with, in hexadecimal. */
  readonly xobjects: Map<string, Replacement<GrayXObject>>;
  readonly shadings: Map<string, Replacement<GrayShading>>;
  /** How many groups and forms are given the copy. */
  users: number;
}

/** A selection of an alpha mask, which the content with object number `content` makes with the resources at `place`, by `placeKey`, and how its group reads with them. */
interface MaskSelection {
  readonly content: number;
  readonly place: string;
  readonly reading: AlphaReading;
}

/** A soft-mask dictionary, whose entries follow what becomes of its group. */
interface MaskUse {
  readonly place: Place;
  readonly group: number;
  readonly subtype: 'Luminosity' | 'Alpha';
}

export interface LuminosityPreparation {
  /** Mask groups that only masks use; a group that is also drawn keeps its own group conversion, because its mask gets a copy. */
  readonly groupNumbers: ReadonlySet<number>;
  readonly changed: number;
  readonly kept: number;
  readonly approximated: number;
  /** The refusal of paint a gray mask group cannot keep, which the caller raises once the passes that check that paint have run. */
  readonly refusal: UnsupportedFeatureError | undefined;
  apply: () => void;
}

export interface LuminosityScan {
  /** Plans the groups of the masks that the visited contents select. */
  readonly visitor: CarrierVisitor;
  /** What the visit planned, once every content is visited. */
  readonly prepare: () => LuminosityPreparation;
}

interface MaskScan {
  readonly document: LoadedDocument;
  readonly internals: DocumentInternals;
  readonly options: RewriteColorOptions;
  /** The planned groups, by `groupKey`, the first of each object. */
  readonly groups: Map<string, MaskGroup>;
  /**
   * How the group of each alpha mask reads, by its object number, or what kept it from being read.
   * A group without resources of its own takes those of the content that selects the mask, and the sizes they give the spaces its inline images name decide where those end (ISO 32000-1:2008, 8.9.7), so it is read once for each. A luminosity group with an image in a named space is refused whatever its size.
   */
  readonly alphaReadings: Map<number, SpaceReadings<AlphaReading | ParseError>>;
  /** What selects each dictionary of an alpha mask whose group reads apart with other sizes, by `placeKey`. */
  readonly selected: Map<string, Array<MaskSelection>>;
  /** Every soft-mask dictionary met, by `placeKey`, so that each one that names a converted group follows it, whether or not content selects it. */
  readonly masks: Map<string, MaskUse>;
  readonly kept: Set<number>;
  readonly approximated: Set<number>;
  /** The object numbers of the tiling patterns, glyphs and appearances visited. */
  readonly carriers: Set<number>;
  /** The object number of each page visited, with the `placeKey` of its resources. */
  readonly pages: Map<number, string>;
  /** The XObjects each visited page, form or carrier draws with Do, by object number. */
  readonly draws: Map<number, Set<number>>;
  readonly refusals: Array<UnsupportedFeatureError>;
  readonly spaces: SpaceCache;
  /** The conversions of colorimetric RGB spaces to gray, by `Gray.key`. */
  readonly grays: Map<string, Gray>;
  /** The gray scopes, forms, images and shadings planned, by what they are made from, so that each is made and written once however many contents paint with it. */
  readonly scopes: Map<string, GrayScope>;
  readonly forms: Map<string, GrayForm>;
  readonly images: Map<string, GrayImage | undefined>;
  readonly shadings: Map<string, GrayShading>;
}

const EXT_G_STATE = pdfName('ExtGState').bytes;
const XOBJECT = pdfName('XObject').bytes;
const SUBTYPE = pdfName('Subtype').bytes;
const RESOURCES = pdfName('Resources').bytes;
const GROUP = pdfName('Group').bytes;
const COLOR_SPACE = pdfName('CS').bytes;
const MASK = pdfName('SMask').bytes;
const MATTE = pdfName('Matte').bytes;
const MASK_SUBTYPE = pdfName('S').bytes;
const MASK_GROUP = pdfName('G').bytes;
const BACKDROP = pdfName('BC').bytes;
const FILTER = pdfName('Filter').bytes;
const COLOR_SPACE_ENTRY = pdfName('ColorSpace').bytes;
const FUNCTION = pdfName('Function').bytes;
const SHADING = pdfName('Shading').bytes;
const WIDTH = pdfName('Width').bytes;
const HEIGHT = pdfName('Height').bytes;
const BITS = pdfName('BitsPerComponent').bytes;
const DECODE = pdfName('Decode').bytes;
const COLOR_KEY = pdfName('Mask').bytes;
const IMAGE_MASK = pdfName('ImageMask').bytes;
const TYPE = pdfName('Type').bytes;

/** The most conversions of colorimetric spaces to gray one scan keeps, each of which can hold the tables of a profile. */
const MAX_GRAYS = 32;

const DEVICE_GRAY: Gray = { key: 'device', convert: deviceRgbLuminosity };

const groupKey = (number: number, outputSpace: MaskGroup['outputSpace']): string => `${String(number)} ${outputSpace}`;

const isDeviceRgb = (value: PdfObject | undefined): boolean => nameEquals(value, 'DeviceRGB') || nameEquals(value, 'RGB');

const spaceOf = (scan: MaskScan, color: PdfDirectObject, resources: PdfDictionaryEntries): SourceSpace =>
  resolveSourceSpace(scan.document, color, { resources, sourceRgbProfile: scan.options.sourceRgbProfile, cache: scan.spaces });

/** The device space that cs or CS selects by `name`, or undefined for any other space. */
const operandDeviceSpace = (scan: MaskScan, resources: PdfDictionaryEntries, name: Uint8Array): 'DeviceRGB' | 'DeviceGray' | undefined => {
  const { objects } = scan.internals;
  // ISO 32000-1:2008, 8.6.8, Table 74: any name but those of these families is one of a ColorSpace resource, and one that no resource defines is read as the device space it abbreviates.
  const spaces = NAMED_FAMILIES.has(latin1(name)) ? undefined : dictionaryOf(objects.deref(resources.get(COLOR_SPACE_ENTRY)));
  const resource = objects.deref(spaces?.get(name)) ?? { kind: 'name', bytes: name };
  // 8.6.3: a space without parameters is its name alone or an array that holds it.
  const space = resource.kind === 'array' && resource.items.length === 1 ? objects.deref(resource.items[0]) : resource;
  if (isDeviceRgb(space)) {
    return 'DeviceRGB';
  }
  return nameEquals(space, 'DeviceGray') || nameEquals(space, 'G') ? 'DeviceGray' : undefined;
};

const filterName = (value: PdfObject | undefined): string | undefined => {
  if (value?.kind === 'name') {
    return nameOf(value);
  }
  if (value?.kind === 'array') {
    return value.items.map(item => nameOf(item)).find(name => name === 'DCTDecode' || name === 'DCT' || name === 'JPXDecode');
  }
  return undefined;
};

const compressedRgbFilter = (filter: string | undefined): boolean => filter === 'DCTDecode' || filter === 'DCT' || filter === 'JPXDecode';

const isCompressedRgb = (scan: MaskScan, value: PdfDirectObject | undefined, resources: PdfDictionaryEntries): boolean => {
  const image = scan.internals.objects.deref(value);
  if (image?.kind !== 'stream' || !nameEquals(scan.internals.objects.deref(image.dictionary.get(SUBTYPE)), 'Image')) {
    return false;
  }
  const filter = filterName(scan.internals.objects.deref(image.dictionary.get(FILTER)));
  if (!compressedRgbFilter(filter)) {
    return false;
  }
  const color = image.dictionary.get(COLOR_SPACE_ENTRY);
  return color === undefined
    ? filter === 'JPXDecode' && jpxColorFamily(image.data, scan.internals.maxDecodedBytes) === 'rgb'
    : spaceOf(scan, color, resources).kind === 'rgb';
};

const spaceComponents = (scan: MaskScan, resources: PdfDictionaryEntries): SpaceComponents =>
  inlineSpaceComponents(
    value => scan.internals.objects.deref(value),
    () => resources,
  );

const checkCompressedRgbImages = (scan: MaskScan, bytes: StreamBytes, resources: PdfDictionaryEntries): void => {
  const category = scan.internals.objects.deref(resources.get(XOBJECT));
  const checked = new Set<string>();
  for (const operation of readContentByteSpans(bytes, scan.internals.maxNesting, undefined, spaceComponents(scan, resources))) {
    if (operation.operator === 'Do') {
      const [operand] = operation.operands;
      if (operand?.kind !== 'name' || category?.kind !== 'dictionary' || checked.has(hexText(operand.bytes))) {
        continue;
      }
      checked.add(hexText(operand.bytes));
      if (isCompressedRgb(scan, category.entries.get(operand.bytes), resources)) {
        throw new UnsupportedFeatureError('compressed RGB image in a luminosity mask', 'luminosity-compressed-rgb-image');
      }
    }
    if (operation.operator === 'BI' && operation.inlineImage !== undefined) {
      const parameters = inlineImageParameters(directValues(operation.inlineImage.parameters));
      const filter = filterName(parameters.get('Filter'));
      const color = parameters.get('ColorSpace');
      if (compressedRgbFilter(filter) && color !== undefined && spaceOf(scan, color, resources).kind === 'rgb') {
        throw new UnsupportedFeatureError('compressed RGB inline image in a luminosity mask', 'luminosity-compressed-rgb-image');
      }
    }
  }
};

const imageInteger = (scan: MaskScan, image: PdfStream, key: Uint8Array): number => {
  const value = scan.internals.objects.deref(image.dictionary.get(key));
  if (value?.kind !== 'integer' || !Number.isSafeInteger(value.value) || value.value < 1) {
    throw new ValidationError('luminosity image dimensions or bit depth are invalid', 'color-space');
  }
  return value.value;
};

const imageDecode = (scan: MaskScan, image: PdfStream): Array<number> => {
  const value = scan.internals.objects.deref(image.dictionary.get(DECODE));
  if (value === undefined) {
    return [0, 1, 0, 1, 0, 1];
  }
  if (value.kind !== 'array' || value.items.length !== 6) {
    throw new ValidationError('luminosity image Decode is invalid', 'color-space');
  }
  return value.items.map(item => {
    const bound = numberOf(scan.internals.objects.deref(item));
    if (bound === undefined) {
      throw new ValidationError('luminosity image Decode is invalid', 'color-space');
    }
    return bound;
  });
};

const colorKeyRanges = (scan: MaskScan, image: PdfStream, bits: number): Array<number> | undefined => {
  const value = scan.internals.objects.deref(image.dictionary.get(COLOR_KEY));
  if (value?.kind !== 'array') {
    return undefined;
  }
  if (value.items.length !== 6) {
    throw new ValidationError('luminosity image colour-key mask needs three ranges', 'color-space');
  }
  return value.items.map(item => {
    const resolved = scan.internals.objects.deref(item);
    if (resolved?.kind !== 'integer' || resolved.value < 0 || resolved.value > 2 ** bits - 1) {
      throw new ValidationError('luminosity image colour-key mask range is invalid', 'color-space');
    }
    return resolved.value;
  });
};

// ISO 32000-1:2008, 11.6.5.3, Table 146: Matte gives one value per component of the image's colour space, the samples are preblended with it, and the soft mask has the image's Width and Height.
const preblendedSoftMask = (scan: MaskScan, image: PdfStream, size: { width: number; height: number }): boolean => {
  const softMask = scan.internals.objects.deref(image.dictionary.get(MASK));
  const matte = softMask?.kind === 'stream' ? scan.internals.objects.deref(softMask.dictionary.get(MATTE)) : undefined;
  if (softMask?.kind !== 'stream' || matte === undefined) {
    return false;
  }
  if (matte.kind !== 'array' || matte.items.length !== 3) {
    throw new ValidationError('luminosity image soft-mask Matte does not match the image colour space', 'color-space');
  }
  for (const item of matte.items) {
    if (numberOf(scan.internals.objects.deref(item)) === undefined) {
      throw new ValidationError('luminosity image soft-mask Matte entry is not numeric', 'color-space');
    }
  }
  if (imageInteger(scan, softMask, WIDTH) !== size.width || imageInteger(scan, softMask, HEIGHT) !== size.height) {
    throw new ValidationError('luminosity image and its preblended soft mask differ in size', 'color-space');
  }
  // ISO 32000-1:2008, 8.9.5, Table 89: the soft mask is a one-component image with 1, 2, 4, 8 or 16 bits per component and a Decode array of one pair.
  const bits = imageInteger(scan, softMask, BITS);
  if (![1, 2, 4, 8, 16].includes(bits)) {
    throw new ValidationError('luminosity image soft-mask bit depth is invalid', 'color-space');
  }
  const decode = scan.internals.objects.deref(softMask.dictionary.get(DECODE));
  if (decode !== undefined) {
    if (decode.kind !== 'array' || decode.items.length !== 2) {
      throw new ValidationError('luminosity image soft-mask Decode is invalid', 'color-space');
    }
    for (const item of decode.items) {
      if (numberOf(scan.internals.objects.deref(item)) === undefined) {
        throw new ValidationError('luminosity image soft-mask Decode is invalid', 'color-space');
      }
    }
  }
  const declared = Math.ceil((size.width * bits) / 8) * size.height;
  chargeImage({}, declared);
  const data = decodedBytes(scan.internals, softMask);
  if (typeof data === 'string' || data.byteLength !== declared) {
    throw new ValidationError('luminosity image soft-mask sample count is invalid', 'color-space');
  }
  return true;
};

// The first refusal is the one raised.
const refuse = (scan: MaskScan, refusal: UnsupportedFeatureError): void => {
  if (scan.refusals.length === 0) {
    scan.refusals.push(refusal);
  }
};

const grayImage = (scan: MaskScan, image: PdfStream, rgbToGray: (values: ReadonlyArray<number>) => number): GrayImage | undefined => {
  const width = imageInteger(scan, image, WIDTH);
  const height = imageInteger(scan, image, HEIGHT);
  const bits = imageInteger(scan, image, BITS);
  // ISO 32000-1:2008, 8.9.5, Table 89: an image has 1, 2, 4, 8 or 16 bits per component.
  if (![1, 2, 4, 8, 16].includes(bits)) {
    throw new ValidationError('luminosity image bit depth is invalid', 'color-space');
  }
  const inputRowBytes = Math.ceil((width * 3 * bits) / 8);
  const outputBits = bits === 16 ? 16 : 8;
  const outputRowBytes = width * (outputBits / 8);
  // ISO 32000-1:2008, 8.9.6.4: a colour key tests the raw RGB samples, which one gray component cannot hold, so the keyed pixels become a stencil mask (8.9.6.3).
  const ranges = colorKeyRanges(scan, image, bits);
  const stencilRowBytes = Math.ceil(width / 8);
  const heldRowBytes = inputRowBytes + outputRowBytes + (ranges === undefined ? 0 : stencilRowBytes);
  if (!Number.isSafeInteger(heldRowBytes * height) || heldRowBytes * height > scan.internals.maxDecodedBytes) {
    throw new ResourceLimitError('max-decoded-bytes', 'luminosity image exceeds maxDecodedBytes');
  }
  // Counted before it is decoded, as the image pass counts the images it converts.
  chargeImage({}, inputRowBytes * height);
  const data = decodedBytes(scan.internals, image);
  if (typeof data === 'string') {
    throw new ValidationError(`luminosity image cannot be decoded: ${data}`, 'color-space');
  }
  if (data.byteLength !== inputRowBytes * height) {
    throw new ValidationError('luminosity image sample count is invalid', 'color-space');
  }
  const output = allocateBytes(outputRowBytes * height, 'the gray samples of a luminosity image');
  const stencil = ranges === undefined ? undefined : allocateBytes(stencilRowBytes * height, 'the stencil mask of a luminosity image');
  const decode = imageDecode(scan, image);
  // A gray image cannot keep a soft mask preblended with an RGB Matte, so the image is refused once the later passes have checked the rest of the paint.
  if (preblendedSoftMask(scan, image, { width, height })) {
    refuse(scan, new UnsupportedFeatureError('luminosity image soft mask is preblended with an RGB Matte'));
    return undefined;
  }
  let row = 0;
  for (const input of imageByteRows(data, inputRowBytes)) {
    if (stencil !== undefined && ranges !== undefined) {
      stencil.set(stencilRow(input, { width, channels: 3, bits, ranges }), row * stencilRowBytes);
    }
    grayImageRow(input, { width, bits, decode, gray: rgbToGray }, output.subarray(row * outputRowBytes, (row + 1) * outputRowBytes));
    row++;
  }
  const dictionary = new Entries(image.dictionary.entries());
  dictionary.set(COLOR_SPACE_ENTRY, pdfName('DeviceGray'));
  dictionary.set(BITS, pdfInteger(outputBits));
  setFlateEncoded(dictionary);
  dictionary.delete(DECODE);
  if (stencil === undefined) {
    return { stream: { kind: 'stream', dictionary, data: deflateZlib(output) }, stencil: undefined };
  }
  dictionary.delete(COLOR_KEY);
  const stencilDictionary = new Entries([
    [TYPE, pdfName('XObject')],
    [SUBTYPE, pdfName('Image')],
    [IMAGE_MASK, { kind: 'boolean', value: true }],
    [WIDTH, pdfInteger(width)],
    [HEIGHT, pdfInteger(height)],
    [BITS, pdfInteger(1)],
    [FILTER, pdfName('FlateDecode')],
  ]);
  return {
    stream: { kind: 'stream', dictionary, data: deflateZlib(output) },
    stencil: { kind: 'stream', dictionary: stencilDictionary, data: deflateZlib(stencil) },
  };
};

// The image, shading and mesh passes convert calibrated gray to CMYK unless the caller keeps it, and inside a DeviceGray mask group that CMYK paint would change the mask values. A renderer converts calibrated gray into a device blending space in its own way, so no DeviceGray value reproduces the source mask, and that paint is refused. The refusal waits for those passes, so that malformed paint is still rejected as invalid.
const checkGrayPaint = (scan: MaskScan, paint: 'image' | 'shading'): void => {
  if ((scan.options.iccGray ?? 'convert') === 'convert') {
    refuse(scan, new UnsupportedFeatureError(`luminosity ${paint} has calibrated gray paint that would become CMYK`));
  }
};

const cieLuminosity = (source: ColorSource, lut8LabEncoding: Lut8LabEncoding): ToGray => {
  const profile = source.kind === 'icc' ? source.profile : calibratedProfile(source);
  const toPcs = sourceEvaluator(profile, 'relativeColorimetric', lut8LabEncoding);
  return values => {
    const pcs = toPcs(values);
    return pcs.space === 'XYZ' ? (pcs.values[1] ?? 0) : (labToXyz(pcs.values)[1] ?? 0);
  };
};

/** The luminosity of the colours of an RGB space by its colorimetry, whose evaluator clips each component to its range. */
const colorimetricGray = (scan: MaskScan, space: Extract<SourceSpace, { kind: 'rgb' }>): Gray => {
  const key = spaceKey(space, scan.spaces);
  let gray = scan.grays.get(key);
  if (gray === undefined) {
    if (scan.grays.size >= MAX_GRAYS) {
      scan.grays.clear();
    }
    gray = { key, convert: cieLuminosity(space.source, scan.options.lut8LabEncoding ?? 'icc') };
    scan.grays.set(key, gray);
  }
  return gray;
};

/** How the RGB colours of an image or shading in `space`, which `color` names, become gray where the paint of its group becomes `paint`. */
const grayOf = (scan: MaskScan, color: PdfDirectObject, space: Extract<SourceSpace, { kind: 'rgb' }>, paint: Gray): Gray =>
  isDeviceRgb(scan.internals.objects.deref(color)) ? paint : colorimetricGray(scan, space);

const scopeFor = (scan: MaskScan, resources: PlacedResources, gray: Gray): GrayScope => {
  const key = `${placeKey(resources.place)}|${gray.key}`;
  let scope = scan.scopes.get(key);
  if (scope === undefined) {
    scope = { resources, xobjects: new Map(), shadings: new Map(), users: 0 };
    scan.scopes.set(key, scope);
  }
  return scope;
};

const planGrayShading = (
  scan: MaskScan,
  value: PdfDirectObject | undefined,
  config: { readonly resources: PlacedResources; readonly gray: Gray },
): GrayShading | undefined => {
  const { resources, gray } = config;
  const shading = scan.internals.objects.deref(value);
  const color = dictionaryOf(shading)?.get(COLOR_SPACE_ENTRY);
  if (shading === undefined || dictionaryOf(shading) === undefined) {
    throw new ValidationError('luminosity shading is missing', 'color-space');
  }
  if (color === undefined) {
    throw new ValidationError('luminosity shading ColorSpace is missing', 'color-space');
  }
  const space = spaceOf(scan, color, resources.entries);
  if (space.kind === 'gray') {
    checkGrayPaint(scan, 'shading');
    return undefined;
  }
  if (space.kind === 'deviceGray') {
    return undefined;
  }
  if (space.kind !== 'rgb') {
    throw new UnsupportedFeatureError('luminosity shading colour space is unsupported');
  }
  const shadingGray = grayOf(scan, color, space, gray);
  const key = value?.kind === 'reference' ? `${referenceKey(value)}|${shadingGray.key}` : undefined;
  const known = key === undefined ? undefined : scan.shadings.get(key);
  if (known !== undefined) {
    return known;
  }
  // A shading function returns one value per component of the shading's colour space, and the shading pass rejects any other count with InvalidArgumentError.
  const planned = grayFunctionShading(scan.internals, shading, values => {
    if (values.length !== 3) {
      throw new InvalidArgumentError('luminosity shading function does not return three RGB components');
    }
    return shadingGray.convert(values);
  });
  if (key !== undefined) {
    scan.shadings.set(key, planned);
  }
  return planned;
};

/** Plans the shadings that sh paints in `bytes`, and tells whether a gray one replaces any of them. */
const planGrayShadings = (scan: MaskScan, scope: GrayScope, config: { readonly bytes: StreamBytes; readonly gray: Gray }): boolean => {
  const { resources, shadings } = scope;
  const category = scan.internals.objects.deref(resources.entries.get(SHADING));
  let replaced = false;
  for (const operation of readContentByteSpans(config.bytes, scan.internals.maxNesting, undefined, spaceComponents(scan, resources.entries))) {
    if (operation.operator !== 'sh') {
      continue;
    }
    const [operand] = operation.operands;
    if (operand?.kind !== 'name' || category?.kind !== 'dictionary') {
      throw new ValidationError('luminosity Shading resource is missing', 'color-space');
    }
    const key = hexText(operand.bytes);
    let known = shadings.get(key);
    if (known === undefined) {
      known = {
        name: readName(operand.bytes),
        value: planGrayShading(scan, category.entries.get(operand.bytes), { resources, gray: config.gray }),
      };
      shadings.set(key, known);
    }
    replaced ||= known.value !== undefined;
  }
  return replaced;
};

interface GrayWalk {
  readonly bytes: StreamBytes;
  readonly resources: PlacedResources;
  readonly gray: Gray;
  /** The object numbers of the group and the forms that this content is drawn through. */
  readonly active: ReadonlySet<number>;
}

const planGrayImage = (
  scan: MaskScan,
  reference: PdfReference,
  config: { readonly image: PdfStream; readonly resources: PlacedResources; readonly gray: Gray },
): GrayImage | undefined => {
  const { image, resources, gray } = config;
  // ISO 32000-1:2008, 8.9.6.2: an image mask has no colour space and paints with the current colour, which the content rewrite makes gray.
  const mask = scan.internals.objects.deref(image.dictionary.get(IMAGE_MASK));
  if (mask?.kind === 'boolean' && mask.value) {
    return undefined;
  }
  const color = image.dictionary.get(COLOR_SPACE_ENTRY);
  if (color === undefined) {
    throw new ValidationError('luminosity image ColorSpace is missing', 'color-space');
  }
  const space = spaceOf(scan, color, resources.entries);
  if (space.kind === 'gray') {
    checkGrayPaint(scan, 'image');
    return undefined;
  }
  if (space.kind === 'deviceGray') {
    return undefined;
  }
  if (space.kind !== 'rgb') {
    throw new UnsupportedFeatureError('luminosity image colour space is unsupported');
  }
  const converted = grayOf(scan, color, space, gray);
  const key = `${referenceKey(reference)}|${converted.key}`;
  if (!scan.images.has(key)) {
    scan.images.set(key, grayImage(scan, image, converted.convert));
  }
  return scan.images.get(key);
};

/** The content of a mask group or of a form it draws, rewritten to gray, with the scope of its new resources when it needs any and how many levels of forms nest below it. */
type GrayContent = Omit<GrayForm, 'reference'>;

const planGrayContent = (scan: MaskScan, walk: GrayWalk, planForms: typeof planGrayXObjects): GrayContent => {
  const { bytes, resources, gray } = walk;
  const scope = scopeFor(scan, resources, gray);
  const drawn = planForms(scan, scope, walk);
  const shaded = planGrayShadings(scan, scope, walk);
  const rewritten = rewriteDeviceRgbLuminosity(memoryStreamBytes(bytes), {
    deviceSpace: name => operandDeviceSpace(scan, resources.entries, name),
    gray: gray.convert,
    inline: image => grayInlineImage(image, gray.convert, scan.internals.maxDecodedBytes),
    components: spaceComponents(scan, resources.entries),
  });
  if (rewritten.byteLength > scan.internals.maxDecodedBytes) {
    throw new ResourceLimitError('max-decoded-bytes', 'converted luminosity content exceeds maxDecodedBytes');
  }
  const replaced = drawn.replaced || shaded;
  if (replaced) {
    scope.users++;
  }
  return { data: deflateStreamBytes(rewritten), scope: replaced ? scope : undefined, height: drawn.height };
};

/** The gray form of `form`, planned once for each resource dictionary its names resolve in and each conversion to gray, however many contents draw it. */
const planGrayForm = (scan: MaskScan, reference: PdfReference, config: { readonly form: PdfStream; readonly walk: GrayWalk }): GrayForm => {
  const { form, walk } = config;
  const { active, gray } = walk;
  if (active.has(reference.objectNumber)) {
    throw new ResourceLimitError('recursive-form', 'recursive form XObject conversion is unsupported');
  }
  const tooDeep = (levels: number): void => {
    if (active.size + levels >= scan.internals.maxNesting) {
      throw new ResourceLimitError('max-nesting', 'luminosity form nesting exceeds maxNesting');
    }
  };
  tooDeep(0);
  const value = form.dictionary.get(RESOURCES);
  const own = scan.internals.objects.deref(value);
  const resources = own?.kind === 'dictionary' ? { entries: own.entries, place: placeOf({ kind: 'object', reference }, RESOURCES, value) } : walk.resources;
  const key = `${referenceKey(reference)}|${placeKey(resources.place)}|${gray.key}`;
  let planned = scan.forms.get(key);
  if (planned === undefined) {
    const bytes = decodedBytes(scan.internals, form);
    if (typeof bytes === 'string') {
      throw new ValidationError(`luminosity form cannot be read: ${bytes}`, 'color-operator');
    }
    checkCompressedRgbImages(scan, bytes, resources.entries);
    const content = planGrayContent(scan, { bytes, resources, gray, active: new Set([...active, reference.objectNumber]) }, planGrayXObjects);
    planned = { reference, ...content };
    scan.forms.set(key, planned);
  }
  tooDeep(planned.height);
  return planned;
};

/** Plans the images and forms that Do draws in the content of `walk`, and tells whether a gray one replaces any of them and how many levels of forms they nest. */
const planGrayXObjects = (scan: MaskScan, scope: GrayScope, walk: GrayWalk): { readonly replaced: boolean; readonly height: number } => {
  const { bytes, resources, gray } = walk;
  const category = scan.internals.objects.deref(resources.entries.get(XOBJECT));
  const seen = new Set<string>();
  let replaced = false;
  let height = 0;
  for (const operation of readContentByteSpans(bytes, scan.internals.maxNesting, undefined, spaceComponents(scan, resources.entries))) {
    if (operation.operator !== 'Do') {
      continue;
    }
    const [operand] = operation.operands;
    if (operand?.kind !== 'name' || category?.kind !== 'dictionary') {
      throw new ValidationError('luminosity XObject is missing', 'color-space');
    }
    const key = hexText(operand.bytes);
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    const reference = category.entries.get(operand.bytes);
    const object = scan.internals.objects.deref(reference);
    if (reference?.kind !== 'reference' || object?.kind !== 'stream') {
      throw new ValidationError('luminosity XObject is missing', 'color-space');
    }
    const subtype = scan.internals.objects.deref(object.dictionary.get(SUBTYPE));
    let value: GrayXObject | undefined;
    if (nameEquals(subtype, 'Form')) {
      const form = planGrayForm(scan, reference, { form: object, walk });
      height = Math.max(height, form.height + 1);
      value = { kind: 'form', form };
    } else if (nameEquals(subtype, 'Image')) {
      const image = planGrayImage(scan, reference, { image: object, resources, gray });
      value = image === undefined ? undefined : { kind: 'image', image };
    } else {
      throw new UnsupportedFeatureError('luminosity mask XObject subtype is unsupported');
    }
    if (value !== undefined) {
      replaced = true;
      scope.xobjects.set(key, { name: readName(operand.bytes), value });
    }
  }
  return { replaced, height };
};

/** The gray that the BC entry of a mask of an RGB group becomes, or undefined when it does not hold three numbers. */
const grayBackdrop = (internals: DocumentInternals, mask: PdfDictionaryEntries, convert: ToGray): PdfDirectObject | undefined => {
  const values = numbersIn(internals, mask.get(BACKDROP), 3);
  return values === undefined ? undefined : pdfArray([pdfReal(convert(values))]);
};

const groupFormOf = (scan: MaskScan, mask: PdfDictionaryEntries, fallback: PlacedResources): GroupForm => {
  const reference = mask.get(MASK_GROUP);
  if (reference?.kind !== 'reference') {
    throw new ValidationError('luminosity mask group is not indirect', 'color-space');
  }
  const form = scan.internals.objects.deref(reference);
  if (form?.kind !== 'stream') {
    throw new ValidationError('luminosity mask group is missing', 'color-space');
  }
  const group = scan.internals.objects.deref(form.dictionary.get(GROUP));
  if (group?.kind !== 'dictionary') {
    throw new ValidationError('luminosity mask has no transparency group', 'color-space');
  }
  const value = form.dictionary.get(RESOURCES);
  const own = scan.internals.objects.deref(value);
  const resources = own?.kind === 'dictionary' ? { entries: own.entries, place: placeOf({ kind: 'object', reference }, RESOURCES, value) } : fallback;
  return { reference, form, group: group.entries, resources, inherits: resources === fallback };
};

/** The RGB space that `group` blends in and the value that names it, or undefined for a group that blends in another space or names none. */
const rgbGroupSpace = (
  scan: MaskScan,
  { group, resources }: GroupForm,
): { readonly color: PdfDirectObject; readonly space: Extract<SourceSpace, { kind: 'rgb' }> } | undefined => {
  const color = group.get(COLOR_SPACE);
  const space = color === undefined ? undefined : spaceOf(scan, color, resources.entries);
  return color === undefined || space?.kind !== 'rgb' ? undefined : { color, space };
};

const readImages = (bytes: StreamBytes, components: SpaceComponents): ImageReading | ParseError => {
  const ends: Array<number> = [];
  const fits = new Set<ImageReading['fit']>();
  try {
    for (const { inlineImage, end } of readContentByteSpans(bytes, REWRITE_MAX_NESTING, undefined, components)) {
      if (inlineImage === undefined) {
        continue;
      }
      ends.push(end);
      const [length, ...others] = unfilteredImageLengths(directValues(inlineImage.parameters), components);
      if (length !== undefined && inlineImage.data.byteLength !== length) {
        fits.add(others.length > 0 || inlineImage.data.byteLength < length ? 'short' : 'long');
      }
    }
  } catch (error: unknown) {
    if (!(error instanceof ParseError)) {
      throw error;
    }
    return error;
  }
  const [fit = 'exact'] = (['short', 'long'] as const).filter(each => fits.has(each));
  return { ends: ends.join(' '), fit };
};

// The images of a group with resources of its own, which every page reads alike.
const OWN_IMAGES: ImageReading = { ends: '', fit: 'exact' };

const alphaContent = (scan: MaskScan, { form }: GroupForm): StreamBytes => {
  const bytes = decodedBytes(scan.internals, form);
  if (typeof bytes === 'string') {
    throw new ValidationError(`alpha mask content cannot be read: ${bytes}`, 'color-operator');
  }
  return bytes;
};

/** Plans the conversion of the group of an alpha mask, whose content is `bytes`, with the resources its names resolve in. */
const planAlphaGroup = (scan: MaskScan, groupForm: GroupForm, bytes: StreamBytes): CmykGroup => {
  const resources = groupForm.resources.entries;
  const names = chooseOverprintNames(scan.document, resources);
  const patternSpace = patternSpaceIn({ document: scan.document, internals: scan.internals, options: scan.options, cache: spaceCache() }, resources);
  const rewritten = rewriteContentColors(scan.document, memoryStreamBytes(bytes), { resources, options: scan.options, overprintNames: names, patternSpace });
  // The image pass converts the images of the group, but no pass converts the forms that only a mask draws.
  const xobjects = dictionaryOf(scan.internals.objects.deref(resources.get(XOBJECT)));
  for (const { name } of rewritten.formUses) {
    const drawn = scan.internals.objects.deref(xobjects?.get(name));
    if (drawn?.kind === 'stream' && nameEquals(scan.internals.objects.deref(drawn.dictionary.get(SUBTYPE)), 'Form')) {
      throw new UnsupportedFeatureError('alpha mask contains a nested form', 'alpha-mask-form');
    }
  }
  if (rewritten.bytes.byteLength > scan.internals.maxDecodedBytes) {
    throw new ResourceLimitError('max-decoded-bytes', 'converted alpha mask exceeds maxDecodedBytes');
  }
  return {
    ...groupForm,
    outputSpace: 'DeviceCMYK',
    data: deflateStreamBytes(rewritten.bytes),
    patternSpace,
    overprintNames: rewritten.overprintAdjustments > 0 ? names : undefined,
    newInlineImages: rewritten.newInlineImages,
  };
};

/** Reads the group of an alpha mask that blends in RGB with the resources its names resolve in, or gives what kept it from being read with them. One that reads the same with any is planned at once, and another once every content is visited, as a page can name content that it does not draw. */
const readAlphaGroup = (scan: MaskScan, groupForm: GroupForm): AlphaReading | ParseError | undefined => {
  const { reference, resources, inherits } = groupForm;
  const readings = scan.alphaReadings.get(reference.objectNumber) ?? new SpaceReadings<AlphaReading | ParseError>();
  const components = spaceComponents(scan, resources.entries);
  const known = readings.kept(components);
  if (known !== undefined || rgbGroupSpace(scan, groupForm) === undefined) {
    return known?.value;
  }
  if (scan.options.blendingSpace === 'refuse') {
    throw new ValidationError('RGB alpha mask group would change blending space', 'blend-space-change');
  }
  const bytes = alphaContent(scan, groupForm);
  const reading = readings.begin(components);
  const images = inherits ? readImages(bytes, reading.components) : OWN_IMAGES;
  const read = images instanceof ParseError ? images : { ...images, groupForm };
  reading.keep(read);
  scan.alphaReadings.set(reference.objectNumber, readings);
  if (!readings.dependent) {
    if (read instanceof ParseError) {
      throw read;
    }
    scan.groups.set(groupKey(reference.objectNumber, 'DeviceCMYK'), planAlphaGroup(scan, groupForm, bytes));
  }
  return read;
};

const planLuminosityGroup = (scan: MaskScan, groupForm: GroupForm): GrayGroup | undefined => {
  const { reference, form, resources } = groupForm;
  const number = reference.objectNumber;
  const known = scan.groups.get(groupKey(number, 'DeviceGray'));
  if (known?.outputSpace === 'DeviceGray') {
    return known;
  }
  const blending = scan.kept.has(number) ? undefined : rgbGroupSpace(scan, groupForm);
  if (blending === undefined) {
    return undefined;
  }
  const colorimetric = !isDeviceRgb(scan.internals.objects.deref(blending.color));
  const bytes = decodedBytes(scan.internals, form);
  if (typeof bytes === 'string') {
    throw new ValidationError(`luminosity mask content cannot be read: ${bytes}`, 'color-operator');
  }
  checkCompressedRgbImages(scan, bytes, resources.entries);
  if (colorimetric && scan.options.luminosityGroups !== 'gray') {
    scan.kept.add(number);
    return undefined;
  }
  if (scan.options.blendingSpace === 'refuse') {
    throw new ValidationError('RGB luminosity group would change blending space', 'blend-space-change');
  }
  const device = spaceOf(scan, pdfName('DeviceRGB'), resources.entries);
  if (device.kind !== 'rgb') {
    throw new ValidationError('DeviceRGB does not resolve to an RGB profile', 'color-space');
  }
  const gray = colorimetric ? colorimetricGray(scan, device) : DEVICE_GRAY;
  const { data, scope } = planGrayContent(scan, { bytes, resources, gray, active: new Set([number]) }, planGrayXObjects);
  const backdrop = colorimetric ? colorimetricGray(scan, blending.space).convert : deviceRgbLuminosity;
  const planned: GrayGroup = { ...groupForm, outputSpace: 'DeviceGray', data, scope, backdrop };
  scan.groups.set(groupKey(number, 'DeviceGray'), planned);
  if (colorimetric) {
    scan.approximated.add(number);
  }
  return planned;
};

const maskSubtype = (scan: MaskScan, mask: PdfDictionaryEntries): MaskUse['subtype'] | undefined => {
  const subtype = nameOf(scan.internals.objects.deref(mask.get(MASK_SUBTYPE)));
  return subtype === 'Luminosity' || subtype === 'Alpha' ? subtype : undefined;
};

/** What became of a mask that content selects with some resources: whether its group is planned, now or once every content is visited, or what kept it from being read with them; and whether the sizes that they give spaces decided it, so that others can need another plan. */
interface MaskPlan {
  readonly outcome: 'planned' | 'none' | ParseError;
  readonly dependent: boolean;
}

const NO_PLAN: MaskPlan = { outcome: 'none', dependent: false };

/** Plans the group of the mask of the graphics state `name` that the content with object number `content` selects with `resources`. */
const planMask = (scan: MaskScan, { name, content }: { readonly name: Uint8Array; readonly content: number }, resources: PlacedResources): MaskPlan => {
  const { objects } = scan.internals;
  const category = resources.entries.get(EXT_G_STATE);
  const states = objects.deref(category);
  const value = states?.kind === 'dictionary' ? states.entries.get(name) : undefined;
  const state = objects.deref(value);
  const mask = state?.kind === 'dictionary' ? objects.deref(state.entries.get(MASK)) : undefined;
  const subtype = mask?.kind === 'dictionary' ? maskSubtype(scan, mask.entries) : undefined;
  if (state?.kind !== 'dictionary' || mask?.kind !== 'dictionary' || subtype === undefined) {
    return NO_PLAN;
  }
  const groupForm = groupFormOf(scan, mask.entries, resources);
  if (subtype === 'Luminosity') {
    const planned = planLuminosityGroup(scan, groupForm);
    if (planned !== undefined && mask.entries.has(BACKDROP) && grayBackdrop(scan.internals, mask.entries, planned.backdrop) === undefined) {
      throw new ValidationError('RGB soft-mask backdrop needs three components', 'color-space');
    }
    return planned === undefined ? NO_PLAN : { outcome: 'planned', dependent: false };
  }
  const reading = readAlphaGroup(scan, groupForm);
  const dependent = scan.alphaReadings.get(groupForm.reference.objectNumber)?.dependent === true;
  if (reading === undefined || reading instanceof ParseError) {
    return { outcome: reading ?? 'none', dependent };
  }
  if (dependent) {
    const key = placeKey(placeOf(placeOf(placeOf(resources.place, EXT_G_STATE, category), name, value), MASK, state.entries.get(MASK)));
    const selected = scan.selected.get(key) ?? [];
    selected.push({ content, place: placeKey(resources.place), reading });
    scan.selected.set(key, selected);
  }
  return { outcome: 'planned', dependent };
};

/** Plans the group of the mask of the graphics state `name` that the content with object number `content` selects with each of its resources; one that cannot be read with some of them is left to the others, since a page can name content that it does not paint. */
const planMasks = (scan: MaskScan, use: { readonly name: Uint8Array; readonly content: number }, { resources, pages }: Omit<Selection, 'names'>): void => {
  const plans = resources.map(each => planMask(scan, use, each));
  if (plans.some(({ dependent }) => dependent)) {
    for (const each of pages()) {
      plans.push(planMask(scan, use, each));
    }
  }
  const unread = plans.find(({ outcome }) => outcome instanceof ParseError)?.outcome;
  if (unread instanceof ParseError && plans.every(({ outcome }) => outcome !== 'planned')) {
    throw unread;
  }
};

const visitContent = (scan: MaskScan, visited: CarrierContent): void => {
  const { kind, owner, resources } = visited;
  if (kind === 'page') {
    scan.pages.set(owner.objectNumber, placeKey(resources.place));
  } else if (kind === 'carrier') {
    scan.carriers.add(owner.objectNumber);
  }
  const states = scan.internals.objects.deref(resources.entries.get(EXT_G_STATE));
  const xobjects = scan.internals.objects.deref(resources.entries.get(XOBJECT));
  if (states?.kind !== 'dictionary' && xobjects?.kind !== 'dictionary') {
    return;
  }
  const draws = scan.draws.get(owner.objectNumber) ?? new Set();
  scan.draws.set(owner.objectNumber, draws);
  // A state that the content selects again selects the same mask.
  for (const selection of selections(scan.internals, visited)) {
    for (const { operator, name } of selection.names) {
      if (operator === 'gs') {
        planMasks(scan, { name, content: owner.objectNumber }, selection);
        continue;
      }
      for (const { entries } of selection.resources) {
        const drawn = dictionaryOf(scan.internals.objects.deref(entries.get(XOBJECT)))?.get(name);
        if (drawn?.kind === 'reference') {
          draws.add(drawn.objectNumber);
        }
      }
    }
  }
};

const visitState = (scan: MaskScan, { entries, place }: PlacedResources): void => {
  const value = entries.get(MASK);
  const mask = scan.internals.objects.deref(value);
  const group = mask?.kind === 'dictionary' ? mask.entries.get(MASK_GROUP) : undefined;
  const subtype = mask?.kind === 'dictionary' ? maskSubtype(scan, mask.entries) : undefined;
  if (group?.kind !== 'reference' || subtype === undefined) {
    return;
  }
  const maskPlace = placeOf(place, MASK, value);
  scan.masks.set(placeKey(maskPlace), { place: maskPlace, group: group.objectNumber, subtype });
};

// The objects that `contents`, pages and carriers by object number, draw with Do, directly or through the forms they draw; a form that a resource dictionary only lists is not drawn. Each object is visited once.
const drawnObjects = (scan: MaskScan, contents: Iterable<number>): Set<number> => {
  const drawn = new Set<number>();
  const pending = [...contents];
  for (let number = pending.pop(); number !== undefined; number = pending.pop()) {
    for (const target of scan.draws.get(number) ?? []) {
      if (!drawn.has(target)) {
        drawn.add(target);
        pending.push(target);
      }
    }
  }
  return drawn;
};

/**
 * The one of `readings` whose conversion serves the pages of them all, or undefined when there is none.
 * ISO 32000-1:2008, 11.5.2: the mask takes the alpha of its group and none of its colours, so where every reader ends the images alike, the group converted for the page whose sizes they have serves the others.
 */
const readingForAll = (readings: ReadonlySet<AlphaReading>): AlphaReading | undefined => {
  const [first, ...others] = readings;
  if (first === undefined || others.length === 0) {
    return first;
  }
  const alike = [...readings].every(({ ends, fit }) => ends === first.ends && fit !== 'short');
  return alike ? ([...readings].find(({ fit }) => fit === 'exact') ?? first) : undefined;
};

/**
 * The reading of its group that each dictionary of an alpha mask takes, by `placeKey`, where the group reads apart with other sizes.
 * One dictionary names one group, so it takes the reading of the pages that draw the content selecting the mask, and is refused where they need more than one; one that no page draws anything with is left out, since a page can name a form that it does not draw.
 */
const chosenReadings = (scan: MaskScan): ReadonlyMap<string, AlphaReading> => {
  const chosen = new Map<string, AlphaReading>();
  const pagesAt = new Map<string, Array<number>>();
  for (const [page, place] of scan.selected.size === 0 ? [] : scan.pages) {
    const pages = pagesAt.get(place) ?? [];
    pages.push(page);
    pagesAt.set(place, pages);
  }
  // What the pages with the resources at each place draw, and what the patterns, glyphs and appearances do, which can be painted on any page.
  const drawnAt = new Map<string, ReadonlySet<number>>();
  const drawn = (place: string, contents: Iterable<number>): ReadonlySet<number> => {
    const known = drawnAt.get(place) ?? drawnObjects(scan, contents);
    drawnAt.set(place, known);
    return known;
  };
  for (const [key, selected] of scan.selected) {
    const drawing = selected.filter(
      ({ content, place }) =>
        scan.pages.has(content) || scan.carriers.has(content) || drawn('', scan.carriers).has(content) || drawn(place, pagesAt.get(place) ?? []).has(content),
    );
    const reading = readingForAll(new Set(drawing.map(each => each.reading)));
    if (reading !== undefined) {
      chosen.set(key, reading);
    } else if (drawing.length > 0) {
      throw new UnsupportedFeatureError('a soft mask is selected with resources that convert its group differently', 'shared-carrier');
    }
  }
  return chosen;
};

/** The object of `plan`, which is written once with each of its subfunctions, as `written` holds the objects written so far. */
const writeGrayFunction = (scan: MaskScan, plan: GrayFunctionPlan, written: Map<GrayFunctionPlan, PdfReference>): PdfReference => {
  const known = written.get(plan);
  if (known !== undefined) {
    return known;
  }
  let reference: PdfReference;
  if (plan.kind === 'sampled') {
    reference = scan.document.object(inMemory(plan.stream));
  } else {
    const dictionary = new Entries(plan.dictionary.entries());
    dictionary.set(pdfName('Functions').bytes, pdfArray(plan.children.map(child => writeGrayFunction(scan, child, written))));
    reference = scan.document.object(pdfDictionary(dictionary));
  }
  written.set(plan, reference);
  return reference;
};

/** Writes what a scan planned; each replaced object is discarded, and `deleteDiscarded` keeps the ones that other content still uses. */
class MaskWriter {
  private readonly scan: MaskScan;
  private readonly discarded: Array<PdfReference> = [];
  private readonly images = new Map<GrayImage, PdfReference>();
  private readonly forms = new Map<GrayForm, PdfReference>();
  private readonly shadings = new Map<GrayShading, PdfReference>();
  /** The new object of each scope that more than one group or form is given, which can hold those forms, and so is numbered before any of them is written. */
  private readonly scopes = new Map<GrayScope, PdfReference>();

  constructor(scan: MaskScan) {
    this.scan = scan;
  }

  private discard(value: PdfDirectObject | undefined): void {
    if (value?.kind === 'reference') {
      this.discarded.push(value);
    }
  }

  /**
   * Makes every mask dictionary follow its group where the document holds it, the one that `selected` gives it by `placeKey` or else the first of its object, so that whatever selects it reads it changed, a glyph through the resources of its font as well as a page.
   * ISO 32000-1:2008, 11.6.5.2, Table 144: G names the group and BC is a colour in its colour space.
   */
  masks(copies: ReadonlyMap<MaskGroup, PdfReference>, selected: ReadonlyMap<string, CmykGroup | undefined>): void {
    const { document, internals, groups } = this.scan;
    const edits = new PlaceEdits(document, internals);
    for (const [key, { place, group, subtype }] of this.scan.masks) {
      const planned = selected.get(key) ?? groups.get(groupKey(group, subtype === 'Alpha' ? 'DeviceCMYK' : 'DeviceGray'));
      const copy = planned === undefined ? undefined : copies.get(planned);
      const current = planned === undefined ? undefined : dictionaryAt(internals, place);
      if (planned === undefined || current === undefined) {
        continue;
      }
      const backdrop = planned.outputSpace === 'DeviceGray' ? grayBackdrop(internals, current, planned.backdrop) : undefined;
      if (copy === undefined && backdrop === undefined) {
        continue;
      }
      const mask = edits.edit(place);
      if (copy !== undefined) {
        mask?.set(MASK_GROUP, copy);
      }
      if (backdrop !== undefined) {
        mask?.set(BACKDROP, backdrop);
      }
    }
    edits.write();
  }

  private shading(plan: GrayShading): PdfReference {
    let reference = this.shadings.get(plan);
    if (reference === undefined) {
      const dictionary = new Entries(plan.dictionary.entries());
      if (plan.functionPlan !== undefined) {
        dictionary.set(FUNCTION, writeGrayFunction(this.scan, plan.functionPlan, new Map()));
      }
      const object = plan.data === undefined ? pdfDictionary(dictionary) : { kind: 'stream' as const, dictionary, data: plan.data };
      reference = this.scan.document.object(inMemory(object));
      this.shadings.set(plan, reference);
    }
    return reference;
  }

  /** A copy of the category `key` of `resources` with the entries that `replacements` replace, which `reference` writes. */
  private category<Value>(
    resources: PdfDictionaryEntries,
    key: Uint8Array,
    config: { readonly replacements: Iterable<Replacement<Value>>; readonly reference: (value: Value) => PdfReference },
  ): PdfDictionaryEntries {
    const { internals } = this.scan;
    const value = resources.get(key);
    const original = internals.objects.deref(value);
    if (original?.kind !== 'dictionary') {
      throw new ValidationError('luminosity resources are missing', 'color-space');
    }
    chargeItems(original.entries.size);
    const mapped = new Entries(original.entries.entries());
    for (const replacement of config.replacements) {
      if (replacement.value === undefined) {
        continue;
      }
      const replaced = original.entries.get(replacement.name);
      this.discard(replaced);
      const functionValue = dictionaryOf(internals.objects.deref(replaced))?.get(FUNCTION);
      if (functionValue !== undefined) {
        for (const reference of discardedFunctionObjects(internals, functionValue)) {
          this.discarded.push(reference);
        }
      }
      mapped.set(replacement.name, config.reference(replacement.value));
    }
    this.discard(value);
    return mapped;
  }

  private xobject(value: GrayXObject): PdfReference {
    const reference = value.kind === 'form' ? this.forms.get(value.form) : this.images.get(value.image);
    if (reference === undefined) {
      throw new ValidationError('a gray XObject is not planned', 'color-space');
    }
    return reference;
  }

  /** The copy that `scope` gives the groups and forms that use it. */
  private entries({ resources, xobjects, shadings }: GrayScope): PdfDictionaryEntries {
    const current = dictionaryAt(this.scan.internals, resources.place) ?? resources.entries;
    chargeItems(current.size);
    const mapped = new Entries(current.entries());
    if (xobjects.size > 0) {
      mapped.set(XOBJECT, pdfDictionary(this.category(current, XOBJECT, { replacements: xobjects.values(), reference: value => this.xobject(value) })));
    }
    if ([...shadings.values()].some(({ value }) => value !== undefined)) {
      mapped.set(SHADING, pdfDictionary(this.category(current, SHADING, { replacements: shadings.values(), reference: value => this.shading(value) })));
    }
    return mapped;
  }

  private setResources(dictionary: PdfDictionaryEntries, scope: GrayScope | undefined): void {
    if (scope !== undefined) {
      this.discard(dictionary.get(RESOURCES));
      dictionary.set(RESOURCES, this.scopes.get(scope) ?? pdfDictionary(this.entries(scope)));
    }
  }

  /** The entries of `reference`'s stream as the document holds them now, with data that Flate alone encodes. */
  private flateDictionary({ reference, form }: { readonly reference: PdfReference; readonly form?: PdfStream }): PdfDictionaryEntries {
    const current = dictionaryOf(this.scan.internals.objects.deref(reference)) ?? form?.dictionary;
    const dictionary = new Entries(current?.entries() ?? []);
    setFlateEncoded(dictionary);
    return dictionary;
  }

  /** Writes the gray images, shadings, resources and forms. */
  grayObjects(): void {
    const { document, internals, images, forms, scopes } = this.scan;
    for (const image of images.values()) {
      if (image === undefined) {
        continue;
      }
      const dictionary = new Entries(image.stream.dictionary.entries());
      if (image.stencil !== undefined) {
        dictionary.set(COLOR_KEY, document.object(inMemory(image.stencil)));
      }
      this.images.set(image, document.object({ kind: 'stream', dictionary, data: memoryStreamBytes(image.stream.data) }));
    }
    for (const form of forms.values()) {
      this.forms.set(form, document.object({ kind: 'null' }));
    }
    const shared = [...scopes.values()].filter(({ users }) => users > 1);
    for (const scope of shared) {
      this.scopes.set(scope, document.object({ kind: 'null' }));
    }
    for (const scope of shared) {
      const reference = this.scopes.get(scope);
      if (reference !== undefined) {
        document.set(reference, pdfDictionary(this.entries(scope)));
      }
    }
    for (const [form, reference] of this.forms) {
      const dictionary = this.flateDictionary(form);
      const group = internals.objects.deref(dictionary.get(GROUP));
      if (group?.kind === 'dictionary' && group.entries.has(COLOR_SPACE)) {
        const attributes = new Entries(group.entries.entries());
        attributes.set(COLOR_SPACE, pdfName('DeviceGray'));
        dictionary.set(GROUP, pdfDictionary(attributes));
      }
      this.setResources(dictionary, form.scope);
      document.set(reference, { kind: 'stream', dictionary, data: memoryStreamBytes(form.data) });
    }
  }

  private cmykResources(plan: CmykGroup): PdfDictionaryEntries {
    const { document, internals } = this.scan;
    const resources = new Entries((dictionaryAt(internals, plan.resources.place) ?? plan.resources.entries).entries());
    if (plan.patternSpace !== undefined) {
      addPatternSpace(internals, resources, plan.patternSpace);
    }
    if (plan.overprintNames !== undefined) {
      addOverprintStates(document, resources, plan.overprintNames);
    }
    addInlineXObjects(document, resources, plan.newInlineImages, this.scan.options);
    return resources;
  }

  // A group stream that is also drawn with Do or as a carrier keeps its own content for that use, so the mask gets the converted group as a new object; so does one that converts in more than one way, but for the first. Copies are written first, from the entries that the group itself then loses.
  groups(copies: ReadonlyMap<MaskGroup, PdfReference>): void {
    const inPlace = [...this.scan.groups.values()].filter(plan => !copies.has(plan));
    for (const plan of [...copies.keys(), ...inPlace]) {
      const dictionary = this.flateDictionary(plan);
      const group = new Entries(plan.group.entries());
      group.set(COLOR_SPACE, pdfName(plan.outputSpace));
      this.discard(dictionary.get(GROUP));
      dictionary.set(GROUP, pdfDictionary(group));
      if (plan.outputSpace === 'DeviceGray') {
        this.setResources(dictionary, plan.scope);
      } else {
        this.discard(dictionary.get(RESOURCES));
        dictionary.set(RESOURCES, pdfDictionary(this.cmykResources(plan)));
      }
      this.scan.document.set(copies.get(plan) ?? plan.reference, inMemory({ kind: 'stream', dictionary, data: plan.data }));
    }
  }

  finish(): void {
    deleteDiscarded(this.scan.document, this.scan.internals, this.discarded);
    this.scan.internals.objects.requireFullRewrite('color-conversion');
  }
}

const preparation = (scan: MaskScan): LuminosityPreparation => {
  const plan = ({ groupForm }: AlphaReading): CmykGroup => planAlphaGroup(scan, groupForm, alphaContent(scan, groupForm));
  const chosen = chosenReadings(scan);
  const plans = new Map(Array.from(new Set(chosen.values()), reading => [reading, plan(reading)] as const));
  const others = new Set<MaskGroup>();
  for (const planned of plans.values()) {
    const key = groupKey(planned.reference.objectNumber, 'DeviceCMYK');
    if (scan.groups.has(key)) {
      others.add(planned);
    } else {
      scan.groups.set(key, planned);
    }
  }
  // An object that no page draws anything with is converted as what first selects it reads it.
  for (const [first] of scan.selected.values()) {
    const key = first === undefined ? undefined : groupKey(first.reading.groupForm.reference.objectNumber, 'DeviceCMYK');
    if (first !== undefined && key !== undefined && !scan.groups.has(key)) {
      scan.groups.set(key, plan(first.reading));
    }
  }
  const selected = new Map(Array.from(chosen, ([key, reading]) => [key, plans.get(reading)] as const));
  const groups = [...scan.groups.values(), ...others];
  const drawn = drawnObjects(scan, [...scan.pages.keys(), ...scan.carriers]);
  // The object itself becomes the group of its luminosity masks unless something draws it, and of its alpha masks, or of those that its first plan serves, unless a luminosity mask also reads it.
  const copied = (plan: MaskGroup): boolean => {
    const { objectNumber } = plan.reference;
    return (
      drawn.has(objectNumber) ||
      scan.carriers.has(objectNumber) ||
      others.has(plan) ||
      (plan.outputSpace === 'DeviceCMYK' && (scan.kept.has(objectNumber) || scan.groups.has(groupKey(objectNumber, 'DeviceGray'))))
    );
  };
  return {
    groupNumbers: new Set([...groups.flatMap(plan => (copied(plan) ? [] : [plan.reference.objectNumber])), ...scan.kept]),
    changed: groups.length,
    kept: scan.kept.size,
    approximated: scan.approximated.size,
    refusal: scan.refusals[0],
    apply() {
      if (groups.length === 0) {
        return;
      }
      const copies = new Map(groups.flatMap(plan => (copied(plan) ? [[plan, scan.document.object({ kind: 'null' })] as const] : [])));
      const writer = new MaskWriter(scan);
      // The masks inside a group are changed before its resources are copied, so that the copies hold them changed.
      writer.masks(copies, selected);
      writer.grayObjects();
      writer.groups(copies);
      writer.finish();
    },
  };
};

/** Plans the conversion of RGB soft-mask groups, which is applied once every content is visited, so that nothing is written before the masks are refused or planned. */
// ISO 32000-1:2008, 11.6.5.2, Table 144: a Luminosity soft mask derives values from its transparency group and the BC backdrop colour.
export const luminosityScan = (document: LoadedDocument, internals: DocumentInternals, options: RewriteColorOptions): LuminosityScan => {
  const scan: MaskScan = {
    document,
    internals,
    options,
    groups: new Map(),
    alphaReadings: new Map(),
    selected: new Map(),
    masks: new Map(),
    kept: new Set(),
    approximated: new Set(),
    carriers: new Set(),
    pages: new Map(),
    draws: new Map(),
    refusals: [],
    spaces: spaceCache(),
    grays: new Map(),
    scopes: new Map(),
    forms: new Map(),
    images: new Map(),
    shadings: new Map(),
  };
  return {
    visitor: {
      content: content => {
        visitContent(scan, content);
      },
      state: state => {
        visitState(scan, state);
      },
    },
    prepare: () => preparation(scan),
  };
};
