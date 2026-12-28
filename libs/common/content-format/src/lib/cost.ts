import type { Nodes, Root } from 'mdast';
import { phrasing } from 'mdast-util-phrasing';
import { PHRASING_PARENTS } from './phrasing';

/**
 * The longest markup converted as its format. Converting HTML, BBCode or
 * Markdown takes time that grows faster than its length, and it runs inside
 * a request, an import or a search stream, so this and the limits below
 * bound it. Longer markup is kept as plain text, which converts in time in
 * proportion to its length, about 3 µs a character at worst, and shows the
 * markup as written.
 */
const MAX_MARKUP_LENGTH = 20_000;

/**
 * The most runs of an emphasis marker (`*`, `_` or `~`) Markdown is parsed
 * with. Matching them takes time that grows with the square of how many a
 * paragraph holds: 10,000 runs of `~a`, within the length bound, took half a
 * second, and a chat message with 1,990 runs of `a~` takes about 30 ms to
 * parse on a developer laptop, 2026-12. 2,000 runs is far more emphasis than a
 * description uses.
 */
const MAX_EMPHASIS_RUNS = 2_000;

/**
 * A run of an emphasis marker, unless a backslash escapes it, which makes it
 * text. A run of more than two is matched two at a time, the most that one
 * emphasis takes, unless it has a space or a line end on both sides, where
 * none can start or end. Nor can underscores inside a word, as text is
 * written with: a run of them between two characters that are neither space
 * nor punctuation is matched whole, as `inWord`, and isn't counted.
 */
const EMPHASIS_RUN =
  /(?<!\\)(?:\\\\)*(?:(?<=^|\s)(?:\*+|_+|~+)(?=\s|$)|(?<=[^\s\p{P}\p{S}\0])(?<inWord>_+)(?=[^\s\p{P}\p{S}\0])|\*{1,2}|_{1,2}|~{1,2})/gu;

/**
 * What looking for what closing brackets close may cost. For each, the parser
 * looks back through its paragraph to the last opening bracket, past the
 * pieces that punctuation and line ends split the text into.
 */
const MAX_BRACKET_COST = 1_000_000;

/** Punctuation, with the backslash that escapes it, which makes it text. */
const PUNCTUATION = /\\?[!-/:-@[-`{-~]/g;

/** What splits a line of text: a tag with no attributes, or punctuation. */
const SPLIT = /<\/?[a-z][a-z0-9]*\/?>|\\?[!-/:-@[-`{-~]/gi;

/**
 * A line no paragraph runs through: a blank one, or one that opens or closes
 * a fence of code, which is never text itself.
 */
const PARAGRAPH_BREAK = /^[ \t]*$|^ {0,3}(?:`{3,}[^`]*$|~{3,})/;

/**
 * A line that starts a block of its own, whatever is before it: a heading, or
 * a list item with a bullet and something in it. Indented as code is, or
 * numbered, such a line can be more of the paragraph before it.
 */
const BLOCK_START = /^ {0,3}(?:#{1,6}(?=[ \t]|$)|[-+*][ \t]+\S)/;

/**
 * A word from where the parser may read it as a bare web address, on to the
 * word's end: a bracket in it opens nothing, and a backslash escapes nothing.
 * Text is written with a backslash in what would start one, which is none.
 */
const ADDRESS = /(?:https?:\/\/|www\.)[^ \t]*/gi;

/**
 * What may take a backtick for its own, so that the ones after it pair up
 * otherwise than they seem to: a link's address and title unless its `](` is
 * closed at once, a reference's label, a definition, a footnote's label, and
 * a bare web address.
 */
const TAKES_BACKTICKS =
  /\](?:\((?![^\s()<>`\\]*\))|\[(?![^\][`\\]*\])|:)|\[\^(?![^\][\s`\\]*\])|(?<=(?:https?:\/\/|www\.)[^ \t`]*)`/i;

/** A line with nothing on it. */
const BLANK_LINE = /^[ \t]*$/;

/** A fence of code that starts its line: backticks with none after them on the line, or tildes. */
const TOP_FENCE = /^(?:`{3,}(?=[^`]*$)|~{3,})/;

/** A line that may close a fence of code: a run of backticks or tildes, with nothing but spaces after it. */
const CLOSING_FENCE = /^ {0,3}(`+|~+)[ \t]*$/;

/** What a fence is made of, anywhere in a line. */
const FENCE_MARKERS = /`{3}|~{3}/;

/**
 * HTML whose block runs through blank lines to an end of its own: a `<pre>`,
 * a script, a style, a text area, a comment, an instruction or a declaration.
 * In one, a line that looks like a fence is none.
 */
const HTML_THROUGH_BLANK_LINES = /<(?:pre|script|style|textarea|[!?])/i;

/**
 * What reading on from every `](` may cost, in characters.
 */
const MAX_TITLE_COST = 1_000_000;

/**
 * What the count of that reads: a `](`, and the `)` or the blank line that
 * ends what follows one. A backslash and what it escapes are neither.
 */
const TITLE_MARK = /\\[^]|\]\(|\)|(?:\r\n|\r(?!\n)|\n)[ \t]*(?=[\r\n])/g;

/**
 * How deep Markdown's containers may nest: quotes, list items and footnote
 * definitions. Each line is matched against every container still open, so
 * this bounds what one line costs.
 */
const MAX_NESTING = 32;

/** The most containers Markdown may open in all, counting each `>` that continues a quote. */
const MAX_CONTAINERS = 2_000;

/**
 * The most lines Markdown may have from the first that opens a container.
 * Any of them can carry a container on, as a blank line or as the rest of
 * its paragraph.
 */
const MAX_LINES_FROM_CONTAINER = 2_000;

/**
 * A marker that opens a container, or continues a quote: `>`, a list item's
 * bullet or number, or a footnote definition's label. The parser takes the
 * `]` in a label's `\]` as part of the label.
 */
const CONTAINER_MARKER =
  /[ \t]*(?:>|(?:[-+*]|\d{1,9}[.)])(?=[ \t]|$)|(?<footnote>\[\^(?:\\[[\\\]]|\\(?![[\\\]])|[^[\]\\ \t])+\]:))/y;

/** A thematic break. Its `-` or `*` markers open no list, though spaces part them. */
const THEMATIC_BREAK = /^[ \t]*([-*])(?:[ \t]*\1){2,}[ \t]*$/;

/** How many columns of indentation it takes to keep a footnote definition open. */
const FOOTNOTE_INDENT = 4;

/** The line endings the parser reads. */
const LINE_ENDING = /\r\n?|\n/;

/** A line ending at the text's end. */
const FINAL_LINE_ENDING = /(?:\r\n?|\n)$/;

/** The formatting whose markers the serializer pairs up. */
const FORMATTING: ReadonlySet<string> = new Set(['delete', 'emphasis', 'strong']);

/**
 * How deep blocks may nest in phrasing, as a paragraph in a heading does in
 * converted HTML. Each is written twice, once to see what it starts with, so
 * every level doubles what's in it.
 */
const MAX_BLOCKS_IN_PHRASING = 3;

/**
 * What writing a tree out as Markdown may cost. It's what its pieces of
 * phrasing come to, and its tangled formatting, whose markers may only pair
 * up once others are tried. Each try looks at everything in the paragraph, so
 * what's tangled is multiplied by all the formatting there is, where a phrase
 * counts for each formatting it's in. 400 of each in one paragraph come to
 * this much, or 13,000 pieces.
 */
const MAX_WRITING_COST = 160_000;

/** What a piece of phrasing costs: text, a phrase with formatting, a line break. */
const PIECE_COST = 12;

/** How much of a formatted phrase a piece without formatting counts as, for each formatting it's in. */
const PLAIN_WEIGHT = 1 / 16;

/**
 * What reading back a link, or an image's alt text, costs by the square of
 * what's in it: its pieces, and twice the punctuation in its text.
 */
const LABEL_COST = 1 / 128;

/**
 * The most phrases with formatting that can touch or nest without being
 * tangled. Text between them keeps them from touching. One in another with
 * the same formatting always is tangled, unless the other holds only that, as
 * in `<b><strong>`.
 */
const MAX_UNTANGLED = 3;

/** What a table's cell is written with beside what's in it, at the least: a `|` and a space. */
const CELL_LENGTH = 2;

/** Whether markup is too long to convert as its format. */
export function isTooLongToConvert(markup: string): boolean {
  return markup.length > MAX_MARKUP_LENGTH;
}

/**
 * Whether Markdown would take too long to parse, by its length, its emphasis
 * markers, its brackets, what follows them or its containers.
 */
export function isTooCostlyToParse(markdown: string): boolean {
  return (
    isTooLongToConvert(markdown) ||
    hasTooManyEmphasisRuns(markdown) ||
    bracketCost(markdown) > MAX_BRACKET_COST ||
    titleCost(markdown) > MAX_TITLE_COST ||
    opensTooManyContainers(markdown)
  );
}

function hasTooManyEmphasisRuns(markdown: string): boolean {
  const runs = new RegExp(EMPHASIS_RUN.source, EMPHASIS_RUN.flags);
  let count = 0;

  for (let run = runs.exec(markdown); run !== null; run = runs.exec(markdown)) {
    count += run.groups?.['inWord'] === undefined ? 1 : 0;
    if (count > MAX_EMPHASIS_RUNS) {
      return true;
    }
  }

  return false;
}

/**
 * How many pieces the parser looks past for all closing brackets. They're
 * counted through lines with no blank line between, which is as far as a
 * paragraph can run, and from the start again at a heading, at a list item's
 * bullet and after a fence of code. A closing bracket counts wherever it is,
 * in code too, unless a backslash escapes it, as one in written text does. An
 * opening bracket is only counted as one where it can't be in code, in HTML
 * or in a bare web address: not in a word that may be an address, not between
 * backticks that pair up on its line, and not once a `<` whose end isn't
 * clear has come since the count started, or a backtick that pairs up with
 * none on its line, or may not be what it seems.
 */
function bracketCost(markdown: string): number {
  let cost = 0;
  let pieces = 0;
  let isText = true;
  let canPair = true;

  for (const line of linesOutsideFences(markdown)) {
    const isBreak = PARAGRAPH_BREAK.test(line);

    if (isBreak || BLOCK_START.test(line)) {
      pieces = 0;
      isText = true;
      canPair = true;
    }

    if (isBreak) {
      continue;
    }

    const text = line.replace(ADDRESS, asPunctuation);
    canPair &&= !TAKES_BACKTICKS.test(line);
    const code = canPair ? withCodeAsPunctuation(text) : null;

    for (const { 0: mark } of (code ?? text).matchAll(SPLIT)) {
      pieces += mark === '`' ? 3 : Math.min(mark.length, 3);

      if (mark === ']') {
        cost += pieces;
      } else if (mark === '<' || (mark === '`' && code === null)) {
        isText = false;
      } else if (mark === '[' && isText) {
        pieces = 0;
      }
    }

    pieces += 3;
  }

  return cost;
}

/** What may be an address, with its opening brackets and backslashes as punctuation that means nothing. */
function asPunctuation(address: string): string {
  return address.replace(/[[\\]/g, '(');
}

/**
 * A line with the `[` and `<` in its code as punctuation that means nothing,
 * or null where its backticks don't all pair up: a run of them is code's
 * start only with a run of its length after it, which is that code's end. A
 * `|` parts what may be a table's cells, and no code runs from one into the
 * next. After a backslash, a run may be a backtick shorter than it looks.
 */
function withCodeAsPunctuation(line: string): string | null {
  const cells: string[] = [];

  for (const cell of line.split('|')) {
    if (cell.includes('\\`')) {
      return null;
    }

    const runs = [...cell.matchAll(/`+/g)];
    let text = '';
    let written = 0;

    for (let opening = 0; opening < runs.length; opening++) {
      const { 0: run, index: start } = runs[opening];
      let closing = opening + 1;

      while (closing < runs.length && runs[closing][0].length !== run.length) {
        closing++;
      }

      if (closing === runs.length) {
        return null;
      }

      const end = runs[closing].index;
      text += cell.slice(written, start) + cell.slice(start, end).replace(/[[<]/g, '(');
      written = end;
      opening = closing;
    }

    cells.push(text + cell.slice(written));
  }

  return cells.join('|');
}

/**
 * The lines of Markdown, without those in a fence of code where it's certain
 * that they are. The fence starts its line, at the text's start or after a
 * blank line or another such fence, so it is in no list item, quote or block
 * of HTML that a blank line ends, and it runs to its closing fence or the
 * text's end. Once a fence stands anywhere else, one may be open that isn't
 * followed here, and no more lines are left out. None are where HTML that
 * runs through blank lines may be open.
 */
function linesOutsideFences(markdown: string): string[] {
  const lines = markdown.split(LINE_ENDING);
  if (HTML_THROUGH_BLANK_LINES.test(markdown)) {
    return lines;
  }

  const outside: string[] = [];
  let opening: string | null = null;
  let isCertain = true;
  let canOpen = true;

  for (const line of lines) {
    if (opening !== null) {
      if (closes(line, opening)) {
        opening = null;
        canOpen = true;
        outside.push(line);
      }

      continue;
    }

    const fence = isCertain && canOpen ? TOP_FENCE.exec(line)?.[0] : undefined;
    if (fence !== undefined) {
      opening = fence;
    } else if (FENCE_MARKERS.test(line)) {
      isCertain = false;
    }

    outside.push(line);
    canOpen = BLANK_LINE.test(line);
  }

  return outside;
}

/** Whether a line closes a fence: with the fence's character, at least as many times. */
function closes(line: string, fence: string): boolean {
  const run = CLOSING_FENCE.exec(line)?.[1];

  return run !== undefined && run[0] === fence[0] && run.length >= fence.length;
}

/**
 * How far the parser may read on from every `](`, in characters. After one it
 * reads a link's address and title, and a title in parentheses runs to the
 * next `)` that no backslash escapes, through as many lines as have no blank
 * line between. So each `](` counts the characters from it to there, whether
 * or not a title follows it.
 */
function titleCost(markdown: string): number {
  let cost = 0;
  let open = 0;
  let from = 0;

  for (const { 0: mark, index } of markdown.matchAll(TITLE_MARK)) {
    if (mark === '](') {
      open++;
      from += index;
    } else if (!mark.startsWith('\\')) {
      cost += open * index - from;
      open = 0;
      from = 0;
    }
  }

  return cost + open * markdown.length - from;
}

/**
 * Whether Markdown opens too many containers, nests them too deep or runs on
 * too far after the first. A fence of code where it's certain that it is
 * opens none, nor does what's in it. A line ending at the text's end starts
 * no line.
 */
function opensTooManyContainers(markdown: string): boolean {
  // The parser skips a byte order mark, so the first line starts after it.
  const lines = linesOutsideFences(markdown.replace(/^\uFEFF/, '').replace(FINAL_LINE_ENDING, ''));

  let containers = 0;
  let linesFromContainer = 0;
  let nestedFootnotes = 0;

  for (const line of lines) {
    const markers = markersOf(line);
    containers += markers.containers;

    if (containers === 0) {
      continue;
    }

    linesFromContainer++;
    if (containers > MAX_CONTAINERS || linesFromContainer > MAX_LINES_FROM_CONTAINER) {
      return true;
    }

    // Only a line with markers nests deeper, and never deeper than there are containers.
    if (markers.containers > 0 && Math.min(containers, nestingOf(markers, nestedFootnotes)) > MAX_NESTING) {
      return true;
    }

    const outermost = markers.indentation < FOOTNOTE_INDENT ? 1 : 0;
    nestedFootnotes += Math.max(0, markers.footnotes - outermost);
  }

  return false;
}

/** The markers a line starts with, counted no further than one past how many may nest. */
interface LineMarkers {
  readonly containers: number;

  /** How many of the containers are footnote definitions. */
  readonly footnotes: number;

  /** The columns of indentation before the first marker that isn't a `>`. */
  readonly indentation: number;
}

function markersOf(line: string): LineMarkers {
  let containers = 0;
  let footnotes = 0;

  if (!THEMATIC_BREAK.test(line)) {
    const markers = new RegExp(CONTAINER_MARKER.source, CONTAINER_MARKER.flags);
    for (let match = markers.exec(line); match !== null && containers <= MAX_NESTING; match = markers.exec(line)) {
      containers++;
      footnotes += match.groups?.['footnote'] ? 1 : 0;
    }
  }

  return { containers, footnotes, indentation: indentationOf(line) };
}

/** A tab is counted as four columns, the most it can be, and a space after a `>` belongs to the quote. */
function indentationOf(line: string): number {
  let columns = 0;
  let afterQuote = false;

  for (const character of line) {
    if (character === '\t') {
      columns += 4;
    } else if (character === ' ') {
      columns += afterQuote ? 0 : 1;
    } else if (character !== '>') {
      break;
    }

    afterQuote = character === '>';
  }

  return columns;
}

/**
 * The deepest a line's markers can nest. A list item takes at least two
 * columns of indentation to stay open and a footnote definition four, but
 * the parser asks for no more to keep open the ones nested directly in that.
 */
function nestingOf({ containers, indentation }: LineMarkers, nestedFootnotes: number): number {
  const heldOpen = Math.floor(indentation / 2) + (indentation >= FOOTNOTE_INDENT ? nestedFootnotes : 0);

  return heldOpen + containers;
}

/**
 * Whether a tree would take too long to write out as Markdown, by the blocks,
 * the formatting and how much there is in its phrasing, or would come out
 * longer than Markdown is parsed at.
 */
export function isTooCostlyToWrite(tree: Root): boolean {
  return contentLength(tree) > MAX_MARKUP_LENGTH || writingCost(tree, 0) > MAX_WRITING_COST;
}

/**
 * The least a node comes out at: the text and addresses in it, and what sets
 * each cell of a table apart, without any other markup.
 */
function contentLength(node: Nodes): number {
  if ('children' in node) {
    const length = node.children.reduce((sum, child) => sum + contentLength(child), 0);

    if (node.type === 'tableCell') {
      return length + CELL_LENGTH;
    }

    // A link to its own text is written as that, without any `mailto:`. One with nothing in it isn't written.
    return node.type === 'link' && length > 0
      ? Math.max(length, node.url.length - 'mailto:'.length) + (node.title?.length ?? 0)
      : length;
  }

  switch (node.type) {
    case 'definition': {
      return node.url.length + (node.title?.length ?? 0);
    }

    case 'image': {
      return (node.alt?.length ?? 0) + node.url.length + (node.title?.length ?? 0);
    }

    default: {
      return 'value' in node ? node.value.length : 0;
    }
  }
}

/** Formatting that touches or nests, with nothing between. */
interface Cluster {
  readonly phrases: number;
  readonly repeats: boolean;
  readonly weight: number;
}

/** What writing out a node's children costs, inside so many blocks that are in phrasing. */
function writingCost(node: Nodes, blocksInPhrasing: number): number {
  if (blocksInPhrasing > MAX_BLOCKS_IN_PHRASING) {
    return Infinity;
  }

  const empty: Cluster = { phrases: 0, repeats: false, weight: 0 };
  let cluster = empty;
  let cost = 0;
  let formatting = 0;
  let marks = 0;
  let pieces = 0;
  let tangled = 0;
  let touching = 0;

  const endCluster = (): void => {
    formatting += cluster.weight;

    if (cluster.repeats || cluster.phrases > MAX_UNTANGLED) {
      tangled += cluster.weight;
    } else if (cluster.phrases > 1) {
      touching += cluster.weight;
    }

    cluster = empty;
  };

  const countIn = (parent: Nodes, within: readonly string[]): void => {
    if (!('children' in parent)) {
      return;
    }

    for (const [index, child] of parent.children.entries()) {
      pieces += phrasing(child) ? 1 : 0;

      if (FORMATTING.has(child.type)) {
        // One with text either side tangles with no more than what it's in.
        const isApart = separates(parent.children[index - 1]) && separates(parent.children[index + 1]);
        const isDoubled = parent.children.length === 1 && cluster.phrases === 1;
        const around = cluster;
        const { phrases, repeats, weight } = isApart ? { ...empty, phrases: within.length } : cluster;

        cluster = {
          phrases: phrases + 1,
          repeats: repeats || (within.includes(child.type) && !isDoubled),
          weight: weight + within.length + 1,
        };
        countIn(child, [...within, child.type]);

        if (isApart) {
          endCluster();
          cluster = around;
        }

        continue;
      }

      if (phrasing(child) && 'children' in child) {
        const before = pieces + 2 * marks;
        countIn(child, within);
        cost += (pieces + 2 * marks - before) ** 2 * LABEL_COST;
        continue;
      }

      marks += child.type === 'text' ? punctuationIn(child.value) : 0;
      cost += child.type === 'image' ? (2 * punctuationIn(child.alt ?? '')) ** 2 * LABEL_COST : 0;
      formatting += (within.length + 1) * PLAIN_WEIGHT;

      if (!phrasing(child)) {
        cost += writingCost(child, blocksInPhrasing + (PHRASING_PARENTS.has(parent.type) ? 1 : 0));
      } else if (within.length === 0 && separates(child)) {
        endCluster();
      }
    }
  };

  countIn(node, []);
  endCluster();

  // One that's tangled can leave the rest that touch or nest to be tried too.
  const tried = tangled > 0 ? tangled + touching : 0;

  return cost + 2 ** blocksInPhrasing * (tried * formatting + pieces * PIECE_COST);
}

/** Whether a node comes between the markers either side of it, as text does. */
function separates(node: Nodes | undefined): boolean {
  return node !== undefined && !('children' in node) && (node.type !== 'text' || node.value !== '');
}

function punctuationIn(text: string): number {
  return text.match(PUNCTUATION)?.length ?? 0;
}
