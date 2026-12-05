import type { DrawShape, PaintEvent } from '../../content/interpreter.ts';
import type { Matrix } from '../../content/matrix.ts';
import type { PageRender } from '../page/pageRender.ts';
import type { PathSegment, Point } from '../path.ts';

import { MIDDLE_GREY, referenceSubject } from '../page/paintColour.ts';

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
 * Draws an image as a placeholder, since images are not decoded: its unit square mapped by `toDevice`, filled by the nonzero rule in sRGB 128 128 128 at the paint's alpha, with one `image-not-drawn` warning per image, whose subject is the image XObject's reference or, for an inline image, which has no identity of its own, the sequence of the paint's draw event (PageRender `sequence`).
 * No image data is read or charged beyond what the interpreter read.
 */
export const drawImage = (page: PageRender, image: ImagePaint): void => {
  const { shape, toDevice } = image;
  const subject = shape.kind === 'image' && shape.reference !== undefined ? referenceSubject(shape.reference) : `inline:${String(page.sequence)}`;
  page.warn('image-not-drawn', subject, 'images are not decoded, so the image is drawn as a grey placeholder');
  const edge = (x: number, y: number): PathSegment => ({ kind: 'line', end: corner(toDevice, x, y) });
  page.fillPath(
    { subpaths: [{ start: corner(toDevice, 0, 0), segments: [edge(1, 0), edge(1, 1), edge(0, 1)], closed: true }], fillRule: 'nonzero' },
    MIDDLE_GREY,
    image.alpha,
  );
};
