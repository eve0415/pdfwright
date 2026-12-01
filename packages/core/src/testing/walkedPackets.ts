import type { DocumentMetadata, MetadataPackets } from '../metadata/readMetadata.ts';

/** The packets a `readMetadata` call with scope `'all'` read; throws for a result whose packets were not read. */
export const walkedPackets = (metadata: DocumentMetadata): MetadataPackets => {
  if (metadata.packets === 'not-read') {
    throw new Error('the metadata was read without its packets');
  }
  return metadata.packets;
};
