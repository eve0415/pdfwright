import type { RenderingIntent } from '../icc/iccStructure.ts';
import type { RewriteColorOptions } from './rewriteContent.ts';

type IntentOption = Pick<RewriteColorOptions, 'intent'>;

/** The intent of a colour space definition that any content can use, where the options ask for the `document` intent. */
export const DEFINITION_INTENT: RenderingIntent = 'relativeColorimetric';

/** Whether a conversion takes its rendering intents from the document, as `document`, the default, asks, rather than from its options. */
export const takesDocumentIntent = ({ intent }: IntentOption): boolean => intent === undefined || intent === 'document';

/** The rendering intent a colour is converted with: the one the options name or, with `document`, `painted`, the one in force where the colour is painted, by default that of a colour space definition. */
export const conversionIntent = ({ intent }: IntentOption, painted: RenderingIntent = DEFINITION_INTENT): RenderingIntent =>
  intent === undefined || intent === 'document' ? painted : intent;
