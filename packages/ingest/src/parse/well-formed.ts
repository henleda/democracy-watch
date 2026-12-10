import { XMLValidator } from 'fast-xml-parser';

/**
 * Why `text` is not a well-formed XML document, or null. fast-xml-parser's XMLParser accepts unclosed tags, so a body
 * cut short after its last complete element (a dropped connection) would otherwise parse as a whole document; the
 * roll parsers run this first. The message names the validator's code, line and message (whitespace collapsed, at
 * most 120 characters), never the document's text.
 */
export function xmlProblem(text: string): string | null {
  const result = XMLValidator.validate(text);
  if (result === true) return null;
  const { code, line, msg } = result.err;
  return `not well-formed XML (${code}, line ${line}): ${msg.replace(/\s+/g, ' ').slice(0, 120)}`;
}
