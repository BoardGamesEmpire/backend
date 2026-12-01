import type {
  Blockquote,
  Code,
  Definition,
  Delete,
  Emphasis,
  Link,
  LinkReference,
  List,
  ListItem,
  Paragraph,
  Parents,
  PhrasingContent,
  Root,
  RootContent,
  Strong,
  TableRow,
  Text,
} from 'mdast';
import { visit } from 'unist-util-visit';
import { isEmptyContainer } from './markdown';
import { joinText, trimEndSpace, trimPhrasing, wrap } from './phrasing';
import { altText, asBlocks, sanitizeTree } from './sanitize';

/** How deep lists and quotes may nest in a chat message, counted together. */
const MAX_CHAT_NESTING = 4;

/** The nodes a chat message may hold, as `cleanChatTree` leaves them: blocks, then phrasing. */
const CHAT_NODES: ReadonlySet<string> = new Set([
  ...['blockquote', 'code', 'definition', 'list', 'listItem', 'paragraph'],
  ...['break', 'delete', 'emphasis', 'inlineCode', 'link', 'linkReference', 'strong', 'text'],
]);

/** The highest number an item of a list can have: one of ten digits is read as text. */
const MAX_ITEM_NUMBER = 999_999_999;

/** A character a reader sees: anything but a space, or one that shows as nothing, such as a zero-width space. */
const VISIBLE = /[^\s\p{Default_Ignorable_Code_Point}]/u;

/** The line endings the parser reads, which a character reference can put in text. */
const LINE_ENDING = /\r\n?|\n/g;

/** A run of the characters Markdown shows as one space. */
const SPACES = /[ \t\r\n]+/g;

/**
 * An email address to write between angle brackets: of the characters most
 * hold, and one that reads back as a link from there. Markdown makes a link
 * of more addresses where they're bare: one with an underscore in its domain,
 * for one.
 */
const BRACKETED_EMAIL =
  /^[A-Za-z0-9._+-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/;

/** The blocks a chat message may hold, besides link definitions. */
type ChatBlock = Blockquote | Code | List | Paragraph;

/** What text can be inside just once. */
type Wrapper = 'delete' | 'emphasis' | 'link' | 'strong';

/** What reducing a message has come across so far. */
interface Reduction {
  /** Whether anything has been removed or replaced. */
  changed: boolean;

  /** The message's link definitions, in order. */
  readonly definitions: Definition[];

  /** The label each identifier's link references are written with, in order. */
  readonly labels: Map<string, string>;

  /** Whether anything kept shows. */
  visible: boolean;
}

/**
 * Reduces a chat message's tree, in place, to what a chat message may hold
 * (#1545): bold, italics, strikethrough, links, line breaks, inline and
 * block code, lists and quotes, with lists and quotes nested at most 4 deep.
 * Returns whether that changed what the message holds. When not, it can be
 * kept exactly as sent.
 *
 * Everything else is reduced to its text. A heading becomes a paragraph, a
 * table a paragraph for each row, a footnote the blocks it held, where it
 * stood, and a list or quote nested too deep the blocks it held. A rule, a
 * task list's boxes and a reference to a footnote show no text, so they go.
 * So does an image but for its alt text: showing an image loads its address,
 * which tells whoever sent it who read the message, and when. A link
 * definition no reference refers to is kept as the text it was typed as, and
 * one that only an image or an emptied link referred to goes. A message that
 * shows nothing is left with nothing in it.
 *
 * Either way the tree is left as one that can be written out and read back
 * as the same, as the helpers below see to, except that an address becomes a
 * link, as Markdown makes it however it's escaped, and the parser reads some
 * tight lists in a quote as loose.
 */
export function cleanChatTree(tree: Root): boolean {
  // Before sanitizing, which drops a definition to an address no link may have.
  const typed = typeUnusedDefinitions(tree);
  const reduction: Reduction = {
    changed: sanitizeTree(tree) || typed,
    definitions: [],
    labels: new Map(),
    visible: false,
  };

  const blocks: ChatBlock[] = [];
  appendBlocks(blocks, tree.children, 0, reduction);

  const { definitions, visible } = reduction;
  const used = definitionsUsed(reduction);
  tree.children = visible ? [...blocks, ...used] : [];

  return reduction.changed || used.length < definitions.length || (!visible && blocks.length > 0);
}

/** Whether everything under `parent` is what a chat message may hold, nested no deeper than one may. */
export function holdsOnlyChat(parent: Parents, depth = 0): boolean {
  for (const node of parent.children) {
    const inside = node.type === 'list' || node.type === 'blockquote' ? depth + 1 : depth;
    const isTask = node.type === 'listItem' && typeof node.checked === 'boolean';

    if (!CHAT_NODES.has(node.type) || isTask || inside > MAX_CHAT_NESTING) {
      return false;
    }

    if ('children' in node && !holdsOnlyChat(node, inside)) {
      return false;
    }
  }

  return true;
}

/**
 * Replaces each link definition no reference refers to with a paragraph of
 * the text it was typed as, in place. Returns whether there was one. Alone on
 * a line, `[1]: Catan` is a definition, which shows nothing, and in a message
 * it's meant as text.
 */
function typeUnusedDefinitions(tree: Root): boolean {
  const referred = new Set<string>();
  visit(tree, (node) => {
    if (node.type === 'imageReference' || node.type === 'linkReference') {
      referred.add(node.identifier);
    }
  });

  let typed = false;
  visit(tree, 'definition', (definition, index, parent) => {
    if (parent && index !== undefined && !referred.has(definition.identifier)) {
      parent.children[index] = { type: 'paragraph', children: [textOf(typedText(definition))] };
      typed = true;
    }
  });

  return typed;
}

/** A link definition as it was typed, but for how it was spaced and its title quoted. */
function typedText({ identifier, label, title, url }: Definition): string {
  return `[${label ?? identifier}]: ${url}${typeof title === 'string' ? ` "${title}"` : ''}`;
}

/** The definition each link reference kept resolves to, which is the first of its identifier. */
function definitionsUsed({ definitions, labels }: Reduction): Definition[] {
  const first = new Map<string, Definition>();
  for (const definition of definitions) {
    if (!first.has(definition.identifier)) {
      first.set(definition.identifier, definition);
    }
  }

  const used: Definition[] = [];
  for (const [identifier, label] of labels) {
    const definition = first.get(identifier);
    if (definition) {
      // However many spaces and line ends a title holds side by side, they show as one space.
      const title = definition.title?.replace(SPACES, ' ');
      used.push({ type: 'definition', identifier: label, label, title, url: definition.url });
    }
  }

  return used;
}

/**
 * Adds the blocks that `nodes` reduce to, at the end of `blocks`. A list or a
 * quote nested too deep, a footnote, an item and a table add the blocks they
 * hold there, rather than have each level copy them from the one inside it.
 */
function appendBlocks(blocks: ChatBlock[], nodes: readonly RootContent[], depth: number, reduction: Reduction): void {
  // An item of HTML can hold phrasing beside its blocks.
  for (const node of asBlocks(nodes)) {
    const isTooDeep = (node.type === 'blockquote' || node.type === 'list') && depth >= MAX_CHAT_NESTING;

    // A list nested too deep leaves its items, and an item its blocks, as HTML can hold one alone too.
    if (isTooDeep || node.type === 'footnoteDefinition' || node.type === 'listItem' || node.type === 'table') {
      reduction.changed = true;
      appendBlocks(blocks, node.children, depth, reduction);
      continue;
    }

    switch (node.type) {
      case 'paragraph': {
        appendUnlessEmpty(blocks, toParagraph(toLine(node.children, reduction)), reduction);
        break;
      }

      case 'code': {
        noteShown(node.value, reduction);
        // Character references can put spaces at the ends of what follows the language, which written out go.
        blocks.push({ ...node, meta: node.meta?.trim() });
        break;
      }

      case 'definition': {
        reduction.definitions.push(node);
        break;
      }

      case 'blockquote': {
        const children: ChatBlock[] = [];
        appendBlocks(children, node.children, depth + 1, reduction);
        appendUnlessEmpty(blocks, { ...node, children }, reduction);
        break;
      }

      case 'list': {
        const children: ListItem[] = [];
        for (const item of node.children) {
          appendUnlessEmpty(children, reduceItem(item, depth + 1, reduction), reduction);
        }

        appendUnlessEmpty(blocks, { ...node, children, start: writableStart(node, children.length) }, reduction);
        break;
      }

      case 'tableRow': {
        reduction.changed = true;
        appendUnlessEmpty(blocks, reduceRow(node, reduction), reduction);
        break;
      }

      default: {
        reduction.changed = true;
        const line = toLine('children' in node ? node.children : [], reduction);
        appendUnlessEmpty(blocks, toParagraph(line), reduction);
      }
    }
  }
}

/** Adds a node that's kept, unless nothing is left in it, or never was. */
function appendUnlessEmpty<T extends RootContent>(nodes: T[], node: T, reduction: Reduction): void {
  if (isEmptyContainer(node)) {
    reduction.changed = true;
  } else {
    nodes.push(node);
  }
}

/** The number a list of `count` items starts at, lowered if the last of them would have a tenth digit. */
function writableStart({ start }: List, count: number): List['start'] {
  return typeof start === 'number' ? Math.min(start, MAX_ITEM_NUMBER + 1 - count) : start;
}

/**
 * A list item without its task box. Only a blank line parts two paragraphs,
 * and it would make a tight list a loose one. So in an item that held no
 * blank line, where reducing is all that can leave two together, they become
 * the lines of one. Some blocks Markdown can write together in no way but
 * with a blank line, which does make the list loose.
 */
function reduceItem(item: RootContent, depth: number, reduction: Reduction): ListItem {
  // A link around a list of HTML converts to one around its items.
  const isItem = item.type === 'listItem';
  if (isItem && typeof item.checked === 'boolean') {
    reduction.changed = true;
  }

  const children: ChatBlock[] = [];
  appendBlocks(children, isItem ? item.children : [item], depth, reduction);

  if (isItem && item.spread) {
    return { type: 'listItem', checked: null, children, spread: true };
  }

  const lines = joinParagraphs(children);
  const spread = lines.some((block, index) => index > 0 && needsBlankLine(lines[index - 1], block));

  return { type: 'listItem', checked: null, children: lines, spread };
}

/**
 * Whether only a blank line parts two blocks of an item. Without one, a
 * paragraph carries on the list or quote before it, and a quote the quote.
 * A list that starts at a number other than 1 carries on the paragraph, even
 * as the first line of another list or a quote, and what it holds is then
 * read as Markdown of its own.
 */
function needsBlankLine(previous: ChatBlock, block: ChatBlock): boolean {
  switch (block.type) {
    case 'paragraph': {
      return endsWithParagraph(previous);
    }

    case 'blockquote': {
      return previous.type === 'blockquote' || (previous.type === 'paragraph' && opensWithNumber(block));
    }

    case 'list': {
      return previous.type === 'paragraph' && opensWithNumber(block);
    }

    default: {
      return false;
    }
  }
}

function endsWithParagraph(block: RootContent | undefined): boolean {
  switch (block?.type) {
    case 'blockquote':
    case 'list':
    case 'listItem': {
      return endsWithParagraph(block.children.at(-1));
    }

    default: {
      return block?.type === 'paragraph';
    }
  }
}

function opensWithNumber(block: RootContent | undefined): boolean {
  switch (block?.type) {
    case 'list': {
      return (block.start ?? 1) !== 1 || opensWithNumber(block.children[0]);
    }

    case 'blockquote':
    case 'listItem': {
      return opensWithNumber(block.children[0]);
    }

    default: {
      return false;
    }
  }
}

/** Blocks with each run of paragraphs made one, a line for each. */
function joinParagraphs(blocks: readonly ChatBlock[]): ChatBlock[] {
  const joined: ChatBlock[] = [];

  for (const block of blocks) {
    const previous = joined.at(-1);
    if (block.type === 'paragraph' && previous?.type === 'paragraph') {
      previous.children.push({ type: 'break' });
      for (const node of trimPhrasing(block.children)) {
        previous.children.push(node);
      }
    } else {
      joined.push(block);
    }
  }

  return joined;
}

/** A table's row as a paragraph of its cells, parted by spaces. */
function reduceRow(row: TableRow, reduction: Reduction): Paragraph {
  const children: PhrasingContent[] = [];

  for (const cell of row.children) {
    const line = toLine(cell.children, reduction);
    if (children.length > 0 && line.length > 0) {
      children.push(textOf(' '));
    }

    for (const node of line) {
      children.push(node);
    }
  }

  return toParagraph(joinLines(children));
}

/** The phrasing of a paragraph, or of a table's cell. */
function toLine(nodes: readonly RootContent[], reduction: Reduction): PhrasingContent[] {
  const children: PhrasingContent[] = [];
  appendPhrasing(children, nodes, reduction);

  return trimPhrasing(trimAtBreaks(settle(children)));
}

/**
 * A paragraph of `line`. A link that starts it, and whose text has code
 * holding `]:`, gets a space before it, to read back as it was.
 */
function toParagraph(line: readonly PhrasingContent[]): Paragraph {
  const [first] = line;
  const startsWithLink = first?.type === 'link' || first?.type === 'linkReference';

  return { type: 'paragraph', children: startsWithLink && hasLabelEnd(first) ? [textOf(' '), ...line] : [...line] };
}

function hasLabelEnd(node: PhrasingContent): boolean {
  return node.type === 'inlineCode' ? node.value.includes(']:') : 'children' in node && node.children.some(hasLabelEnd);
}

/**
 * Adds the phrasing that `nodes` reduce to, at the end of `phrasing`,
 * leaving out what that empties. Formatting inside the same formatting is
 * only its content: it shows no differently, and where one starts or ends
 * with the other their markers would run together. A link inside a link is
 * only its text, as a page can't hold one.
 */
function appendPhrasing(
  phrasing: PhrasingContent[],
  nodes: readonly RootContent[],
  reduction: Reduction,
  within: ReadonlySet<Wrapper> = new Set(),
): void {
  for (const [index, node] of nodes.entries()) {
    switch (node.type) {
      case 'break': {
        phrasing.push(node);
        break;
      }

      case 'text': {
        noteShown(node.value, reduction);
        phrasing.push({ ...node, value: node.value.replace(LINE_ENDING, '\n') });
        break;
      }

      case 'inlineCode': {
        // A table cell of HTML can hold code with nothing in it, which Markdown can't write.
        if (node.value === '') {
          reduction.changed = true;
          break;
        }

        // A line ending in code shows as a space, so it's written as one.
        noteShown(node.value, reduction);
        phrasing.push({ ...node, value: node.value.replace(LINE_ENDING, ' ') });
        break;
      }

      case 'delete':
      case 'emphasis':
      case 'strong': {
        if (within.has(node.type)) {
          appendPhrasing(phrasing, node.children, reduction, within);
        } else {
          const children: PhrasingContent[] = [];
          appendPhrasing(children, node.children, reduction, new Set(within).add(node.type));
          appendUnlessEmpty(phrasing, { ...node, children }, reduction);
        }

        break;
      }

      case 'link': {
        if (within.has('link')) {
          reduction.changed = true;
          appendPhrasing(phrasing, node.children, reduction, within);
        } else {
          const children: PhrasingContent[] = [];
          appendPhrasing(children, node.children, reduction, new Set(within).add('link'));
          appendUnlessEmpty(phrasing, { ...node, children }, reduction);
        }

        break;
      }

      case 'linkReference': {
        const children: PhrasingContent[] = [];
        appendPhrasing(children, node.children, reduction, new Set(within).add('link'));

        if (children.length > 0) {
          const label = labelFor(node.identifier, reduction);
          phrasing.push({ type: 'linkReference', children, identifier: label, label, referenceType: 'full' });
        } else {
          reduction.changed = true;
        }

        break;
      }

      case 'image':
      case 'imageReference': {
        reduction.changed = true;
        appendPhrasing(phrasing, altText(node.alt), reduction, within);
        break;
      }

      case 'code': {
        reduction.changed = true;
        appendPhrasing(phrasing, [{ type: 'inlineCode', value: node.value }], reduction);
        break;
      }

      default: {
        reduction.changed = true;
        if ('children' in node) {
          // HTML can hold a block where phrasing goes, in a table cell. It starts and ends a line.
          if (phrasing.length > 0) {
            phrasing.push(textOf('\n'));
          }

          appendPhrasing(phrasing, node.children, reduction, within);

          if (phrasing.length > 0 && index < nodes.length - 1) {
            phrasing.push(textOf('\n'));
          }
        }
      }
    }
  }
}

function textOf(value: string): Text {
  return { type: 'text', value };
}

function noteShown(text: string, reduction: Reduction): void {
  reduction.visible ||= VISIBLE.test(text);
}

/**
 * Phrasing as Markdown can write it: nodes whose markers would run together,
 * now that one between them has gone, are joined, and spaces at the edges of
 * formatting go outside it.
 */
function settle(nodes: readonly PhrasingContent[]): PhrasingContent[] {
  const settled: PhrasingContent[] = [];

  for (const node of joinAlike(nodes)) {
    if (isFormatting(node)) {
      for (const outer of wrap(settle(node.children), (children) => ({ ...node, children }))) {
        settled.push(outer);
      }
    } else if (node.type === 'link' || node.type === 'linkReference') {
      settled.push({ ...node, children: linkText(node) });
    } else {
      settled.push(node);
    }
  }

  return joinLines(settled);
}

/**
 * A link's text, changed so that it reads back as it was: text that starts
 * with `^` and has code holding `]:` gets a space before it, and a link's
 * text is kept out of angle brackets where it has to be.
 */
function linkText(link: Link | LinkReference): PhrasingContent[] {
  const children = settle(link.children);
  const [first] = children;

  if (first?.type === 'text' && first.value.startsWith('^') && children.some(hasLabelEnd)) {
    return [textOf(' '), ...children];
  }

  return link.type === 'link' ? outOfBrackets(link.url, children) : children;
}

/**
 * A link's text, with an empty text node after it where the serializer would
 * write the link as `<text>`, a link to its own text as an email address, and
 * that isn't to be written so: `<m@x.com_c>` reads back as text, brackets
 * and all, and `<@ab>` is how a chat message names a user. With the node, it's
 * written as any other link is.
 */
export function outOfBrackets(url: string, children: PhrasingContent[]): PhrasingContent[] {
  const [text] = children;
  const isBracketed = children.length === 1 && text.type === 'text' && url === `mailto:${text.value}`;

  return isBracketed && !BRACKETED_EMAIL.test(text.value) ? [...children, textOf('')] : children;
}

/**
 * Phrasing with each line of text as a node of its own, so that the
 * serializer looks for a marker at the start of each, whatever the line
 * before it holds.
 */
function joinLines(nodes: readonly PhrasingContent[]): PhrasingContent[] {
  return joinText(nodes).flatMap((node): PhrasingContent[] =>
    node.type === 'text' ? node.value.split(/(?=\n)/).map((value) => ({ ...node, value })) : [node],
  );
}

/**
 * Makes one of code spans that meet, and of formatting that meets the same
 * formatting. `` `a``b` `` is one code span, and `~~a~~~~b~~` a
 * strikethrough with markers in its text.
 */
function joinAlike(nodes: readonly PhrasingContent[]): PhrasingContent[] {
  const joined: PhrasingContent[] = [];

  for (const node of nodes) {
    const previous = joined.at(-1);

    if (node.type === 'inlineCode' && previous?.type === 'inlineCode') {
      joined[joined.length - 1] = { ...previous, value: previous.value + node.value };
    } else if (isFormatting(node) && previous?.type === node.type) {
      for (const child of node.children) {
        previous.children.push(child);
      }
    } else {
      joined.push(node);
    }
  }

  return joined;
}

function isFormatting(node: PhrasingContent): node is Delete | Emphasis | Strong {
  return node.type === 'delete' || node.type === 'emphasis' || node.type === 'strong';
}

/**
 * Drops the spaces and newlines beside a break, which show as nothing, since
 * the line ends there. Markdown can only write them as character references.
 */
function trimAtBreaks(nodes: readonly PhrasingContent[]): PhrasingContent[] {
  const trimmed: PhrasingContent[] = [];

  nodes.forEach((node, index) => {
    if (node.type !== 'text') {
      trimmed.push(node);
      return;
    }

    let { value } = node;
    if (nodes[index - 1]?.type === 'break') {
      value = value.replace(/^[ \t\n]+/, '');
    }

    if (nodes[index + 1]?.type === 'break') {
      value = trimEndSpace(value);
    }

    if (value !== '') {
      trimmed.push({ ...node, value });
    }
  });

  return trimmed;
}

/**
 * The label a link reference and its definition are written with: a number,
 * the same one for each reference to the same definition. So a label reads
 * back as it's written, whatever the sender's held. Written in full, as
 * `[text][1]`, a reference is also read as nothing else before a `:` or a
 * link, as one written by its text alone could be.
 */
function labelFor(identifier: string, { labels }: Reduction): string {
  const label = labels.get(identifier) ?? String(labels.size + 1);
  labels.set(identifier, label);
  return label;
}
