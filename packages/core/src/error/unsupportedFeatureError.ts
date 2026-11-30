import { PdfwrightError } from './pdfwrightError.ts';

/** Typed reasons for unsupported ICC, compressed image, JPEG process, PNG chunk, DeviceN or NChannel behaviour, and content that colour conversion would have to convert in more than one way; `jpeg-*` reasons follow ITU-T T.81:1992, Annex B process markers, with `jpeg-process` also covering a number of lines defined by a DNL segment (B.2.5), `jpeg-components` a frame of other than 1, 3 or 4 components (B.2.2), and `jpeg-color-transform` an Adobe APP14 transform flag above 2, or of 2 on fewer than four components, `png-critical-chunk` is an unknown critical chunk under PNG Third Edition, 5.4, and `shared-carrier` is a pattern, annotation appearance or Type 3 glyph, or a form that cannot take a copy, that content paints in ways that convert it differently. */
export type UnsupportedFeatureReason =
  | 'png-critical-chunk'
  | 'icc-version-5'
  | 'icc-mpet'
  | 'compressed-rgb-image'
  | 'luminosity-compressed-rgb-image'
  | 'jpx-color-space'
  | 'jpeg-progressive'
  | 'jpeg-arithmetic'
  | 'jpeg-lossless'
  | 'jpeg-12-bit'
  | 'jpeg-components'
  | 'jpeg-multi-scan'
  | 'jpeg-color-transform'
  | 'jpeg-process'
  | 'device-n-components'
  | 'device-n-stitching'
  | 'nchannel-process'
  | 'shared-carrier';

/** An input uses a feature the requested operation cannot process. */
export class UnsupportedFeatureError extends PdfwrightError {
  override readonly code = 'unsupported-feature' as const;
  readonly reason: UnsupportedFeatureReason | undefined;

  constructor(message: string, reason?: UnsupportedFeatureReason) {
    super(message, 'unsupported-feature');
    this.name = 'UnsupportedFeatureError';
    this.reason = reason;
  }
}
