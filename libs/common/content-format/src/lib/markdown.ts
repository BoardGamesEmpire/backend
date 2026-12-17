import type { List, ListItem, Nodes, Parents, Root, Text } from 'mdast';
import { fromMarkdown } from 'mdast-util-from-markdown';
import { gfmFromMarkdown, gfmToMarkdown } from 'mdast-util-gfm';
import type { Handle } from 'mdast-util-to-markdown';
import { defaultHandlers, toMarkdown } from 'mdast-util-to-markdown';
import { gfm } from 'micromark-extension-gfm';
import { visit } from 'unist-util-visit';

/** The highest number a numbered list item can have: Markdown allows nine digits. */
const MAX_ITEM_NUMBER = 999_999_999;

/**
 * Containers dropped when nothing is left in them. Written out empty, some
 * would read back as something else: `~~~~` opens a code fence, and `****`
 * is a rule.
 */
const DROPPED_WHEN_EMPTY: ReadonlySet<string> = new Set([
  'blockquote',
  'delete',
  'emphasis',
  'heading',
  'link',
  'linkReference',
  'list',
  'listItem',
  'paragraph',
  'strong',
]);

/**
 * Stored descriptions are CommonMark with GitHub's extensions (tables,
 * strikethrough, task lists, footnotes and bare links), so one Markdown
 * renderer shows them all (#709). Every conversion reads and writes them
 * through these two.
 */
export function parseMarkdown(markdown: string): Root {
  return fromMarkdown(markdown, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] });
}

/**
 * Writes the tree as Markdown, dropping containers left empty. Text is
 * escaped wherever Markdown would read it as syntax, so the output reads
 * back as the same tree. A closing bracket in text is escaped too, though it
 * would read as text without: the parser looks back from each one it meets
 * for what it closes, and never meets an escaped one. So text costs no more
 * to read back for the brackets in it, whatever the bounds in `cost.ts`.
 *
 * `*` for emphasis because `_` can't open or close inside a word, and a
 * converted `x[i]y[/i]z` needs it to. A table's cells aren't padded to line
 * up, which would make each as long as its column's longest. The serializer
 * ends with a newline, which a stored description doesn't need.
 */
export function serializeMarkdown(tree: Root): string {
  dropByteOrderMarks(tree);
  dropEdgeBreaks(tree);
  dropEmpty(tree);

  const markdown = toMarkdown(tree, {
    extensions: [gfmToMarkdown({ tablePipeAlign: false })],
    handlers: { listItem, text },
    unsafe: [{ character: ']', inConstruct: 'phrasing' }],
    bullet: '-',
    emphasis: '*',
    strong: '*',
    fences: true,
    rule: '-',
    listItemIndent: 'one',
  });

  return markdown.endsWith('\n') ? markdown.slice(0, -1) : markdown;
}

/**
 * The serializer's own list item handler, except that a numbered list whose
 * numbers would pass nine digits gives every item the first one's number.
 * The serializer counts up from where the list starts, and a number of ten
 * digits isn't one to Markdown: `999999999. a` and then `1000000000. b`
 * reads back as one item and a paragraph. Every other list counts up.
 *
 * A list that starts past nine digits, as HTML's `<ol start>` can, starts at
 * the highest number instead, so it's still read as a list.
 *
 * The serializer reads the option as it writes each item's number, before
 * the item's content, so a list nested in it sets its own.
 */
const listItem: Handle = (node: ListItem, parent, state, info) => {
  const list = parent?.type === 'list' && parent.ordered ? parent : undefined;
  const counted = state.options.incrementListMarker;
  state.options.incrementListMarker = list === undefined || lastNumber(list) <= MAX_ITEM_NUMBER;

  try {
    const start = list?.start ?? 1;
    return defaultHandlers.listItem(
      node,
      list && start > MAX_ITEM_NUMBER ? { ...list, start: MAX_ITEM_NUMBER } : parent,
      state,
      info,
    );
  } finally {
    state.options.incrementListMarker = counted;
  }
};

/** The number the serializer would give a numbered list's last item, counting up from its first. */
function lastNumber({ children, start }: List): number {
  return (start ?? 1) + children.length - 1;
}

/**
 * The serializer's own text handler, except in how it finds the node among
 * its siblings. The serializer's searches for it, so a paragraph of n nodes
 * takes time in n squared: 256 KB of one-letter lines, as plain text, took
 * 8 s. This looks first where the serializer is, or at the node after, which
 * it reads to know what comes next.
 */
const text: Handle = (node: Text, parent, state, info) => {
  const siblings: readonly Nodes[] = parent?.children ?? [];
  const at = state.indexStack.at(-1) ?? -1;
  const index = [at, at + 1].find((candidate) => siblings[candidate] === node) ?? siblings.indexOf(node);

  return state.safe(node.value, { ...info, afterNode: siblings[index + 1], beforeNode: siblings[index - 1] });
};

/**
 * Drops the byte order marks a tree's text starts with, in place, and the
 * spaces among them. Markdown is read without the one it starts with, so what
 * follows would be read as starting a line, which it isn't escaped for.
 */
function dropByteOrderMarks(tree: Root): void {
  for (let first = tree.children.at(0); first !== undefined; first = tree.children.at(0)) {
    const nodes: Nodes[] = first.type === 'paragraph' || first.type === 'heading' ? first.children : tree.children;
    const [node] = nodes;

    if (node?.type !== 'text' && nodes.length > 0) {
      return;
    }

    if (node?.type === 'text') {
      node.value = node.value.replace(/^(?:[ \t\n]*\uFEFF)+[ \t\n]*/, '');
      if (node.value !== '') {
        return;
      }
    }

    // What's left empty goes, and what comes after it is first.
    (nodes.length > 0 ? nodes : tree.children).shift();
  }
}

/**
 * Drops the line breaks a paragraph starts or ends with, in place, and those
 * the tree does: converted HTML holds its first run of text in the tree
 * itself. A hard break needs text on its line before and after it: at a
 * paragraph's end it's written as a stray backslash, and at its start as a
 * blank line the source didn't show, as after a byte order mark that's been
 * dropped.
 *
 * A break inside formatting at the paragraph's edge is at its edge too, as
 * HTML's `<b>Title<br></b>` puts one. The serializer writes a break that ends
 * formatting after the formatting closes (#1766), where it ends the paragraph
 * as a stray backslash.
 */
function dropEdgeBreaks(tree: Root): void {
  visit(tree, (node) => {
    if (node.type !== 'root' && node.type !== 'paragraph') {
      return;
    }

    dropBreaksAtEdge(node.children, 0);
    dropBreaksAtEdge(node.children, -1);
  });
}

/** Formatting a paragraph's first or last break can sit inside and still be at its edge. */
const EDGE_FORMATTING: ReadonlySet<string> = new Set(['delete', 'emphasis', 'link', 'linkReference', 'strong']);

/**
 * Drops the breaks at one edge of `nodes`, `0` its start and `-1` its end,
 * looking inside the formatting there. Formatting left empty goes too, so a
 * break before it is at the edge.
 */
function dropBreaksAtEdge(nodes: Nodes[], edge: 0 | -1): void {
  for (let node = nodes.at(edge); node !== undefined; node = nodes.at(edge)) {
    if (node.type !== 'break' && !isEmptyContainer(node)) {
      if (!EDGE_FORMATTING.has(node.type) || !('children' in node)) {
        return;
      }

      dropBreaksAtEdge(node.children, edge);
      if (node.children.length > 0) {
        return;
      }
    }

    nodes.splice(edge, 1);
  }
}

/** Whether `node` is a container that's dropped for having nothing in it. */
export function isEmptyContainer(node: Nodes): boolean {
  return 'children' in node && node.children.length === 0 && DROPPED_WHEN_EMPTY.has(node.type);
}

/** Removes empty containers under `parent`, innermost first, so a list of empty items goes too. */
function dropEmpty(parent: Parents): void {
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- `parent` is a union of mdast parents, so `filter` returns the union of their children, which TypeScript can't relate back to this parent's own (#1321)
  parent.children = parent.children.filter((child) => {
    if ('children' in child) {
      dropEmpty(child);
    }

    return !isEmptyContainer(child);
  }) as typeof parent.children;
}
