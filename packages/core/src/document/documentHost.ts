import type { PdfReference } from '../object/pdfObject.ts';
import type { PdfObject } from '../object/publicObject.ts';
import type { ContentBuilder } from './contentBuilder.ts';
import type { GroupOptions, PdfGroup } from './group.ts';
import type { IccBased, IccBasedOptions } from './iccBased.ts';
import type { ImageOptions, ImageSourceOptions, PdfImage } from './image.ts';
import type { Separation, SeparationOptions } from './separation.ts';
import type { PdfShading, ShadingOptions } from './shading.ts';
import type { OptionalContentGroupOptions, OptionalContentOrder, PdfOptionalContentGroup } from './writeOptionalContent.ts';

/**
 * What `createDocument` and `loadDocument` both return can create for content drawn in it: colour spaces, gradients, images, transparency groups, layers and objects, so that code that draws takes either document.
 * A handle one of these methods returns is usable only in the document that returned it.
 */
export interface DocumentHost {
  /** Creates a Separation colour space, one for each colorant name; a name used before with another alternate colour throws ValidationError. */
  separation: (options: SeparationOptions) => Separation;
  /**
   * Writes an ICCBased colour space (ISO 32000-1:2008, 8.6.5.5) as a stream holding the Flate-compressed profile, with N from the profile's data colour space and the device space of that N as Alternate, even if nothing draws with it.
   * A profile with bytes identical to an earlier call's returns that call's space, so the document gains one stream for it; the profiles a loaded file already holds are not compared.
   * The profile must be an input, display, output or colour space profile with Gray, RGB or CMYK data and the device-to-PCS transform ICC.1 requires for that data: AToB0, or for RGB the colorant and TRC tags, or for Gray the grayTRC tag; any other throws ValidationError with reason `color-space`.
   * A malformed profile, even one malformed only in a tag no colour transform reads, throws InvalidProfileError, one over 24 MiB ResourceLimitError, and one with multi-process element tags UnsupportedFeatureError with reason `icc-mpet`.
   */
  iccBased: (options: IccBasedOptions) => IccBased;
  /**
   * Flate-compresses raw samples and any raw soft mask at registration, even if the image is never drawn or the document is never saved. Encoded data throws InvalidArgumentError with reason `invalid-image-options`; prepare it with prepareFlateImage or prepareJpegImage and attach the source.
   * Attaching a prepared source shares its encoding and reuses the document's handle for that source and colour space. A loaded document writes the image objects when content first draws the image.
   */
  image: (options: ImageOptions | ImageSourceOptions) => PdfImage;
  /**
   * Writes a gradient for `ContentBuilder.shading` to paint (ISO 32000-1:2008, 8.7.4.5.3 and 8.7.4.5.4), even if nothing paints it.
   * A gradient whose ends coincide or whose radii cannot paint, fewer than two stops, offsets that fall or lie outside 0 to 1, stops in different colour spaces, a tint that is missing or misplaced and a value that is not the object, array or number its type gives throw ValidationError with reason `shading-definition`, and a colour space another document created the refusal `fillColor` gives it.
   */
  shading: (options: ShadingOptions) => PdfShading;
  /** Creates a transparency group from the content `render` draws (ISO 32000-1:2008, 11.6.6). */
  group: (options: GroupOptions, render: (content: ContentBuilder) => void) => PdfGroup;
  /**
   * Creates a group listed after the groups created earlier (ISO 32000-1:2008, 8.11.2 and 8.11.4), and in the default configuration's Order in that place too unless `optionalContentOrder` names it: on in the default configuration unless `visible` is false, which lists it in OFF, and in its Locked array when `locked` is true (Table 101).
   * A created document names its default configuration `Default`. In a loaded document the group follows the file's own, whose configurations are kept, and every alternate configuration gives it the same state; a configuration without an Order gains none, since many viewers then list every group, though Table 101 presents none, and an Order with the new group alone would hide the rest.
   * A name that is empty, contains an unpaired surrogate or contains U+001B throws ValidationError with reason `optional-content-name`, and options that are not an object or a field that is not a boolean throw InvalidArgumentError with reason `optional-content-group-options`, its `argument` naming the option.
   * In a created document, a name equal to the name of a group created earlier throws ValidationError with reason `optional-content-duplicate` when either group is hidden or locked: ISO 32000 allows such groups, but some readers apply ON, OFF and Locked by comparing group dictionaries by value, so one group's state reaches the other's content; equal names that are both visible and unlocked are written as two groups. A loaded document accepts an equal name and sets the new group's dictionary apart with an empty Usage dictionary, as `placePage` does.
   * A loaded document whose configuration cannot take the group, such as one whose Intent leaves the View intent out, throws UnsupportedFeatureError with reason `optional-content-conflict`, as a placement into it does.
   * Nothing is created when the call throws.
   */
  optionalContentGroup: (name: string, options?: OptionalContentGroupOptions) => PdfOptionalContentGroup;
  /**
   * Sets the order of the groups in a viewer's layers panel, written in the default configuration's Order (ISO 32000-1:2008, 8.11.4.3, Table 101): a group, a group followed by the array of its `children`, and a label as the first element of the array of its `children`. A group whose `children` are empty is written alone.
   * The order can name a group `placePage` carries into this document by the `target` handle its report gives. A placed group is written when its placement's form, or content under one of its groups, is drawn; until then the order leaves it out, and the items of its `children` take its place.
   * The created groups the order does not name, whether created before or after the call, follow it in creation order, since Table 101 does not present a group that Order leaves out. In a created document the Order items the placements add follow those: their groups flat, or under `optionalContent: 'merge-all'` the source's projected Order tree, without the groups the order names, the children of such a group taking its place and a labelled collection left with no group dropped.
   * In a loaded document the items its Order holds, the file's own and those placements added, stay first as they are, or its groups in the order OCGs lists them when it has no Order, and the tree follows them. The Order arrays of alternate configurations stay as they are.
   * A later call replaces the order of an earlier one. The call converts the tree at once, so changing its arrays afterwards changes nothing.
   * A group named twice, a node reached twice, which includes a cycle, an `order` or `children` that is not an array, and a node with `children` and either both or neither of `group` and `label` throw ValidationError with reason `optional-content-order`; a group neither created by nor placed into this document throws ValidationError with reason `foreign-optional-content-group`, and a label that is not a valid group name throws ValidationError with reason `optional-content-name`. The earlier order stays when the call throws.
   */
  optionalContentOrder: (order: OptionalContentOrder) => void;
  /** Adds an indirect object. */
  object: (value: PdfObject) => PdfReference;
}
