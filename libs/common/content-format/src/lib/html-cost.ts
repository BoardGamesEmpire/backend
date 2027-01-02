import type { Element, Parents, Root } from 'hast';
import { defaultHandlers } from 'hast-util-to-mdast';
import { SKIP, visit } from 'unist-util-visit';

/** How deep HTML elements of any kind may nest. */
const MAX_NESTING = 64;

/**
 * How deep the HTML elements that become quotes, lists and list items may
 * nest. Each marks or indents every line written inside it.
 */
const MAX_STRUCTURAL_NESTING = 24;

/**
 * How deep strikethrough, links and media may nest. Each is copied into every
 * block inside it, or looks through all that's in it.
 */
const MAX_SPLIT_NESTING = 6;

/**
 * The most nodes that show nothing in a row, with no text or block between
 * them. To find out whether a space shows, the converter looks past them.
 */
const MAX_BLANKS = 64;

/**
 * The most that joining formatting side by side may look at. Where nothing
 * shows between phrases with the same formatting, the converter joins them,
 * and for each looks again at what it has joined. The text in them is one by
 * then, so only what else is in them counts: 200 bold lines in a row, each
 * with its line break in it, come to this much.
 */
const MAX_JOINING = 20_000;

/**
 * How many cells a table may be filled out to, for each row and cell in it.
 * Every row is made as long as the longest, spans included.
 */
const MAX_FILL = 24;

/**
 * How many cells a table may be filled out to however little is in it, so a
 * title can span every column of a short one. `colspan="100%"` is read as 100
 * columns, which comes to this many with two more rows and a header's.
 */
const SMALL_FILL = 400;

/**
 * The most text that fields may take from lists of options. A field with a
 * list and no value shows the option its list offers first, or each one
 * chosen there if it takes several, and the converter reads them out of the
 * list again for every field. So a field counts for the longest option of any
 * list, whichever it names, and one that takes several for all the options
 * there are: 20 fields may each show an option of 1,000 characters.
 */
const MAX_LISTED = 20_000;

/**
 * What the converter does with each element. To what a space is beside, it
 * looks past a fieldset, though it's a block otherwise, and past an
 * annotation's parenthesis, though it shows, but not past an option, though
 * it's dropped.
 */
const HANDLERS: ReadonlyMap<string, unknown> = new Map([
  ...Object.entries(defaultHandlers),
  ['fieldset', defaultHandlers.span],
  ['multicol', defaultHandlers.span],
  ['option', defaultHandlers.div],
  ['rp', defaultHandlers.script],
]);

const FORMATTING: ReadonlySet<unknown> = new Set([defaultHandlers.b, defaultHandlers.del, defaultHandlers.em]);

const SHOWN: ReadonlySet<unknown> = new Set([defaultHandlers.br, defaultHandlers.hr, defaultHandlers.img]);

const SPLIT: ReadonlySet<unknown> = new Set([defaultHandlers.a, defaultHandlers.del, defaultHandlers.video]);

/** Elements that become quotes, lists and list items. */
const STRUCTURAL: ReadonlySet<unknown> = new Set([
  defaultHandlers.blockquote,
  defaultHandlers.dl,
  defaultHandlers.li,
  defaultHandlers.ul,
]);

/** Elements that are dropped, or may come to nothing, whatever is in them. */
const DROPPED: ReadonlySet<unknown> = new Set([
  defaultHandlers.base,
  defaultHandlers.iframe,
  defaultHandlers.input,
  defaultHandlers.script,
  defaultHandlers.select,
  defaultHandlers.textarea,
]);

/** Elements that leave only what's in them, as an unknown one does. */
const TRANSPARENT: ReadonlySet<unknown> = new Set([defaultHandlers.span, undefined]);

/** Elements that show only what's in them. Any that's neither this nor dropped is a block. */
const INLINE: ReadonlySet<unknown> = new Set([
  ...FORMATTING,
  ...TRANSPARENT,
  defaultHandlers.a,
  defaultHandlers.code,
  defaultHandlers.q,
]);

/** How many elements a node is in, of each kind that may only nest so deep, and whether any is a table. */
interface Nesting {
  readonly elements: number;
  readonly inTable: boolean;
  readonly split: number;
  readonly structural: number;
}

/** What has come so far. */
interface Progress {
  /** Nodes in a row that show nothing, the last included. */
  blanks: number;

  /** Nodes that become part of the Markdown tree, text aside. */
  nodes: number;

  /** Nodes that show something. */
  shown: number;
}

/** The formatting side by side so far, with nothing shown between. */
interface Joined {
  /** How many nodes joining it looks at. */
  looks: number;

  /** How many nodes are in it, text aside. */
  nodes: number;
}

/**
 * Whether HTML would take too long to convert: it nests too deep, has too
 * much in a row that shows nothing or is to be joined, has a table that's
 * filled out too far, or fields that take too much from lists of options.
 * What's left is `isTooCostlyToWrite`'s to judge.
 */
export function isTooCostlyToConvert(tree: Root): boolean {
  const nesting: Nesting = { elements: 0, inTable: false, split: 0, structural: 0 };

  // The lists are looked at only in a tree that nests no deeper than elements may.
  return holdsTooMuch(tree, nesting, noProgress(), nothingJoined()) || listsTooMuch(tree);
}

const noProgress = (): Progress => ({ blanks: 0, nodes: 0, shown: 0 });

const nothingJoined = (): Joined => ({ looks: 0, nodes: 0 });

/** Recurses no deeper than elements may nest. */
function holdsTooMuch(parent: Parents, nesting: Nesting, progress: Progress, joined: Joined): boolean {
  return parent.children.some((node) => {
    if (node.type === 'element') {
      return isTooMuch(node, nesting, progress, joined);
    }

    if (node.type === 'text' && /[^ \t\n\f\r]/.test(node.value)) {
      show(progress, joined);
      return false;
    }

    progress.blanks++;
    progress.nodes += node.type === 'text' ? 0 : 1;
    return progress.blanks > MAX_BLANKS;
  });
}

function isTooMuch(element: Element, nesting: Nesting, progress: Progress, joined: Joined): boolean {
  const handler = HANDLERS.get(element.tagName);
  const inside: Nesting = {
    elements: nesting.elements + 1,
    inTable: nesting.inTable || handler === defaultHandlers.table,
    split: nesting.split + (SPLIT.has(handler) ? 1 : 0),
    structural: nesting.structural + (STRUCTURAL.has(handler) ? 1 : 0),
  };

  if (inside.elements > MAX_NESTING || inside.split > MAX_SPLIT_NESTING || inside.structural > MAX_STRUCTURAL_NESTING) {
    return true;
  }

  const isBlock = !INLINE.has(handler) && !DROPPED.has(handler);
  const isFormatting = FORMATTING.has(handler);
  const isPassed = DROPPED.has(handler) || (Boolean(element.properties.hidden) && !isBlock);

  progress.blanks = isBlock ? 0 : progress.blanks + 1;
  progress.nodes += isPassed || TRANSPARENT.has(handler) ? 0 : 1;
  joined.looks += isFormatting ? joined.nodes : 0;

  if (progress.blanks > MAX_BLANKS || joined.looks > MAX_JOINING) {
    return true;
  }

  if (isPassed) {
    return holdsTooMuch(element, inside, noProgress(), nothingJoined());
  }

  const { nodes, shown } = progress;

  if (holdsTooMuch(element, inside, progress, isFormatting ? nothingJoined() : joined)) {
    return true;
  }

  joined.nodes += isFormatting ? progress.nodes - nodes : 0;

  if (SHOWN.has(handler) || (isBlock && progress.shown > shown)) {
    show(progress, joined);
  } else if (isBlock) {
    progress.blanks = 0;
  }

  // A table in a table becomes text.
  return inside.inTable && !nesting.inTable && fillsTooMuch(element);
}

/** Something shows, which ends what's in a row. */
function show(progress: Progress, joined: Joined): void {
  progress.blanks = 0;
  progress.shown++;
  joined.looks = 0;
  joined.nodes = 0;
}

/**
 * Whether a table's rows, each filled out to `columns` cells, would come to
 * too many for the `written` rows and cells it holds, itself counted with
 * them. HTML's tables and BBCode's are held to this.
 */
export function fillsPastLimit(rows: number, columns: number, written: number): boolean {
  return rows * columns > Math.max(MAX_FILL * written, SMALL_FILL);
}

/** Whether a table's rows, each made as long as the longest, would have too many cells. Spans are only counted. */
function fillsTooMuch(table: Element): boolean {
  // The converter may add a row, for a header.
  const lengths = [0];
  const spans: { columns: number; from: number; to: number }[] = [];
  let written = 1;

  visit(table, 'element', (node) => {
    if (node.tagName === 'table' && node !== table) {
      return SKIP;
    }

    if (node.tagName === 'tr') {
      lengths.push(0);
      written++;
    }

    if (node.tagName === 'td' || node.tagName === 'th') {
      const columns = span(node.properties.colSpan);
      const row = lengths.length - 1;

      lengths[row] += columns;
      spans.push({ columns, from: row + 1, to: row + span(node.properties.rowSpan) });
      written++;
    }

    return undefined;
  });

  for (const { columns, from, to } of spans) {
    for (let row = from; row < Math.min(to, lengths.length); row++) {
      lengths[row] += columns;
    }
  }

  return fillsPastLimit(lengths.length, Math.max(...lengths), written);
}

/** Whether the fields that name a list of options would take too much text from the lists there are. */
function listsTooMuch(tree: Root): boolean {
  let fields = 0;
  let fieldsOfSeveral = 0;
  let listed = 0;
  let longest = 0;

  visit(tree, 'element', (node) => {
    if (node.tagName === 'datalist') {
      for (const length of optionLengths(node)) {
        listed += length;
        longest = Math.max(longest, length);
      }

      // A list is dropped, and any field in it.
      return SKIP;
    }

    if (node.tagName === 'input' && node.properties.list && !hasValue(node)) {
      fields += node.properties.multiple ? 0 : 1;
      fieldsOfSeveral += node.properties.multiple ? 1 : 0;
    }

    return undefined;
  });

  return fields * longest + fieldsOfSeveral * listed > MAX_LISTED;
}

/**
 * Whether a field shows a value of its own, which the converter takes in
 * place of its list's: its value, or its placeholder if it has none, with
 * something in it besides spaces.
 */
function hasValue(field: Element): boolean {
  const { placeholder, value } = field.properties;

  return /[^\t\n\f\r ]/.test(String(value || placeholder || ''));
}

/** How much text each option of a list holds: what's in it, and the value and label it can have in place of that. */
function optionLengths(list: Element): number[] {
  const lengths: number[] = [];

  // An option can be in another, and is one of the list's all the same.
  visit(list, 'element', (option) => {
    if (option.tagName !== 'option') {
      return;
    }

    let length = String(option.properties.label ?? '').length + String(option.properties.value ?? '').length;
    visit(option, 'text', (text) => {
      length += text.value.length;
    });

    lengths.push(length);
  });

  return lengths;
}

/** A span as the converter reads it. */
function span(value: unknown): number {
  return Math.max(1, Number.parseInt(String(value), 10) || 1);
}
