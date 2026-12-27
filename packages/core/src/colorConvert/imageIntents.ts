import type { DocumentInternals } from '../document/documentInternals.ts';
import type { LoadedDocument } from '../document/loadDocument.ts';
import type { RenderingIntent } from '../icc/iccStructure.ts';
import type { PdfStream } from '../object/objectValues.ts';
import type { PdfReference } from '../object/pdfObject.ts';
import type { PaintPlan } from './paintScan.ts';
import type { RewriteColorOptions } from './rewriteContent.ts';

import { internalsOf } from '../document/documentInternals.ts';
import { ValidationError } from '../error/validationError.ts';
import { nameEquals } from '../object/objectValues.ts';
import { pdfName } from '../object/pdfObject.ts';

import { scanPaint } from './paintScan.ts';
import { intentOf } from './rewriteContent.ts';

/** The rendering intent that the colours of the image `reference` names are converted with; one that content paints under two intents throws ValidationError `color-space`, so ask only for an image that is converted. */
export type ImageIntents = (reference: PdfReference, image: PdfStream) => RenderingIntent;

const XOBJECT = pdfName('XObject').bytes;
const SUBTYPE = pdfName('Subtype').bytes;
const INTENT = pdfName('Intent').bytes;

type PaintedIntents = ReadonlyMap<number, RenderingIntent | 'conflict'>;

/** The intent in force where content paints each image without an Intent entry, by object number, or `conflict` for one painted under more than one. */
const paintedIntents = ({ objects }: DocumentInternals, plan: PaintPlan): PaintedIntents => {
  const painted = new Map<number, RenderingIntent | 'conflict'>();
  // ISO 32000-1:2008, 8.6.5.8: an image without an Intent entry is painted with the rendering intent in force at its Do, which the paint plan records for every Do operator of the content it follows, in the resource dictionary the name resolves in.
  for (const { resources, uses } of plan.painted) {
    const category = objects.deref(resources.get(XOBJECT));
    if (category?.kind !== 'dictionary') {
      continue;
    }
    for (const use of uses) {
      const value = category.entries.get(use.name);
      const image = objects.deref(value);
      if (image?.kind !== 'stream' || value?.kind !== 'reference' || image.dictionary.get(INTENT) !== undefined) {
        continue;
      }
      if (!nameEquals(objects.deref(image.dictionary.get(SUBTYPE)), 'Image')) {
        continue;
      }
      const previous = painted.get(value.objectNumber);
      painted.set(value.objectNumber, previous === undefined || previous === use.entry.intent ? use.entry.intent : 'conflict');
    }
  }
  return painted;
};

/** Finds the intents of images: that of the options, or with `document` that of the image's Intent entry or else the one in force where the content that `plan` follows paints it, relativeColorimetric for an image that content does not paint. The content is followed when the first image is asked for. */
export const imageIntents = (document: LoadedDocument, options: RewriteColorOptions, plan?: PaintPlan): ImageIntents => {
  const internals = internalsOf(document);
  if (internals === undefined) {
    throw new ValidationError('document internals are unavailable');
  }
  const { intent } = options;
  if (intent !== undefined && intent !== 'document') {
    return () => intent;
  }
  let followed = plan;
  let painted: PaintedIntents | undefined;
  return ({ objectNumber }, image) => {
    if (painted === undefined) {
      painted = paintedIntents(internals, followed ?? scanPaint(document, options));
      // What converts an image holds this function until the document is saved, and needs the plan no more.
      followed = undefined;
    }
    const own = internals.objects.deref(image.dictionary.get(INTENT));
    if (own?.kind === 'name') {
      return intentOf(own.bytes);
    }
    const found = painted.get(objectNumber) ?? 'relativeColorimetric';
    if (found === 'conflict') {
      throw new ValidationError('shared image is used under different rendering intents', 'color-space');
    }
    return found;
  };
};
