/** A version such as 1.7 as a number such as 17, for comparison; 0 when the text is not a version. */
export const versionNumber = (text: string): number => {
  const match = /^(\d+)\.(\d+)$/u.exec(text);
  return match === null ? 0 : Number(match[1]) * 10 + Number(match[2]);
};

/** The version PDF/X-4 version lowering writes, as a header and a catalog Version spell it (ISO 15930-7:2010 is based on PDF 1.6). */
export const PDF_X4_VERSION_NAME = '1.6';
/** That version as `versionNumber` writes it: a later one is lowered to it, and text strings are read as it holds them. */
export const PDF_X4_VERSION: number = versionNumber(PDF_X4_VERSION_NAME);
