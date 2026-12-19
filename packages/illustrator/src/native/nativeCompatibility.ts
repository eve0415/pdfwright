/**
 * The form of the Illustrator-native copy and the container that holds it.
 *
 * - `'pdf'` — The form of PDFs saved by Illustrator 30.8.2 with editing capabilities: file format 14.0 and Zstandard data.
 * - `'illustrator-17'` — The form of files saved by Illustrator at compatibility 17 (Illustrator CC): file format 13.0 and zlib data in a PDF 1.5 file.
 */
export type NativeCompatibility = 'pdf' | 'illustrator-17';
