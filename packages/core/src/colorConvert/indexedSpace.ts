import type { RenderingIntent } from '../icc/iccStructure.ts';
import type { PdfDirectObject } from '../object/pdfObject.ts';
import type { RewriteColorOptions } from './rewriteContent.ts';
import type { SourceSpace } from './sourceSpace.ts';

import { ValidationError } from '../error/validationError.ts';
import { pdfArray, pdfInteger, pdfName, pdfString } from '../object/pdfObject.ts';

import { conversionTransform } from './conversionTransforms.ts';
import { DEFINITION_INTENT } from './sourceSpace.ts';

type IndexedSpace = Extract<SourceSpace, { kind: 'indexed' }>;

const lookupFor = (options: RewriteColorOptions, indexed: IndexedSpace, painted: RenderingIntent): Uint8Array | undefined => {
  const { base } = indexed;
  if (base.kind !== 'rgb' && base.kind !== 'gray') {
    return undefined;
  }
  const channels = base.kind === 'rgb' ? 3 : 1;
  if (indexed.lookup.length !== (indexed.hival + 1) * channels) {
    throw new ValidationError('Indexed lookup length disagrees with hival and its base space', 'color-space');
  }
  const intent = options.intent === undefined || options.intent === 'document' ? painted : options.intent;
  const { source } = base;
  const transform = conversionTransform(options, source, intent);
  const output = new Uint8Array((indexed.hival + 1) * 4);
  // ISO 32000-1:2008, 8.6.6.3: each lookup entry stores one base-space colour; painted indices remain unchanged.
  transform.convertRow8(indexed.lookup, output, indexed.hival + 1);
  return output;
};

/** The Indexed space over DeviceCMYK that `space` converts to, or undefined for one whose base needs no conversion. With the `document` intent its colours are converted with `painted`, the intent of what alone uses the space, and by default with that of a colour space definition. */
export const convertedIndexedSpace = (
  options: RewriteColorOptions,
  space: IndexedSpace,
  painted: RenderingIntent = DEFINITION_INTENT,
): PdfDirectObject | undefined => {
  const lookup = lookupFor(options, space, painted);
  return lookup === undefined ? undefined : pdfArray([pdfName('Indexed'), pdfName('DeviceCMYK'), pdfInteger(space.hival), pdfString(lookup, 'hex')]);
};
