import type { DocumentInternals } from '../../document/documentInternals.ts';
import type { PdfDictionaryEntries, PdfReference } from '../../object/pdfObject.ts';
import type { StreamBytes } from '../../object/streamBytes.ts';
import type { RenderWarningReason } from '../page/renderWarnings.ts';
import type { ImageEntries } from './imageDescription.ts';

import { ParseError } from '../../error/parseError.ts';
import { ResourceLimitError } from '../../error/resourceLimitError.ts';
import { DEFAULT_KEPT_STATE_SCALE_BYTES, scaledCount } from '../keptStateScale.ts';
import { cutWarningText } from '../page/renderWarnings.ts';
import { referenceSubject } from '../page/warningSubject.ts';

import { readImageEntries } from './imageDescription.ts';

/** What reading an image's dictionary came to: its entries, the first filter that cannot be decoded, or why it is drawn as the placeholder, an `image-damaged` dictionary or an `image-over-limit` Filter or DecodeParms array, with the error's reason. */
export type ImageReading =
  | ImageEntries
  | { readonly kind: 'undecodable'; readonly filter: string }
  | {
      readonly kind: 'refused';
      readonly warning: 'image-damaged' | 'image-over-limit';
      readonly why: string;
      readonly reason: RenderWarningReason | undefined;
    };

/** The image dictionaries one call keeps read: at most 1,024 at the default keptStateScaleBytes, which scales it. */
export const KEPT_IMAGE_READS = 1024;

// A text kept: a warning's detail is cut to its first 256 code points, so a text cut to as many loses nothing a warning shows, and it is rebuilt from its code points, so that it holds them in one piece.
const cut = (text: string): string => Array.from(cutWarningText(text)).join('');

/**
 * Reads an image's dictionary with readImageEntries, and gives what the reading came to, an error it throws for a damaged dictionary or an over-long Filter or DecodeParms array included; any other error propagates.
 * An image XObject's reading is kept under its reference for the rest of the call, so that no later paint of it, through however many forms, reads its Filter arrays or its grid again or is charged for them; inline images and image XObjects with no object number are read at each paint.
 * Every paint, one from a kept reading included, still takes the document's objects from the dictionary (describeImage): with no charge, each stream's DecodeParms and at most one item of it for each of its at most MAX_FILTER_ENTRIES filter names, the SMask or Mask stream and a soft mask's ColorSpace; and the Decode, colour key and Matte arrays, whose items are charged as they are read (NumberArray).
 * Kept are at most KEPT_IMAGE_READS readings, the one used least recently dropped past them and read and charged again at its next paint. A reading holds no object of the document: an image's and its mask's grids, Interpolate and filter names, at most MAX_FILTER_ENTRIES names of a filter this library decodes for each stream and no Decode, colour key or Matte numbers, or else a warning's detail cut to 256 code points, and of the filter names that name no filter only the one its warning quotes, cut to 256 bytes and held in one piece, for the image or for its mask; measured on Node 26 at most about 1,122 bytes each beside that name, so the kept readings hold at most 1,024 × (1,122 + 256) bytes, about 1.4 MiB, at the default renderPage `keptStateScaleBytes`, which scales the count (`scaledCount`). All are dropped when the document's object revision changes, since a reference names an object of one revision, and when the call returns.
 */
export class ImageReads {
  private readonly document: DocumentInternals;
  // Least recently used first.
  private kept = new Map<string, ImageReading>();
  private revision: number;
  // KEPT_IMAGE_READS scaled by `keptStateScaleBytes`.
  private readonly maxKept: number;

  /** `keptStateScaleBytes` is renderPage's option of that name, DEFAULT_KEPT_STATE_SCALE_BYTES by default. */
  constructor(document: DocumentInternals, keptStateScaleBytes: number = DEFAULT_KEPT_STATE_SCALE_BYTES) {
    this.document = document;
    this.revision = document.objects.objectRevision;
    this.maxKept = scaledCount(KEPT_IMAGE_READS, keptStateScaleBytes);
  }

  /** What reading the dictionary or inline parameters `dictionary` of an image, with `data`, comes to: kept under `reference` when given. */
  read(reference: PdfReference | undefined, dictionary: PdfDictionaryEntries, data: StreamBytes, stencil: boolean, inline: boolean): ImageReading {
    if (reference === undefined) {
      return this.reading(dictionary, data, stencil, inline);
    }
    if (this.document.objects.objectRevision !== this.revision) {
      this.revision = this.document.objects.objectRevision;
      this.kept = new Map();
    }
    const key = referenceSubject(reference);
    const known = this.kept.get(key);
    if (known !== undefined) {
      this.kept.delete(key);
      this.kept.set(key, known);
      return known;
    }
    const reading = this.reading(dictionary, data, stencil, inline);
    if (this.kept.size >= this.maxKept) {
      const [oldest] = this.kept.keys();
      if (oldest !== undefined) {
        this.kept.delete(oldest);
      }
    }
    this.kept.set(key, reading);
    return reading;
  }

  private reading(dictionary: PdfDictionaryEntries, data: StreamBytes, stencil: boolean, inline: boolean): ImageReading {
    try {
      const read = readImageEntries(this.document, dictionary, data, stencil, inline);
      return read.kind === 'undecodable' ? { kind: 'undecodable', filter: cut(read.filter) } : read;
    } catch (error: unknown) {
      if (error instanceof ParseError) {
        return { kind: 'refused', warning: 'image-damaged', why: cut(error.message), reason: error.reason };
      }
      if (error instanceof ResourceLimitError && error.reason === 'render-filter-stages') {
        return { kind: 'refused', warning: 'image-over-limit', why: cut(error.message), reason: error.reason };
      }
      throw error;
    }
  }
}
