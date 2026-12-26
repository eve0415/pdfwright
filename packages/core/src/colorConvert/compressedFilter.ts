/** A filter that encodes an image as colour data of its own, which the passes keep, transcode or refuse rather than convert row by row (ISO 32000-1:2008, 7.4.8 and 7.4.9). */
export type CompressedFilter = 'DCTDecode' | 'JPXDecode';

/** The compressed filter among the names of an image's filters, as `streamFilterNames` gives them, or undefined when there is none. */
export const compressedFilter = (names: ReadonlyArray<string | undefined>): CompressedFilter | undefined => {
  if (names.includes('JPXDecode')) {
    return 'JPXDecode';
  }
  return names.includes('DCTDecode') ? 'DCTDecode' : undefined;
};
