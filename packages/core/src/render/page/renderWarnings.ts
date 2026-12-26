import type { InvalidArgumentReason } from '../../error/invalidArgumentError.ts';
import type { InvalidProfileReason } from '../../error/invalidProfileError.ts';
import type { ParseReason } from '../../error/parseError.ts';
import type { ResourceLimitReason } from '../../error/resourceLimitError.ts';
import type { UnsupportedFeatureReason } from '../../error/unsupportedFeatureError.ts';

import { InvalidArgumentError } from '../../error/invalidArgumentError.ts';
import { InvalidProfileError } from '../../error/invalidProfileError.ts';
import { ParseError } from '../../error/parseError.ts';
import { ResourceLimitError } from '../../error/resourceLimitError.ts';
import { UnsupportedFeatureError } from '../../error/unsupportedFeatureError.ts';
import { isSourceRefusal } from '../../error/workBudget.ts';
import { truncatedDetail } from '../../warning/warningText.ts';

/**
 * What a render warning reports:
 * - `icc-profile-unusable`, `calibrated-space-unusable`, `default-space-unusable`, `output-intent-unusable`, `indexed-lookup-short`, `tint-transform-failed`, `colour-space-unreadable`: a colour space or profile that could not be used as written, and what was drawn instead;
 * - `colorant-not-omitted`: a DeviceN space some of whose components, but not all, the `omitColorants` option names, drawn with those components as written rather than at a tint of 0, since 0 cannot be relied on to leave them out there: an NChannel space whose Process dictionary lists one as a component of a process colour space that is not CMYK, a tint transform whose Domain for one does not contain 0, or an attributes dictionary, its Subtype or a Process dictionary that cannot be read; one warning for each space and resources dictionary it is kept under, its detail naming it as the other colour warnings do;
 * - `font-not-drawn`: a font whose glyphs, or some of them, are drawn as grey boxes, since neither its program nor one from `fontProvider` gives their outlines, or a font, or a part of one, that could not be read, or whose predefined Encoding CMap is not available, so that its text is drawn from what could be read or not drawn, its subject being the font's key whichever of the renderer and the content interpreter found it;
 * - `image-not-drawn`: an image drawn as a grey placeholder because its data cannot be decoded: a JPXDecode, JBIG2Decode or CCITTFaxDecode filter or another filter that cannot be decoded, a BitsPerComponent that is not 1, 2, 4, 8 or 16, or 16 bits in a space that reads indices;
 * - `image-damaged`: an image whose data or dictionary is damaged: a Decode array or colour key that is not two finite numbers per component, an SMask or Mask of a type the specification does not allow, or a soft mask's Matte of the wrong length, which is ignored, data that ends or fails after some rows, which are drawn and the rest left undrawn, a JPEG whose data holds bytes that none of its blocks codes, drawn whole, or ends before scans that would refine its rows, drawn without them, though neither is looked for in the AC scans of a progressive JPEG decoded at an eighth of its size, which reads its DC scans alone, or an image that cannot be read at all, drawn as a grey placeholder, or an image that is not an image mask in a `d1` glyph procedure, which is not drawn;
 * - `image-over-limit`: an image drawn as a grey placeholder because decoding or drawing it would pass a limit that bounds one image: `maxDecodedBytes` for the filters before a DCTDecode filter, decoded whole, `maxCoefficientBytes` for a JPEG not drawn reduced far enough to be decoded at an eighth of its size, a decoder's own limits, more than 32 filters that decode or a Filter or DecodeParms array of more than 33 items (`render-filter-stages`), a predictor row longer than the image's row in a chain decoded as a stream, not before DCTDecode, unless `predictorRows` is `any` (`predictor-row-bytes`), `maxRenderBytes` or `maxHeldBytes` for its buffers, or box filter weights past 2^53 − 1 (`render-image-weights`);
 * - `image-color-ambiguous`: an image drawn from a JPEG whose three components are labelled R, G and B with no Adobe segment, no JFIF segment and no ColorTransform, its samples converted from YCbCr as ISO 32000-1:2008, 7.4.8, Table 13 has it, where readers built on libjpeg take them as RGB;
 * each image warning is one for each image XObject, named by its XObject resource name and reference (`image /Im1 (12 0 R)`), and one for the inline images, and the image XObjects with no object number, of each content stream, named by the stream that holds them (the page's content, a form, the glyph procedures of a Type 3 font or an annotation's appearance), and each entry of its dictionary ignored as written, and damage to its mask's data, gives an `image-damaged` of its own beside them, the mask's naming it;
 * - `transparency-approximated`: a transparency group composited as a unit as a non-knockout group (ISO 32000-1:2008, 11.4.6), drawn directly at its folded alpha with knockout or a soft mask it does not apply, or drawn as nothing at alpha 0 while it is a knockout group or is under a soft mask never begun, named by its reference, the groups with no object number being one subject, `group`; a group drawn directly, and unmasked when it has a soft mask, because its buffer would pass `maxRenderBytes`, under its subject followed by `:buffer`, with `reason` `max-render-bytes`, or `maxHeldBytes`, with `max-held-bytes`, its detail naming the blend mode it is not composited under, and for an isolated group so drawn, when a paint or group under a blend mode other than Normal is blended inside it, under its subject followed by `:isolated`; the paints of a non-isolated group blended with the group's own content alone because the group alpha it takes in its backdrop with would pass `maxRenderBytes` or `maxHeldBytes` (11.4.8), one warning for the page, under the subject `backdrop`, with `reason` `max-render-bytes` or `max-held-bytes`; a soft mask that failed or was not begun, whose paints and groups are drawn unmasked, one warning for each mask group, named by its reference, and one for the masks with no group of each content stream, a group under a mask never begun being warned of under its own subject instead; a luminosity soft mask's group colour space absent or one such a group cannot use, its backdrop colour or a transfer function name read otherwise than written (11.6.5.2, Table 144, Table 147), under the mask group's subject followed by `:CS`, `:BC` or `:TR`; the paths of a Type 3 glyph described with d1 under a soft mask composited through it in parts because the union of their coverage could not be widened, one warning for the page, under the subject `glyph-union`, with `reason` that of the limit, `max-render-bytes` or `max-held-bytes`;
 * - `shading-approximated`: a shading pattern drawn in one flat colour where it paints a fill and stroke as one object, a stencil mask or a Type 3 glyph's paths united under a soft mask, named by its resource name and reference, one warning for each; the shading patterns with no object number are one warning for each content stream, which names the stream;
 * - `pattern-approximated`: a tiling pattern drawn in one flat colour where it paints a fill and stroke as one object, a stencil mask, a Type 3 glyph's paths united under a soft mask or a stroke in a d1 glyph procedure, or where its cell cannot be tiled: its BBox, XStep or YStep cannot be read, its matrix maps its cell to no area, its tile would pass `maxRenderBytes` or `maxHeldBytes`, with `reason` `max-render-bytes` or `max-held-bytes`, or its cell is not drawn; named by its resource name and reference, one warning for each, the tiling patterns with no object number being one warning for each content stream, which names the stream;
 * - `clip-approximated`: a text clip whose glyphs flatten to more than 65,536 segments together, built glyph by glyph with each glyph's coverage united into the clip rather than as one nonzero path (ISO 32000-1:2008, 9.3.6), so that glyphs meeting inside a pixel can leave a seam, glyphs overlapping inside a pixel cover it more than their area does, and glyphs of opposite winding do not cancel, one warning for each clip, with `reason` `render-path-segments`;
 * - `paint-not-drawn`: one object skipped, a group whose clip fails as it begins included, or a soft mask whose clip in force at its gs fails as the mask begins, with nothing under that clip drawn, each under its begin event's sequence, or glyphs of a text paint skipped alone, one warning for each reason (subject the paint's sequence and the position of the first glyph skipped for that reason, the count of them in the detail), or one glyph drawn as a box past a glyph outline limit (subject the font's key and the glyph's index in its program), with `reason` naming the limit or error that skipped it;
 * - `content-unreadable`: content the interpreter could not read and did not draw: a content stream that cannot be decoded, an object or nested stream that cannot be read, which alone is skipped, or content it cannot parse, which ends the content being read: the rest of the page's content streams, which are read as one (ISO 32000-1:2008, 7.8.2), or the rest of the form, pattern cell, glyph procedure or appearance it is in; a resource the content names that its resource dictionary does not define, or defines as something other than the object the operator needs, whose operator then draws or sets nothing; a text-showing operator with no font set; an operator whose operands are wrong, which is skipped whole and leaves what it would draw out; and a form or pattern that is already being drawn, which is not drawn again; a missing resource is reported once for each category and name, text with no font set once, and a skipped operator once for each operator;
 * - `annotation-not-drawn`: annotations that the `annotations` mode and optional content show but whose normal appearance is not drawn as it stands, one warning for each `reason`: `no-normal-appearance`, an annotation with no normal appearance stream that its AS entry selects, one that cannot be decoded, or no Rect to place one, which is not drawn, since ISO 32000-1:2008, Table 164 leaves drawing one without an appearance to the reader; or `need-appearances`, a widget in a document whose interactive form sets NeedAppearances, drawn from the appearance it has, if any, rather than one constructed for its field (12.7.2, Table 218), unless its appearance stream cannot be decoded, which is `no-normal-appearance`; the detail counts the annotations and names their subtypes; a Popup, a Link whose colour C is the empty array or whose border has width 0 in its BS or, without BS, its Border entry, a widget whose Rect has no width or no height, and a signature field's widget with no normal appearance and the NoView flag set are not reported, since they draw nothing without an appearance;
 * - `warnings-truncated`: warnings past the 256 kept were dropped, with their count in the detail; a warning the content interpreter reports (`content-unreadable`, `annotation-not-drawn`, and `font-not-drawn` for a font it could not read) is kept in place of a renderer warning, so the renderer's warnings are the ones dropped while any is kept.
 */
export type RenderWarningKind =
  | 'icc-profile-unusable'
  | 'calibrated-space-unusable'
  | 'default-space-unusable'
  | 'output-intent-unusable'
  | 'indexed-lookup-short'
  | 'tint-transform-failed'
  | 'colour-space-unreadable'
  | 'colorant-not-omitted'
  | 'font-not-drawn'
  | 'image-not-drawn'
  | 'image-damaged'
  | 'image-over-limit'
  | 'image-color-ambiguous'
  | 'transparency-approximated'
  | 'shading-approximated'
  | 'pattern-approximated'
  | 'clip-approximated'
  | 'paint-not-drawn'
  | 'content-unreadable'
  | 'annotation-not-drawn'
  | 'warnings-truncated';

/** Something renderPage drew otherwise than the page describes, or did not draw: its kind, a detail for a person, and for a colour warning the reason of the error behind it, where it carries one, or `color-space-bytes` for a `colour-space-unreadable` space refused because it counts more than the colour resolver's bound, with no error behind it, for `paint-not-drawn` the limit or error reason that skipped the object, for `clip-approximated` the limit that made the clip approximated, for `transparency-approximated` `max-render-bytes` or `max-held-bytes` for a group whose buffer was refused, the reason of the limit that refused the union of a d1 glyph's paths, `max-render-bytes` or `max-held-bytes`, for those paths composited in parts, and of a soft mask that failed the limit or error reason behind it where that carries one, the reason a clip node it needs failed with before, `soft-mask-subtype` for an S that is neither Alpha nor Luminosity, `soft-mask-transfer` for a TR that cannot be used with no reason of its own, and else `soft-mask-group`, for a mask group stream whose Subtype is not Form or, for a luminosity mask, whose Group dictionary, group colour space or resources cannot be read, with none for a mask whose clip failed with no reason of its own, such as for a device coordinate that is not finite, or whose G is not a stream, which is never begun, for `pattern-approximated` `max-render-bytes` or `max-held-bytes` for a pattern drawn flat because its tile or the copies of its cell laid within one period would pass maxRenderBytes or maxHeldBytes, or the reason of the error met as the cell's BBox, XStep or YStep is read, where it carries one, for `annotation-not-drawn` the reason its appearance is not drawn as it stands, for a `font-not-drawn` the renderer raises the reason of the ParseError or UnsupportedFeatureError that made the font's program or a glyph one that cannot be drawn, where it carries one, or for a `content-unreadable` or `font-not-drawn` forwarded from the content interpreter the reason of the interpreter's warning, where it carries one. */
export interface RenderWarning {
  readonly kind: RenderWarningKind;
  readonly detail: string;
  readonly reason?: RenderWarningReason;
}

/**
 * The reason a RenderWarning can carry: the reason of the error behind it, a `ParseReason`, `UnsupportedFeatureReason`, `ResourceLimitReason`, `InvalidProfileReason` or `InvalidArgumentReason`, each union taken whole, or one of the renderer's own, which no error carries.
 * The class a name came from is not kept, and a name two unions share keeps the meaning of each: `stream-filter` from ParseError means a stream's filter chain or decode parameters are malformed (ISO 32000-1:2008, 7.3.8.2, Table 5), and from UnsupportedFeatureError that the stream names a filter pdfwright does not decode (7.4.1, Table 6) or a Predictor that 7.4.4.4, Table 10 does not define; `xref-entry-offset` is ParseError's, an object not at the offset its cross-reference entry gives (7.3.10, 7.5.4), since InvalidArgumentError's is defined for an incremental save, which never runs under `renderPage`. An InvalidArgumentError behind a render warning carries `detached-input` when an input buffer the document borrows was detached or resized below the byte range it reads.
 * - `color-space-bytes` — A `colour-space-unreadable` space was refused because what it read or built counts more than the colour resolver's bound.
 * - `soft-mask-subtype` — A soft mask's S is neither Alpha nor Luminosity (ISO 32000-1:2008, 11.6.5.2, Table 144).
 * - `soft-mask-transfer` — A soft mask's TR cannot be used, and no error reason says why.
 * - `soft-mask-group` — A soft mask's group stream has a Subtype other than Form or, for a luminosity mask, a Group dictionary, group colour space or resources that cannot be read, and no error reason says why.
 * - `no-normal-appearance` — An annotation has no normal appearance stream that its AS entry selects, one that cannot be decoded, or no Rect to place one (ISO 32000-1:2008, Table 164).
 * - `need-appearances` — A widget in a document whose interactive form sets NeedAppearances is drawn from the appearance it has rather than one constructed for its field (ISO 32000-1:2008, 12.7.2, Table 218).
 */
export type RenderWarningReason =
  | ParseReason
  | UnsupportedFeatureReason
  | ResourceLimitReason
  | InvalidProfileReason
  | InvalidArgumentReason
  | 'color-space-bytes'
  | 'soft-mask-subtype'
  | 'soft-mask-transfer'
  | 'soft-mask-group'
  | 'no-normal-appearance'
  | 'need-appearances';

/** The reason of `error` a render warning built from it carries: that of a ParseError, UnsupportedFeatureError, ResourceLimitError or InvalidProfileError, or of an InvalidArgumentError other than a source refusal, which propagates rather than becoming a warning; undefined for any other value or an error without one. */
export const errorReason = (error: unknown): RenderWarningReason | undefined =>
  error instanceof ParseError ||
  error instanceof UnsupportedFeatureError ||
  error instanceof ResourceLimitError ||
  error instanceof InvalidProfileError ||
  (error instanceof InvalidArgumentError && !isSourceRefusal(error))
    ? error.reason
    : undefined;

/** The option a warning's detail names as refusing a buffer, for the reason of the refusal: `maxHeldBytes` for `max-held-bytes`, and `maxRenderBytes` otherwise. */
export const bufferLimitName = (reason: RenderWarningReason | undefined): string => (reason === 'max-held-bytes' ? 'maxHeldBytes' : 'maxRenderBytes');

/** The most warnings a page keeps before the rest are counted in one `warnings-truncated` warning. */
export const MAX_RENDER_WARNINGS = 256;

// The most code points a kept warning's subject and detail hold.
const MAX_WARNING_CHARACTERS = 256;

/** The first 256 code points of `text`, as a kept warning's subject and detail hold, rebuilt from them, since a slice of a string can keep the whole string alive. */
export const cutWarningText = (text: string): string =>
  text.length <= MAX_WARNING_CHARACTERS
    ? text
    : Array.from(text.slice(0, 2 * MAX_WARNING_CHARACTERS))
        .slice(0, MAX_WARNING_CHARACTERS)
        .join('');

/** The bytes of a name a warning quotes (quotedName). */
export const MAX_QUOTED_NAME_BYTES: number = MAX_WARNING_CHARACTERS;

/** The first 256 bytes of a name written as `bytes`, as Latin-1 characters, as a kept warning's subject and detail quote it: each byte is one code point, so a detail that quotes it is cut to the same text as one that quotes the whole name, and quoting a name of any length decodes at most 256 bytes. */
export const quotedName = (bytes: Uint8Array): string => {
  let text = '';
  for (const byte of bytes.subarray(0, MAX_QUOTED_NAME_BYTES)) {
    text += String.fromCodePoint(byte);
  }
  return text;
};

// The key a warning is deduplicated under: its kind and its subject cut as kept.
const keyOf = (kind: RenderWarningKind, subject: string): string => `${kind}\u0000${cutWarningText(subject)}`;

// A kept warning, its key, and whether it reports what the content interpreter found, which a renderer warning never displaces.
interface Kept {
  readonly key: string;
  readonly warning: RenderWarning;
  forwarded: boolean;
}

/**
 * The warnings of one page: one per kind and subject (a font's key, an image's reference, the stream that holds an object with no identity of its own, a colour warning's detail), the first kept, each subject and detail cut to its first 256 code points, so that subjects alike in those are one subject.
 * It keeps at most 256 warnings and their keys, and past that counts every warning whose key is not a kept one, repeats included, so its memory does not grow with the warnings a page produces; it is dropped when the call returns.
 * A forwarded warning, one the content interpreter found, is kept within the 256 in place of the renderer's warning added last when the store is full, which is then counted as dropped, so that renderer warnings never crowd out what the interpreter reports; it is dropped only when all 256 kept warnings are forwarded ones.
 */
export class RenderWarnings {
  private readonly kept: Array<Kept> = [];
  private readonly keys = new Map<string, Kept>();
  private dropped = 0;

  /** Adds a warning the renderer found. */
  add(kind: RenderWarningKind, subject: string, detail: string, reason?: RenderWarningReason): void {
    this.keep(kind, subject, detail, reason, false);
  }

  /** Adds a warning the content interpreter found; one whose key is already kept from the renderer marks that warning forwarded, as if it had been added so. */
  addForwarded(kind: RenderWarningKind, subject: string, detail: string, reason?: RenderWarningReason): void {
    this.keep(kind, subject, detail, reason, true);
  }

  private keep(kind: RenderWarningKind, subject: string, detail: string, reason: RenderWarningReason | undefined, forwarded: boolean): void {
    const key = keyOf(kind, subject);
    const found = this.keys.get(key);
    if (found !== undefined) {
      found.forwarded ||= forwarded;
      return;
    }
    if (this.kept.length === MAX_RENDER_WARNINGS) {
      this.dropped++;
      const displaced = forwarded ? this.kept.findLastIndex(entry => !entry.forwarded) : -1;
      if (displaced < 0) {
        return;
      }
      const [removed] = this.kept.splice(displaced, 1);
      if (removed !== undefined) {
        this.keys.delete(removed.key);
      }
    }
    const kept = cutWarningText(detail);
    const entry: Kept = { key, warning: reason === undefined ? { kind, detail: kept } : { kind, detail: kept, reason }, forwarded };
    this.keys.set(key, entry);
    this.kept.push(entry);
  }

  /** Counts `count` further warnings as dropped: the forwarded warnings past those PendingWarnings holds, which adding them would each have dropped. */
  countDropped(count: number): void {
    this.dropped += count;
  }

  /** The kept warnings in the order they were first added, then a `warnings-truncated` warning when any were dropped. */
  list(): ReadonlyArray<RenderWarning> {
    const kept = this.kept.map(({ warning }) => warning);
    return this.dropped === 0 ? kept : [...kept, { kind: 'warnings-truncated', detail: truncatedDetail(this.dropped, MAX_RENDER_WARNINGS) }];
  }
}

// A forwarded warning PendingWarnings holds, its subject and detail cut as RenderWarnings keeps them.
interface Pending {
  readonly kind: RenderWarningKind;
  readonly subject: string;
  readonly detail: string;
  readonly reason: RenderWarningReason | undefined;
}

/**
 * The forwarded warnings of a page, gathered while the content interpreter runs and added to the page's RenderWarnings after it returns, with the same result as adding each when it is reported: the first warning of each of the first 256 keys, in the order they were first reported, and a count of the warnings reported past them whose key is not among them, repeats included.
 * Adding the first 256 keys' warnings leaves 256 forwarded warnings kept, which none displaces, so each later warning with another key would only be counted as dropped; its memory is therefore at most 256 warnings and their keys, each subject and detail cut to 256 code points, whatever the count of warnings reported, and it is dropped when the call returns.
 */
export class PendingWarnings {
  private readonly first = new Map<string, Pending>();
  private past = 0;

  /** Holds a warning the content interpreter found, for `addTo`. */
  add(kind: RenderWarningKind, subject: string, detail: string, reason?: RenderWarningReason): void {
    const key = keyOf(kind, subject);
    if (this.first.has(key)) {
      return;
    }
    if (this.first.size < MAX_RENDER_WARNINGS) {
      this.first.set(key, { kind, subject: cutWarningText(subject), detail: cutWarningText(detail), reason });
    } else {
      this.past++;
    }
  }

  /** The warnings held, at most MAX_RENDER_WARNINGS. */
  get held(): number {
    return this.first.size;
  }

  /** Adds the warnings held to `warnings`, which must hold no forwarded warning yet, as forwarded ones, as if each warning given to `add` were added in turn. */
  addTo(warnings: RenderWarnings): void {
    for (const { kind, subject, detail, reason } of this.first.values()) {
      warnings.addForwarded(kind, subject, detail, reason);
    }
    warnings.countDropped(this.past);
  }
}
