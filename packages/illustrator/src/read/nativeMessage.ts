// The most characters a message holds before its offset: more than any message that quotes a line of ordinary length.
const MESSAGE_LIMIT = 240;

/** An error message that quotes native data, cut to 240 characters so that its length never follows the length of a line in the file. The offset beside it locates the line. */
export const clippedMessage = (message: string): string => {
  if (message.length <= MESSAGE_LIMIT) {
    return message;
  }
  // A character of two code units is not cut in half.
  const last = message.charCodeAt(MESSAGE_LIMIT - 2);
  return `${message.slice(0, last >= 0xd8_00 && last <= 0xdb_ff ? MESSAGE_LIMIT - 2 : MESSAGE_LIMIT - 1)}…`;
};
