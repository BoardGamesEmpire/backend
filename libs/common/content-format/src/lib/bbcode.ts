import type { BlockContent, PhrasingContent, Root, TableRow } from 'mdast';
import { fillsPastLimit } from './html-cost';
import { collapseBreaks, joinText, trimAtBreaks, trimPhrasing, wrap } from './phrasing';
import { toParagraphs, withBreaks } from './plain-text';
import { isSafeUrl, withScheme } from './url';

/** A named attribute's value: quoted, or a run with no space, bracket or quote. */
const VALUE = String.raw`(?:"[^"\n]*"|'[^'\n]*'|[^\s[\]"']+)`;

/** An attribute with a name, such as ` width="600"`. */
const NAMED = String.raw`(?:[ \t]+[a-z][a-z0-9_-]*=${VALUE})`;

/**
 * A named attribute whose quoted value holds a bracket, such as
 * ` alt="Map ] legend"`. What follows the closing quote must end the
 * attribute, or a stray quote would pair with one in the text after the tag.
 */
const BRACKETED = String.raw`[ \t][a-z][a-z0-9_-]*=(?:"[^"\n[\]]*[[\]][^"\n]*"|'[^'\n[\]]*[[\]][^'\n]*')(?=[\]\s])`;

/** A character of a bare value that's no bracket and starts no `BRACKETED` attribute. */
const PLAIN = String.raw`(?!${BRACKETED})[^[\]\n]`;

/**
 * A tag's own value, as in `[url=…]`, not in quotes. It may hold brackets in
 * pairs, as an address can: `[url=https://example.com/a[1]]`. Named attributes
 * after it may hold any bracket in their quotes. Only eight of them may, and no
 * pairs outside quotes follow the first: without both limits, a tag opened
 * inside each quoted value would read the rest of the text again.
 */
const BARE = String.raw`(?:${PLAIN}|\[[^[\]\n]*\])*(?:${BRACKETED}(?:${PLAIN})*){0,8}`;

/**
 * An opening or closing tag: `[b]`, `[/b]`, `[url=https://…]`, `[*]`,
 * `[img src="…" width="600"]`. Words after a name that aren't `name=value`
 * make it no tag, so `[Muse Plus]` stays text. A quoted `=value` is tried
 * before a bare one, so named attributes can follow it. Those after a bare
 * one are found in it by `splitBare`.
 *
 * Every tag of a description is found with this, closed or not, so it must
 * take time in proportion to the text's length on any text: the tests time it.
 *
 * Groups: 1 a closing tag's name; 2 an opening tag's name; 3 its quoted
 * `=value` and 4 the named attributes after that; 5 its bare `=value`, with
 * any named attributes after it; 6 named attributes with no `=value` before
 * them.
 */
const TAG = new RegExp(
  String.raw`\[(?:\/(\*|[a-z][a-z0-9]*)(?:=${BARE})?` +
    String.raw`|(\*|[a-z][a-z0-9]*)(?:=(?:("[^"\n]*"|'[^'\n]*')(?=[\]\s])(${NAMED}*)[ \t]*|(${BARE}))|(${NAMED}+)[ \t]*)?)\]`,
  'gi',
);

/** One named attribute of those a tag holds: its name and value. */
const ATTRIBUTE = new RegExp(String.raw`([a-z][a-z0-9_-]*)=(${VALUE})`, 'gi');

/**
 * Each named attribute in a tag's bare value. The lookbehind has a run of
 * spaces tried only from its start, or a long one would take time in the
 * square of its length.
 */
const NAMED_IN_BARE = new RegExp(String.raw`(?<![ \t])${NAMED}`, 'gi');

/** The tags converted to Markdown. Any other tag is reduced to its text. */
const KNOWN_TAGS: ReadonlySet<string> = new Set([
  'b',
  'i',
  'u',
  's',
  'strike',
  'url',
  'quote',
  'code',
  'list',
  'olist',
  'table',
  'tr',
  'th',
  'td',
  'p',
  'h1',
  'h2',
  'h3',
  'hr',
  'img',
]);

/** The tags whose `[*]`s are list items. */
const LIST_TAGS: ReadonlySet<string> = new Set(['list', 'olist']);

/** The tags that only format the text in them. */
const FORMATTING_TAGS: ReadonlySet<string> = new Set(['b', 'i', 'u', 's', 'strike']);

const ROW_TAGS: ReadonlySet<string> = new Set(['tr']);
const CELL_TAGS: ReadonlySet<string> = new Set(['th', 'td']);

/** The tags whose contents are shown as written, tags and all, up to their closing tag. */
const RAW_TAGS: ReadonlySet<string> = new Set(['code', 'noparse']);

/**
 * How deep tags may nest. An opening tag deeper than this is only text, so no
 * input costs more than this much nesting to convert. Real BBCode rarely
 * nests more than a few deep.
 */
const MAX_NESTING = 32;

/** The Markdown a piece of phrasing is inside. */
type Phrasing = 'delete' | 'emphasis' | 'link' | 'strong';

interface BbElement {
  /** The value after the tag's name, as in `[url=…]`. */
  readonly attribute: string | undefined;

  /** The attributes with names of their own, as in `[img alt="…"]`, by name in lower case. */
  readonly attributes: ReadonlyMap<string, string>;

  readonly children: BbNode[];
  readonly kind: 'element';
  readonly name: string;
}

interface BbText {
  readonly kind: 'text';
  value: string;
}

/** `[*]`, which starts a list item, as written, for a list that's never closed. */
interface BbItem {
  readonly kind: 'item';
  readonly tag: string;
}

type BbNode = BbElement | BbText | BbItem;

/** An element still open while parsing, with the tag that opened it. */
interface OpenElement extends BbElement {
  readonly openingTag: string;

  /**
   * How many opening tags of each name inside it were nested too deep, and
   * are still waiting for their closing tags. Those close nothing either.
   */
  readonly tooDeep: Map<string, number>;
}

/**
 * BBCode as a Markdown tree. Bold, italic, underline (as emphasis, since
 * Markdown has no underline), strikethrough, links, quotes, code, lists,
 * tables, paragraphs, headings and rules convert to their Markdown
 * equivalents; an image leaves only its alt text, `[noparse]` shows what it
 * holds, and any other tag, such as `[color=red]`, is reduced to its text. A
 * tag counts only when it's closed, so an unclosed `[b]` or a bracketed
 * `[sic]` stays as written. Text is escaped and its line breaks kept, as plain
 * text's are.
 *
 * Throws for a table too uneven to write out, as converting fails on markup
 * nested too deep: the caller keeps the text as plain text.
 */
export function bbcodeTree(bbcode: string): Root {
  return { type: 'root', children: toFlow(parse(bbcode.replace(/\r\n?/g, '\n'))) };
}

function parse(source: string): BbNode[] {
  const root: OpenElement = {
    kind: 'element',
    name: '',
    attribute: undefined,
    attributes: new Map(),
    children: [],
    openingTag: '',
    tooDeep: new Map(),
  };
  const stack: OpenElement[] = [root];
  const top = () => stack[stack.length - 1];

  // Where a search for a raw tag's closing tag last found none, by its name.
  // None follows any later point either, so an unclosed `[code]` or
  // `[noparse]` doesn't search the rest again.
  const noCloseFrom = new Map<string, number>();

  let index = 0;
  const tags = new RegExp(TAG.source, TAG.flags);

  for (let match = tags.exec(source); match !== null; match = tags.exec(source)) {
    append(top(), { kind: 'text', value: source.slice(index, match.index) });
    index = tags.lastIndex;

    const [tag, closingName, openingName, quoted, afterQuoted, bare, namedAlone] = match;
    const closing = closingName !== undefined;
    const [bareValue, afterBare] = splitBare(bare);
    const name = (closingName ?? openingName).toLowerCase();

    if (name === '*') {
      // Only a list's own items count. An item ends where the next starts,
      // so `[/*]` needs nothing doing.
      if (!LIST_TAGS.has(top().name)) {
        append(top(), { kind: 'text', value: tag });
      } else if (!closing) {
        append(top(), { kind: 'item', tag });
      }

      continue;
    }

    if (!closing && RAW_TAGS.has(name)) {
      const close = new RegExp(String.raw`\[/${name}\]`, 'gi');
      close.lastIndex = index;
      const noneFrom = noCloseFrom.get(name) ?? source.length;
      const end = index < noneFrom ? close.exec(source) : null;

      if (end === null) {
        noCloseFrom.set(name, Math.min(noneFrom, index));
        append(top(), { kind: 'text', value: tag });
      } else {
        const raw: BbText = { kind: 'text', value: source.slice(index, end.index) };
        // `[noparse]` only keeps its contents from being read as tags, so they're text like any other.
        append(
          top(),
          name === 'noparse'
            ? raw
            : { kind: 'element', name, attribute: undefined, attributes: new Map(), children: [raw] },
        );
        index = tags.lastIndex = close.lastIndex;
      }

      continue;
    }

    if (!closing) {
      if (stack.length > MAX_NESTING) {
        append(top(), { kind: 'text', value: tag });
        top().tooDeep.set(name, (top().tooDeep.get(name) ?? 0) + 1);
      } else {
        stack.push({
          kind: 'element',
          name,
          attribute: unquoted(quoted ?? bareValue),
          attributes: attributesOf(afterQuoted ?? afterBare ?? namedAlone),
          children: [],
          openingTag: tag,
          tooDeep: new Map(),
        });
      }

      continue;
    }

    // Nothing opens while the stack is full, so the innermost opening tag of
    // this name is one of those nested too deep, if any is still waiting.
    const waiting = top().tooDeep.get(name) ?? 0;
    if (waiting > 0) {
      top().tooDeep.set(name, waiting - 1);
      append(top(), { kind: 'text', value: tag });
      continue;
    }

    const depth = openDepth(stack, name);
    if (depth < 0) {
      append(top(), { kind: 'text', value: tag });
      continue;
    }

    while (stack.length - 1 > depth) {
      leaveUnclosed(stack);
    }

    // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- the root stays at the bottom of the stack and `depth` is above it, so `pop()` returns an element; TypeScript can't see that invariant (#1321)
    const element = stack.pop() as OpenElement;
    const parent = top();
    if (KNOWN_TAGS.has(name)) {
      const { attribute, attributes, children } = element;
      append(parent, { kind: 'element', name, attribute, attributes, children });
    } else {
      element.children.forEach((child) => append(parent, child));
    }
  }

  append(top(), { kind: 'text', value: source.slice(index) });
  while (stack.length > 1) {
    leaveUnclosed(stack);
  }

  return root.children;
}

/**
 * A bare `=value`, and the named attributes it ends with, as in
 * `[img=a.png alt="Map"]`. An attribute with other text after it is part of
 * the value.
 */
function splitBare(bare: string | undefined): [value?: string, named?: string] {
  if (bare === undefined) {
    return [];
  }

  const written = bare.trimEnd();
  let end = written.length;
  for (const match of [...written.matchAll(NAMED_IN_BARE)].reverse()) {
    if (match.index + match[0].length !== end) {
      break;
    }

    end = match.index;
  }

  return [written.slice(0, end).trim(), written.slice(end)];
}

/** A value without the quotes around it. */
function unquoted(value: string): string;
function unquoted(value: string | undefined): string | undefined;
function unquoted(value: string | undefined): string | undefined {
  return value?.replace(/^(["'])(.*)\1$/, '$2');
}

/** The named attributes a tag holds, by name in lower case. */
function attributesOf(written: string | undefined): ReadonlyMap<string, string> {
  return new Map(
    [...(written ?? '').matchAll(ATTRIBUTE)].map(([, name, value]) => [name.toLowerCase(), unquoted(value)]),
  );
}

/** How deep in the stack the innermost open `name` is, or -1 when none is open. */
function openDepth(stack: readonly OpenElement[], name: string): number {
  for (let depth = stack.length - 1; depth > 0; depth--) {
    if (stack[depth].name === name) {
      return depth;
    }
  }

  return -1;
}

/** Pops an element that was never closed: its opening tag, and a list's items, are only text. */
function leaveUnclosed(stack: OpenElement[]): void {
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- called only while an element sits above the root, so `pop()` returns one; TypeScript can't see that invariant (#1321)
  const element = stack.pop() as OpenElement;
  const parent = stack[stack.length - 1];

  append(parent, { kind: 'text', value: element.openingTag });
  for (const child of element.children) {
    append(parent, child.kind === 'item' ? { kind: 'text', value: child.tag } : child);
  }
}

/** Adds a node, joining it to text just before it, so a blank line split across the two is still seen. */
function append(parent: BbElement, node: BbNode): void {
  const last = parent.children.at(-1);

  if (node.kind !== 'text') {
    parent.children.push(node);
  } else if (last?.kind === 'text') {
    last.value += node.value;
  } else if (node.value) {
    parent.children.push({ ...node });
  }
}

/**
 * Nodes as blocks: quotes, lists, tables, paragraphs, headings, rules and
 * multi-line code stand alone, and the text between them forms paragraphs.
 */
function toFlow(nodes: readonly BbNode[]): BlockContent[] {
  const blocks: BlockContent[] = [];
  let inline: PhrasingContent[] = [];

  // Nodes are added one at a time: spread into push, a long text's would overflow the stack.
  const endInline = () => {
    for (const paragraph of toParagraphs(inline)) {
      blocks.push({ ...paragraph, children: trimAtBreaks(paragraph.children) });
    }

    inline = [];
  };

  for (const node of nodes) {
    const block = toBlock(node);
    if (block) {
      endInline();
      for (const converted of block) {
        blocks.push(converted);
      }
    } else if (node.kind === 'text') {
      // Its newlines split paragraphs, so they're left for toParagraphs.
      inline.push({ type: 'text', value: node.value });
    } else {
      for (const phrasing of toPhrasing(node, new Set())) {
        inline.push(phrasing);
      }
    }
  }

  endInline();
  return blocks;
}

/**
 * The blocks a node stands for, or undefined for one that sits inside a
 * paragraph. Whatever turns out empty, such as a list with no items, is
 * dropped when the tree is written out.
 */
function toBlock(node: BbNode): BlockContent[] | undefined {
  if (node.kind !== 'element') {
    return undefined;
  }

  switch (node.name) {
    case 'quote': {
      return [{ type: 'blockquote', children: toFlow(node.children) }];
    }

    case 'list':
    case 'olist': {
      const [lead, ...items] = splitItems(node.children);

      // `[list=1]` numbers its items. Markdown can't letter them, so `[list=a]` numbers them too.
      return [
        ...toFlow(lead),
        {
          type: 'list',
          ordered: node.name === 'olist' || Boolean(node.attribute),
          spread: false,
          children: items.map((item) => ({ type: 'listItem', spread: false, children: toFlow(item) })),
        },
      ];
    }

    case 'code': {
      const code = codeOf(node);
      return code.includes('\n') ? [{ type: 'code', value: code }] : undefined;
    }

    case 'table': {
      return tableBlocks(node);
    }

    // A table reads its own rows and cells, so one that gets here is in no
    // table, and what it holds stands as it would without it.
    case 'tr':
    case 'th':
    case 'td':
    case 'p': {
      return toFlow(node.children);
    }

    case 'h1': {
      return headingBlocks(node, 1);
    }

    case 'h2': {
      return headingBlocks(node, 2);
    }

    case 'h3': {
      return headingBlocks(node, 3);
    }

    case 'hr': {
      // A rule holds nothing. Text put inside one all the same comes after it, so none is lost.
      return [{ type: 'thematicBreak' }, ...toFlow(node.children)];
    }

    default: {
      return undefined;
    }
  }
}

/**
 * A table, after any text in it that's outside its cells, so that none is
 * lost. A row with no cells is left out, and a table with no rows is none. Its
 * first row is the heading row when every cell of it is a `[th]`. Markdown's
 * tables must have one, so otherwise it's an empty row: a screen reader would
 * announce a row of data there as headings (#929).
 */
function tableBlocks(node: BbElement): BlockContent[] {
  const before: BlockContent[] = [];
  const rows: BbElement[][] = [];
  let outside: BbNode[] = [];

  // Text either side of a row or cell is read apart, so two pieces don't run together.
  const endOutside = () => {
    // One at a time: spread into push, a long text's blocks would overflow the stack.
    for (const block of toFlow(outside)) {
      before.push(block);
    }

    outside = [];
  };

  for (const child of formattedWithin(node.children, ROW_TAGS)) {
    if (!isElement(child, ROW_TAGS)) {
      outside.push(child);
      continue;
    }

    endOutside();
    const cells: BbElement[] = [];

    for (const part of formattedWithin(child.children, CELL_TAGS)) {
      if (isElement(part, CELL_TAGS)) {
        endOutside();
        cells.push(part);
      } else {
        outside.push(part);
      }
    }

    endOutside();
    if (cells.length > 0) {
      rows.push(cells);
    }
  }

  endOutside();
  if (rows.length === 0) {
    return before;
  }

  // Counted before it's built, as HTML's tables are: every row is filled out to
  // the widest, and one more may be added for a heading row.
  const columns = rows.reduce((widest, cells) => Math.max(widest, cells.length), 0);
  const written = rows.reduce((count, cells) => count + cells.length, 1 + rows.length);
  if (fillsPastLimit(rows.length + 1, columns, written)) {
    throw new RangeError('A BBCode table is too uneven to write out');
  }

  const children: TableRow[] = rows.map((cells) => ({
    type: 'tableRow',
    children: cells.map((cell) => ({ type: 'tableCell', children: phrasingOf(cell.children) })),
  }));

  if (!rows[0].every((cell) => cell.name === 'th')) {
    children.unshift({
      type: 'tableRow',
      children: Array.from({ length: columns }, () => ({ type: 'tableCell', children: [] })),
    });
  }

  return [...before, { type: 'table', children }];
}

function isElement(node: BbNode, names: ReadonlySet<string>): node is BbElement {
  return node.kind === 'element' && names.has(node.name);
}

/**
 * Nodes with any formatting around the elements named moved inside each of
 * them, so `[b][td]A[/td][/b]` is read as `[td][b]A[/b][/td]`. What's beside
 * them in the formatting keeps it, and other nodes stay as they are.
 */
function formattedWithin(nodes: readonly BbNode[], names: ReadonlySet<string>): BbNode[] {
  return nodes.flatMap((node): BbNode[] => {
    if (!isElement(node, FORMATTING_TAGS)) {
      return [node];
    }

    const children = formattedWithin(node.children, names);
    if (!children.some((child) => isElement(child, names))) {
      return [node];
    }

    const moved: BbNode[] = [];
    let beside: BbNode[] | undefined;
    for (const child of children) {
      if (isElement(child, names)) {
        moved.push({ ...child, children: [{ ...node, children: child.children }] });
        beside = undefined;
      } else if (beside) {
        beside.push(child);
      } else {
        beside = [child];
        moved.push({ ...node, children: beside });
      }
    }

    return moved;
  });
}

/**
 * Nodes as the phrasing of one line, as a heading or a table's cell holds,
 * with nothing at its ends. A break left between two is for the writer to
 * turn into a space.
 */
function phrasingOf(nodes: readonly BbNode[]): PhrasingContent[] {
  return trimPhrasing(trimAtBreaks(nodes.flatMap((node) => toPhrasing(node, new Set()))));
}

/** A heading, or nothing for one with nothing to show. */
function headingBlocks(node: BbElement, depth: 1 | 2 | 3): BlockContent[] {
  const children = onOneLine(phrasingOf(node.children));

  return children.length > 0 ? [{ type: 'heading', depth, children }] : [];
}

/**
 * Phrasing with each line break in it, inside formatting too, as a space, for
 * a heading, which is one line. A break left in one has it written with a
 * line under it instead of `#` marks, and one at its edge as a stray backslash.
 */
function onOneLine(nodes: readonly PhrasingContent[]): PhrasingContent[] {
  return joinText(
    nodes.map((node): PhrasingContent => {
      if (node.type === 'break') {
        return { type: 'text', value: ' ' };
      }

      return 'children' in node ? { ...node, children: onOneLine(node.children) } : node;
    }),
  );
}

/**
 * A node inside a paragraph. Inside a link, another link is only its text,
 * since Markdown can't nest them. So is bold inside bold, and the like,
 * since it shows no differently. A block here, such as a list inside
 * emphasis, is reduced to its text on lines of its own, and a list's items on
 * theirs.
 */
function toPhrasing(node: BbNode, within: ReadonlySet<Phrasing>): PhrasingContent[] {
  if (node.kind === 'text') {
    return withBreaks(node.value);
  }

  if (node.kind === 'item') {
    return [{ type: 'break' }];
  }

  const children = (inside: ReadonlySet<Phrasing> = within) =>
    collapseBreaks(trimAtBreaks(node.children.flatMap((child) => toPhrasing(child, inside))));

  const formatted = (type: 'delete' | 'emphasis' | 'strong') =>
    within.has(type)
      ? children()
      : wrap(children(new Set(within).add(type)), (content) => ({ type, children: content }));

  switch (node.name) {
    case 'b': {
      return formatted('strong');
    }

    case 'i':
    case 'u': {
      return formatted('emphasis');
    }

    case 's':
    case 'strike': {
      return formatted('delete');
    }

    case 'img': {
      // The picture is dropped: Steam's addresses hold a placeholder only Steam
      // can fill in, and a link with no text says nothing when read aloud. Its
      // alt text, where it has any, stays on a line of its own (#929).
      const alt = node.attributes.get('alt')?.trim();
      return alt ? [{ type: 'break' }, { type: 'text', value: alt }, { type: 'break' }] : [];
    }

    case 'code': {
      const code = codeOf(node).replace(/\n/g, ' ');
      return code ? [{ type: 'inlineCode', value: code }] : [];
    }

    case 'url': {
      if (within.has('link')) {
        return children();
      }

      const url = linkAddress(node.attribute ?? node.attributes.get('href') ?? textOf(node));
      const label = children(new Set(within).add('link'));
      // The sanitizer would unwrap such a link, and leave an address shown for a label as text.
      if (!isSafeUrl(url)) {
        return label;
      }

      // A label with nothing to show, as one of only a dropped image and the
      // newlines around it, gives way to the address, so it isn't lost.
      const shown: PhrasingContent[] =
        trimPhrasing(label).length > 0 ? label : [...label, { type: 'text', value: url }];
      return wrap(shown, (content) => ({ type: 'link', url, children: content }));
    }

    case 'tr': {
      // A row of a table that's here only as its text: its cells apart by a space, on a line of its own.
      const cells = node.children
        .map((child) => trimPhrasing(toPhrasing(child, within)))
        .filter((cell) => cell.length > 0);
      const spaced = cells.flatMap((cell, index): PhrasingContent[] =>
        index === 0 ? cell : [{ type: 'text', value: ' ' }, ...cell],
      );
      return [{ type: 'break' }, ...collapseBreaks(spaced), { type: 'break' }];
    }

    default: {
      // quote, list, table, paragraph, heading and rule
      return [{ type: 'break' }, ...children(), { type: 'break' }];
    }
  }
}

/**
 * A `[url]`'s address. BBCode often leaves off the scheme, as in
 * `[url=www.example.com]`, which means the web address.
 */
function linkAddress(address: string): string {
  const trimmed = address.trim();
  return /^www\./i.test(trimmed) ? `https://${trimmed}` : withScheme(trimmed);
}

/** A list's children split at each `[*]`: what comes before the first item, then each item. */
function splitItems(children: readonly BbNode[]): BbNode[][] {
  const segments: BbNode[][] = [[]];
  for (const child of children) {
    if (child.kind === 'item') {
      segments.push([]);
    } else {
      segments[segments.length - 1].push(child);
    }
  }

  return segments;
}

/** A code element's text, without the newline that usually follows `[code]` or precedes `[/code]`. */
function codeOf(node: BbElement): string {
  return textOf(node).replace(/^\n/, '').replace(/\n$/, '');
}

/** The text in a node, without what's in an image, which is dropped whole. */
function textOf(node: BbNode): string {
  if (node.kind === 'text') {
    return node.value;
  }

  return node.kind === 'element' && node.name !== 'img' ? node.children.map(textOf).join('') : '';
}
