import { fromHtml } from 'hast-util-from-html';
import { toMdast } from 'hast-util-to-mdast';
import type { Root } from 'mdast';
import { visit } from 'unist-util-visit';
import { isTooCostlyToConvert } from './html-cost';
import { plainTextTree } from './plain-text';
import { withScheme } from './url';

/**
 * HTML as a Markdown tree, parsed as a browser would parse it. Elements
 * Markdown has an equivalent for, such as paragraphs, emphasis, lists and
 * links, become it. Scripts, styles and the like are dropped, and any other
 * element leaves its text. An HTML comment survives as raw HTML, which
 * sanitizing strips. HTML that would take too long to convert is read as
 * plain text.
 */
export function htmlTree(html: string): Root {
  const parsed = fromHtml(html, { fragment: true });
  if (isTooCostlyToConvert(parsed)) {
    return plainTextTree(html);
  }

  // A root converts to a root.
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- hast-util-to-mdast types its result as any mdast node, though a hast root converts to an mdast root (#1321)
  const tree = toMdast(parsed) as Root;

  visit(tree, (node) => {
    if (node.type === 'link' || node.type === 'image') {
      node.url = withScheme(node.url);
    }
  });

  return tree;
}
