import type { LoadedDocument } from '../document/loadDocument.ts';
import type { MetadataChange } from '../metadata/setMetadata.ts';
import type { PdfReference } from '../object/pdfObject.ts';
import type { PdfX4PageChange, PdfX4PageOptions } from '../pdfx/preparePages.ts';
import type { PdfX4MetadataOptions } from '../pdfx/writeMetadata.ts';
import type { OutputIntentChange, OutputIntentOptions } from '../pdfx/writeOutputIntent.ts';
import type { FormConversionReport } from './convertForms.ts';
import type { GroupConversionReport, GroupFindings } from './convertGroups.ts';
import type { ImageConversionReport, ResourceSurvey } from './convertImages.ts';
import type { IndexedConversionReport } from './convertIndexed.ts';
import type { MeshConversionReport } from './convertMeshes.ts';
import type { OtherCarrierReport } from './convertOtherCarriers.ts';
import type { ShadingConversionReport } from './convertShadings.ts';
import type { SpotConversionReport } from './convertSpots.ts';
import type { RewriteColorOptions } from './rewriteContent.ts';
import type { PageRewriteReport } from './rewritePage.ts';

import { requireInternals, withDocumentOperation } from '../document/documentInternals.ts';
import { ValidationError } from '../error/validationError.ts';
import { parseIccProfile } from '../icc/iccProfile.ts';
import { preparePdfX4Pages } from '../pdfx/preparePages.ts';
import { writePdfX4Metadata } from '../pdfx/writeMetadata.ts';
import { writeGtsPdfxOutputIntent } from '../pdfx/writeOutputIntent.ts';

import { ambiguousJpegs, withConversionTransforms } from './conversionTransforms.ts';
import { convertForms } from './convertForms.ts';
import { convertTransparencyGroups } from './convertGroups.ts';
import { convertImages } from './convertImages.ts';
import { convertIndexedSpaces } from './convertIndexed.ts';
import { convertMeshShadings } from './convertMeshes.ts';
import { convertOtherCarriers } from './convertOtherCarriers.ts';
import { convertShadings } from './convertShadings.ts';
import { convertSpotSpaces, spotSpaces } from './convertSpots.ts';
import { withDeferredDeletes } from './discardedObjects.ts';
import { imageIntents } from './imageIntents.ts';
import { carrierScanBudget, scanPaint, shadingIntents } from './paintScan.ts';
import { checkConversionRefusals } from './preflight.ts';
import { rewritePageColors } from './rewritePage.ts';
import { DefaultSpaces, splitSharedShadings } from './sharedShadings.ts';

/** Requires source RGB and output CMYK ICC bytes plus an output condition; compressed RGB images default to ICC-tagged keep, `pdfx` is off unless supplied, profiles default to a 24 MiB cap, and conversion refusals use typed ValidationError or UnsupportedFeatureError reasons under ICC.1:2022 and ISO 32000-1:2008, 8.6. */
export interface ConvertToCmykOptions extends Omit<RewriteColorOptions, 'sourceRgbProfile' | 'outputProfile'> {
  /** ICC profile for untagged DeviceRGB colours. */
  readonly sourceRgbProfile: Uint8Array;
  /** Output-class CMYK profile for conversion and the output intent. */
  readonly outputProfile: Uint8Array;
  /** Printing condition and existing-intent policy. */
  readonly outputIntent: Omit<OutputIntentOptions, 'outputProfile' | 'pdfx'>;
  /** PDF/X-4 page and metadata options; omitted or false skips those steps. The optional version accepts only 'PDF/X-4' and does not change the output. */
  readonly pdfx?: (PdfX4MetadataOptions & PdfX4PageOptions & { readonly version?: 'PDF/X-4' }) | false;
}

/** Counts converted page, form, image, colour-space, shading, mesh, group, and annotation carriers and reports output-intent and optional PDF/X changes under ISO 32000-1:2008, 8.6 and 14.11.5. */
export interface ConversionReport {
  readonly page: PageRewriteReport;
  readonly forms: FormConversionReport;
  readonly images: ImageConversionReport;
  /** The converted image XObjects, those that inline images moved to included, whose JPEG labels its three components R, G and B with no Adobe segment, no JFIF segment and no ColorTransform. Their samples were converted from YCbCr, as ISO 32000-1:2008, 7.4.8, Table 13 has it, where readers built on libjpeg take them as RGB, so the colours may not be those a proof showed. */
  readonly ambiguousJpegs: ReadonlyArray<PdfReference>;
  readonly indexed: IndexedConversionReport;
  readonly spots: SpotConversionReport;
  readonly shadings: ShadingConversionReport;
  readonly meshes: MeshConversionReport;
  readonly groups: GroupConversionReport;
  readonly otherCarriers: OtherCarrierReport;
  readonly outputIntent: OutputIntentChange;
  readonly pageBoxes: PdfX4PageChange | undefined;
  readonly metadata: MetadataChange | undefined;
}

/** Writes the output intent for the caller's CMYK profile, converts reachable RGB and calibrated colours to that profile, and with `pdfx` set adds missing TrimBoxes, page groups and PDF/X-4 identification. */
export const convertToCmyk = (document: LoadedDocument, options: ConvertToCmykOptions): ConversionReport => {
  // Made before the operation starts, so that an invalid limit is refused before anything is charged to a budget the call runs under.
  const budget = carrierScanBudget(options.maxCarrierScanSteps);
  return withDocumentOperation(document, () => {
    const sourceRgbProfile = parseIccProfile(options.sourceRgbProfile);
    const outputProfile = parseIccProfile(options.outputProfile);
    if (sourceRgbProfile.header.colorSpace !== 'RGB') {
      throw new ValidationError('sourceRgbProfile must be an RGB ICC profile', 'color-space');
    }
    const policy = options.outputIntent.existing === undefined ? {} : { existing: options.outputIntent.existing };
    const checkProfiles = checkConversionRefusals(document, outputProfile, { outputIntent: policy });
    const conversion: RewriteColorOptions = { ...options, sourceRgbProfile, outputProfile };
    const pdfx = options.pdfx !== undefined && options.pdfx !== false;
    const internals = requireInternals(document);
    const previous = internals.objects.fork();
    const version = internals.pdfX4VersionState();
    try {
      return withConversionTransforms(conversion, () => {
        // The first reason given is the one an incremental save reports, and the output intent would give its own.
        internals.objects.requireFullRewrite('color-conversion');
        const outputIntent = writeGtsPdfxOutputIntent(document, { outputProfile: options.outputProfile, ...options.outputIntent, pdfx });
        const converted = withDeferredDeletes(document, internals, () => {
          // ISO 32000-1:2008, 11.6.5.2, Table 144: a luminosity mask takes its values from the RGB content of its group, so masks are planned before any other pass converts that content.
          const findings: GroupFindings = { refusal: undefined, patternSpace: undefined };
          const groups = convertTransparencyGroups(document, conversion, findings);
          const { refusal, patternSpace } = findings;
          // ISO 32000-1:2008, 8.10.1, 8.7.3.1 and 9.6.5: forms, coloured tiling patterns and Type 3 glyphs start in the graphics state of the content that paints them, so they are planned from that content before any of it is rewritten, and every refusal of the plan comes before its first write.
          const plan = scanPaint(document, conversion, budget, patternSpace);
          const forms = convertForms(document, conversion, plan);
          const page = rewritePageColors(document, conversion, patternSpace);
          const survey: ResourceSurvey = { colorSpaces: false, shadings: false, defaults: new DefaultSpaces() };
          const intents = imageIntents(document, conversion, plan);
          const images = convertImages(document, conversion, intents, survey);
          // The passes after the images read the colour spaces, DefaultCMYK among them, so its profile is checked before they do, and again once every pass has written.
          checkProfiles();
          const indexed = survey.colorSpaces ? convertIndexedSpaces(document, conversion, intents) : { indexed: 0 };
          const shared = spotSpaces(document);
          const spots = survey.colorSpaces ? convertSpotSpaces(document, conversion, shared, intents) : { separations: 0, deviceN: 0, approximations: [] };
          if (survey.shadings && survey.defaults.texts.size > 1) {
            splitSharedShadings(document, conversion, survey.defaults);
          }
          // The shading plans key direct shadings by the carriers the form, Indexed and spot passes wrote, so the content is scanned for shading intents as those passes left it, within the same budget.
          const usage = survey.shadings ? shadingIntents(document, conversion, budget, plan.inherited) : undefined;
          const shadings = usage === undefined ? { shadings: 0, approximations: [] } : convertShadings(document, conversion, usage, shared);
          const meshes = usage === undefined ? { meshes: 0, approximations: [] } : convertMeshShadings(document, conversion, usage, shared);
          const otherCarriers = convertOtherCarriers(document, conversion, plan);
          checkProfiles();
          // The mask planning refuses paint that the later passes also check, so its refusal waits for them and malformed paint is rejected as invalid first.
          if (refusal !== undefined) {
            throw refusal;
          }
          return { page, forms, images, indexed, spots, shadings, meshes, groups, otherCarriers };
        });
        const pageBoxes = options.pdfx === undefined || options.pdfx === false ? undefined : preparePdfX4Pages(document, options.pdfx);
        const metadata = options.pdfx === undefined || options.pdfx === false ? undefined : writePdfX4Metadata(document, options.pdfx);
        return { ...converted, ambiguousJpegs: ambiguousJpegs(conversion), outputIntent, pageBoxes, metadata };
      });
    } catch (error: unknown) {
      internals.objects.adopt(previous);
      internals.restorePdfX4VersionState(version);
      throw error;
    }
  });
};
