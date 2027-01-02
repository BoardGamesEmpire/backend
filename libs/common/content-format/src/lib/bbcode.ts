import type { BlockContent, PhrasingContent, Root } from 'mdast';
import { collapseBreaks, joinText, trimAtBreaks, trimPhrasing, wrap } from './phrasing';
import { toParagraphs, withBreaks } from './plain-text';
import { isSafeUrl, withScheme } from './url';

/** A named attribute's value: quoted, or a run with no space, bracket or quote. */
const VALUE = String.raw`(?:"[^"\n]*"|'[^'\n]*'|[^\s[\]"']+)`;

/** An attribute with a name, such as ` width="600"`. */
const NAMED = String.raw`(?:[ \t]+[a-z][a-z0-9_-]*=${VALUE})`;

/**
 * A tag's own value, as in `[url=…]`, not in quotes. It may hold brackets in
 * pairs, as an address can: `[url=https://example.com/a[1]]`.
 */
const BARE = String.raw`(?:[^[\]\n]|\[[^[\]\n]*\])*`;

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
  'p',
  'h1',
  'h2',
  'h3',
  'hr',
  'img',
]);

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
 * paragraphs, headings and rules convert to their Markdown equivalents; an
 * image leaves only its alt text, `[noparse]` shows what it holds, and any
 * other tag, such as `[color=red]`, is reduced to its text. A tag counts only
 * when it's closed, so an unclosed `[b]` or a bracketed `[sic]` stays as
 * written. Text is escaped and its line breaks kept, as plain text's are.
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
      if (top().name !== 'list') {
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
 * Nodes as blocks: quotes, lists, paragraphs, headings, rules and multi-line
 * code stand alone, and the text between them forms paragraphs.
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

    case 'list': {
      const [lead, ...items] = splitItems(node.children);

      // `[list=1]` numbers its items. Markdown can't letter them, so `[list=a]` numbers them too.
      return [
        ...toFlow(lead),
        {
          type: 'list',
          ordered: Boolean(node.attribute),
          spread: false,
          children: items.map((item) => ({ type: 'listItem', spread: false, children: toFlow(item) })),
        },
      ];
    }

    case 'code': {
      const code = codeOf(node);
      return code.includes('\n') ? [{ type: 'code', value: code }] : undefined;
    }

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

/** A heading, or nothing for one with nothing to show. */
function headingBlocks(node: BbElement, depth: 1 | 2 | 3): BlockContent[] {
  const phrasing = node.children.flatMap((child) => toPhrasing(child, new Set()));
  const children = onOneLine(trimPhrasing(trimAtBreaks(phrasing)));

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

    default: {
      // quote, list, paragraph, heading and rule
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
