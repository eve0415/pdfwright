// The comment lines of a source module that a licence wants kept in the file: a line that names a copyright, and a line that says the file modifies a third-party one.
const NOTICE = /\bCopyright\b|\bis a modification of\b/u;

// The text of each line that is a comment, or that a block comment continues with an asterisk, without its comment marks.
const commentLines = (text: string): Array<string> =>
  text.split('\n').flatMap(line => {
    const match = /^\s*(?:\/\/!?|\/\*[!*]?|\*(?!\/))(.*?)(?:\*\/)?\s*$/u.exec(line);
    return match?.[1] === undefined ? [] : [match[1].trim()];
  });

/** The notices in the comments of a source module that its built module lacks, in their source order; the build drops ordinary line and block comments, so a notice is written in a block comment that starts with an exclamation mark. */
export const missingNotices = (source: string, built: string): Array<string> => {
  const kept = new Set(commentLines(built));
  return commentLines(source).filter(line => NOTICE.test(line) && !kept.has(line));
};
