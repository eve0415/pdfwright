// No specification defines these wrappers: each starts the compressed native data in files saved by Illustrator.
/** The wrapper before a Zstandard frame. */
export const ZSTANDARD_WRAPPER = '%AI24_ZStandard_Data';
/** The wrapper before zlib data. */
export const ZLIB_WRAPPER = '%AI12_CompressedData';
/** The length of either wrapper in bytes. */
export const WRAPPER_LENGTH: number = ZSTANDARD_WRAPPER.length;
