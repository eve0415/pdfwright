import { PdfwrightError } from './pdfwrightError.ts';

/**
 * Typed reasons for unsupported ICC, compressed image, JPEG process, PNG chunk, DeviceN or NChannel behaviour, and content that colour conversion would have to convert in more than one way; `jpeg-*` reasons follow ITU-T T.81:1992, Annex B process markers, with `jpeg-process` also covering a number of lines defined by a DNL segment (B.2.5), `jpeg-components` a frame of other than 1, 3 or 4 components (B.2.2), and `jpeg-color-transform` an Adobe APP14 transform flag above 2, or of 2 on fewer than four components, `png-critical-chunk` is an unknown critical chunk under PNG Third Edition, 5.4, `produced-stream` is a stream whose data an edit such as colour conversion generates only when the document is saved, `external-stream` is a stream whose data is in an external file (ISO 32000-1:2008, 7.3.8.2, Table 5, F), `shared-carrier` is a pattern, annotation appearance or Type 3 glyph, or a form that cannot take a copy, that content paints in ways that convert it differently, `stream-filter` is a stream filter pdfwright does not decode (ISO 32000-1:2008, 7.4.1, Table 6), and `crypt-filter` is a Crypt filter other than Identity, which needs decryption (7.4.10). The `font-*` reasons are font files with CFF outlines, a font collection, WOFF2 compression, a WOFF flavor that is no sfnt version, or no Unicode `cmap` subtable. The `illustrator-*` reasons are model values `@pdfwright/illustrator` reads but does not write: `illustrator-artboards` is more than one artboard, `illustrator-open-path` is an open subpath, `illustrator-stroke-style` is a stroke cap, join, miter limit or dash other than the butt caps, miter joins, miter limit of 10 and solid line it draws, and `illustrator-raster-spot-alternate` is a spot raster with an RGB alternate. The `native-*` reasons are Illustrator native data that `@pdfwright/illustrator` cannot read into its model: `native-raster-format` is binary data the reader cannot size, such as a raster that is not 8 bits per component. The other `native-*` reasons name the kind of content the reader would otherwise skip, refused because the caller asked it to refuse such content: `native-appearance`, `native-filled-clip`, `native-guide`, `native-hidden-object`, `native-object-transparency`, `native-plugin-art`, `native-point-path`, `native-raster-colour`, `native-raster-overprint`, `native-raster-transform`, `native-text` and `native-unpainted-path`.
 * `optional-content` is page artwork or resources with optional content that placement refuses to copy. `optional-content-conflict` is a source or target layer configuration that prevents placement from preserving optional content.
 */
export type UnsupportedFeatureReason =
  | 'compressed-rgb-image'
  | 'crypt-filter'
  | 'device-n-components'
  | 'device-n-stitching'
  | 'external-stream'
  | 'font-cff'
  | 'font-cmap'
  | 'font-collection'
  | 'font-flavor'
  | 'font-woff2'
  | 'icc-mpet'
  | 'icc-version-5'
  | 'illustrator-artboards'
  | 'illustrator-open-path'
  | 'illustrator-raster-spot-alternate'
  | 'illustrator-stroke-style'
  | 'jpeg-12-bit'
  | 'jpeg-arithmetic'
  | 'jpeg-color-transform'
  | 'jpeg-components'
  | 'jpeg-lossless'
  | 'jpeg-process'
  | 'jpx-color-space'
  | 'luminosity-compressed-rgb-image'
  | 'native-appearance'
  | 'native-filled-clip'
  | 'native-guide'
  | 'native-hidden-object'
  | 'native-object-transparency'
  | 'native-plugin-art'
  | 'native-point-path'
  | 'native-raster-colour'
  | 'native-raster-format'
  | 'native-raster-overprint'
  | 'native-raster-transform'
  | 'native-text'
  | 'native-unpainted-path'
  | 'nchannel-process'
  | 'optional-content'
  | 'optional-content-conflict'
  | 'png-critical-chunk'
  | 'produced-stream'
  | 'shared-carrier'
  | 'stream-filter';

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
