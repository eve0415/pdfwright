import type { DrawShape, PaintEvent } from '../../content/interpreter.ts';
import type { Matrix } from '../../content/matrix.ts';
import type { PageRender } from '../page/pageRender.ts';
import type { PathSegment, Point } from '../path.ts';

import { MIDDLE_GREY } from '../page/paintColour.ts';
import { holdingStream, namedReference, referenceSubject } from '../page/warningSubject.ts';

/**
 * An image a paint draws: the paint event, its image or inline image shape, the matrix from the image's unit square to device space (the CTM followed by the device matrix, ISO 32000-1:2008, 8.9.4), the paint's fill alpha folded with the enclosing groups' from 0 to 255, and for a stencil mask the colour it paints in sRGB, undefined for an image that is not a mask and for a fill space that paints nothing.
 */
export interface ImagePaint {
  readonly paint: PaintEvent;
  readonly shape: Extract<DrawShape, { readonly kind: 'image' | 'inline-image' }>;
  readonly toDevice: Matrix;
  readonly alpha: number;
  readonly fill: readonly [red: number, green: number, blue: number] | undefined;
}

const corner = ([a, b, c, d, e, f]: Matrix, x: number, y: number): Point => ({ x: a * x + c * y + e, y: b * x + d * y + f });

/**
 * Draws an image as a placeholder, since images are not decoded: its unit square mapped by `toDevice`, filled by the nonzero rule in sRGB 128 128 128 at the paint's alpha, with one `image-not-drawn` warning for each image XObject, whose subject is its reference and whose detail names it by its XObject resource name and reference, and one for the inline images of each content stream, which have no identity of their own, whose subject and detail are the stream that holds them.
 * No image data is read or charged beyond what the interpreter read.
 */
export const drawImage = (page: PageRender, image: ImagePaint): void => {
  const { shape, toDevice } = image;
  const { paint } = image;
  if (shape.kind === 'image' && shape.reference !== undefined) {
    const name = namedReference(page.document, paint.resources, 'XObject', shape.reference);
    page.warn('image-not-drawn', referenceSubject(shape.reference), `images are not decoded, so image ${name} is drawn as a grey placeholder`);
  } else {
    const stream = holdingStream(page.document, paint.context, paint.resourceChain);
    const what = shape.kind === 'image' ? 'images with no object number' : 'inline images';
    page.warn(
      'image-not-drawn',
      `${shape.kind}:${stream.key}`,
      `images are not decoded, so the ${what} in ${stream.description} are drawn as grey placeholders`,
    );
  }
  const edge = (x: number, y: number): PathSegment => ({ kind: 'line', end: corner(toDevice, x, y) });
  page.fillPath(
    { subpaths: [{ start: corner(toDevice, 0, 0), segments: [edge(1, 0), edge(1, 1), edge(0, 1)], closed: true }], fillRule: 'nonzero' },
    MIDDLE_GREY,
    image.alpha,
  );
};
