import type { RenderingIntent } from '../icc/iccStructure.ts';
import type { RewriteColorOptions } from './rewriteContent.ts';

type IntentOption = Pick<RewriteColorOptions, 'intent'>;

/** Whether a conversion takes its rendering intents from the document, as `document`, the default, asks, rather than from its options. */
export const takesDocumentIntent = ({ intent }: IntentOption): boolean => intent === undefined || intent === 'document';

/** The rendering intent a colour is converted with: the one the options name or, with `document`, `painted`, the one in force where the colour is painted, by default relativeColorimetric, which a colour space definition that no paint alone uses is converted with. */
export const conversionIntent = ({ intent }: IntentOption, painted: RenderingIntent = 'relativeColorimetric'): RenderingIntent =>
  intent === undefined || intent === 'document' ? painted : intent;
