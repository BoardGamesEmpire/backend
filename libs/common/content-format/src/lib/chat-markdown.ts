import type { Definition, Link, Nodes, Parents, Root } from 'mdast';
import { EXIT, visit } from 'unist-util-visit';
import { cleanChatTree, holdsOnlyChat, outOfBrackets } from './chat';
import { isTooCostlyToParse, isTooCostlyToWrite } from './cost';
import { parseMarkdown, serializeMarkdown } from './markdown';
import { plainTextTree } from './plain-text';
import { holdsUnsafe } from './sanitize';

/** A user's id, as a token holds it. */
const ID = '[A-Za-z0-9]{1,64}';

/** The name a token gives its user, which is what's left of a token that isn't kept. */
const LABEL = String.raw`[^<>|\r\n]{1,100}`;

/** A token as it's sent: `<@id>`, or `<@id|label>`. */
const TOKEN = new RegExp(String.raw`<@(${ID})(?:\|${LABEL})?>`, 'g');

/** What a token holds between its `<` and its `>`. */
const TOKEN_BODY = new RegExp(String.raw`^@(${ID})(?:\|(${LABEL}))?$`);

/** A mention as it's stored: `<@id>`. */
const STORED = new RegExp(`<@(${ID})>`, 'g');

/** The `<` of text spelled as a mention is stored. */
const STORED_START = new RegExp(`<(?=@${ID}>)`, 'g');

/** The `<` of text that would be spelled so, were a `>` to follow where it ends. */
const START_AT_END = new RegExp(`<(?=@${ID}$)`);

/** The characters that can start or end a token. */
const MARK = /[<>]/g;

/**
 * How a web address starts where Markdown makes a link of a bare one, however
 * it's escaped, after the character before it: its scheme or `www.`, and
 * something after that besides the `<` of a token. After a letter or a digit
 * none starts, as in `awww...`, and a scheme alone, as in `https://<@ana>`, is
 * no link to read on into a token.
 */
const ADDRESS_START = /(?<=[^\da-z])(?:https?:\/\/|www\.)[^\s<]/i;

/** As much text as an address can start in but for its last character, with the character before it. */
const ADDRESS_START_LENGTH = 'https://a'.length;

/** What a bare web address is read on to, through any `<`. A line end is one too, but text is resolved a line at a time. */
const ADDRESS_ENDS = [' ', '\t'];

/** The nodes of a message that are only markers, besides code with nothing in it. */
const MARKERS: ReadonlySet<string> = new Set(['blockquote', 'heading', 'list', 'listItem', 'root', 'thematicBreak']);

/** Whether a mention of the user with this id is kept. */
type Keep = (id: string) => boolean;

const nobody: Keep = () => false;

/** A chat message as it's stored, rendered for whoever can read the chat. */
export interface RenderedChatMessage {
  /** The text to store. Empty when nothing is left. */
  readonly body: string;

  /** Distinct ids of the users `body` mentions, in the order it names them. */
  readonly mentionIds: readonly string[];
}

/** A chat message's Markdown, read once, to be rendered for whoever can read the chat. */
export interface ChatMarkdown {
  /** Distinct user ids the cleaned text names outside code, in order. */
  readonly mentionIds: readonly string[];

  /**
   * The message to store, with a mention kept only for a user in `readers`,
   * and the ids of the users it keeps one of. They're answered together so
   * that they're stored together, and a read parses nothing to know who is
   * mentioned (#1954).
   */
  render(readers: ReadonlySet<string>): RenderedChatMessage;
}

/** A chat message as the tree of what one may hold. */
interface Message {
  /**
   * The ids of the mentions the message spells as they're stored, outside
   * code, when it could be stored as sent, since cleaning changed nothing.
   * Null when it couldn't.
   */
  readonly spelled: readonly string[] | null;

  /** What the message holds. Rendering works on a copy, so this is never written to. */
  readonly tree: Root;
}

/** Where a node stands in the text it was read from. */
interface Span {
  readonly end: number;
  readonly start: number;
}

/** A `<` that may start a token, which shows once what follows it has been read. */
interface Opening {
  /** Whether a web address may be read on into it: one starts before it, with no space between. */
  readonly addressed: boolean;

  /** Which of the pieces written is its `<`. */
  readonly at: number;

  /** The end of the text written before it, where an address may be starting. */
  readonly before: string;
}

/**
 * Reads a chat message (#1545): its Markdown is reduced to what a chat
 * message may hold, and the users it names are found. Who of them can read
 * the chat is for the caller to look up, between this and `render`. So what
 * was sent is parsed beforehand, and `render` parses only what it writes, up
 * to the bound on what is parsed.
 *
 * A message names a user with a token: `<@id>`, or `<@id|label>` to say what
 * to show where the user can't be named. Only a token in the message's text,
 * as it reads once reduced, names anyone. A mention of a user who can read
 * the chat is stored as `<@id>`, without the label, so no label is ever shown
 * as a user's name. Every other token becomes text, `@label` or `@id`, and so
 * names nobody. Only a user the message named before any token was taken out
 * of it can be kept. The library's README says where else a token names
 * nobody.
 *
 * A message is stored exactly as sent when nothing in it had to change and
 * each mention is spelled in it as it's stored. Otherwise it's written out
 * again and read back. Should that hold anything a chat message may not, or
 * name anyone it shouldn't, or take too long to write or to read, the message
 * is kept as plain text instead, with no mention in it, and as nothing if
 * that can't be stored either. So what's stored can be longer than what was
 * sent, but never more than Markdown is parsed at.
 *
 * Markdown that would take too long to parse, or nests deeper than the tree
 * code can recurse, is read as plain text from the start, and can still name
 * users. So is a message of markers alone, such as `4.` or `---`.
 */
export function prepareChatMarkdown(markdown: string): ChatMarkdown {
  const { spelled, tree } = readMessage(markdown);
  const mentionIds = namedIn(tree);
  const named: ReadonlySet<string> = new Set(mentionIds);

  // A read finds mentions by pattern, so sent text is stored only if it spells each of them, every time, and nobody else.
  const isStorableAsSent = spelled !== null && areSameMentions(spelled, tokensIn(tree));

  return {
    mentionIds,
    render: (readers) => {
      const keep: Keep = (id) => named.has(id) && readers.has(id);
      const rendered = structuredClone(tree);
      const encoded = encodeAddresses(rendered);
      const resolved = resolveMentions(rendered, keep);

      if (rendered.children.length === 0) {
        return { body: '', mentionIds: [] };
      }

      // With its tokens resolved, those left in the tree's text are the mentions kept.
      if (isStorableAsSent && !encoded && !resolved) {
        return { body: markdown, mentionIds: namedIn(rendered) };
      }

      const written = write(rendered, keep);

      // Plain text keeps no mention, whoever the message named.
      return written === null
        ? { body: writeAsPlainText(markdown), mentionIds: [] }
        : { body: written, mentionIds: namedIn(rendered) };
    },
  };
}

/**
 * The ids of the users stored text mentions, each once, in order: those it
 * spells as `<@id>` outside code, as a send kept them (#1545). Code spells a
 * mention of nobody, so text with `<@id>` in it is parsed to find its code,
 * and other text isn't parsed at all.
 *
 * What a send stores was read back this way before it was stored, so it is
 * within the bound on what is parsed, and these are its mentions exactly.
 * Text over the bound, or deeper than the tree code can recurse, names
 * nobody.
 */
export function storedMentionIds(body: string): readonly string[] {
  if (!body.match(STORED)) {
    return [];
  }

  const ids = isTooCostlyToParse(body) ? null : withinStack(() => storedOutsideCode(body, codeIn(parseMarkdown(body))));

  return [...new Set(ids)];
}

function readMessage(markdown: string): Message {
  const parsed = isTooCostlyToParse(markdown)
    ? null
    : withinStack((): Message | null => {
        const tree = parseMarkdown(markdown);
        if (holdsOnlyMarkers(tree)) {
          return null;
        }

        // Before cleaning, which replaces the nodes that were read from the text, and images with their alt text.
        const code = codeIn(tree);
        resolveAltText(tree);

        return { spelled: cleanChatTree(tree) ? null : storedOutsideCode(markdown, code), tree };
      });

  return parsed ?? { spelled: null, tree: plainTextMessage(markdown) };
}

/**
 * Whether a tree holds blocks with nothing in them, or nothing at all: a
 * rule, or headings, lists, quotes and code left empty. Typed alone, as `4.`,
 * `-` or `---`, they're meant as text, and as Markdown would show nothing.
 */
function holdsOnlyMarkers(tree: Root): boolean {
  let only = true;

  visit(tree, (node) => {
    only &&= node.type === 'code' ? node.value === '' : MARKERS.has(node.type);
    return only ? undefined : EXIT;
  });

  return only;
}

/**
 * Resolves the tokens in each image's alt text for nobody. Cleaning leaves
 * the alt text where the image stood, as text, where a token would name a
 * user. An image in a block of HTML isn't in the tree until cleaning reads
 * the block, so its alt text is read as the text it becomes.
 */
function resolveAltText(tree: Root): void {
  visit(tree, (node) => {
    if ((node.type === 'image' || node.type === 'imageReference') && node.alt) {
      node.alt = resolveTokens(node.alt, nobody);
    }
  });
}

/** A message read as plain text, where nothing but a token is more than text. */
function plainTextMessage(markdown: string): Root {
  const tree = plainTextTree(markdown);
  cleanChatTree(tree);

  return tree;
}

/** A message as plain text that names nobody, or nothing when that can't be stored either. */
function writeAsPlainText(markdown: string): string {
  const tree = plainTextMessage(markdown);
  resolveMentions(tree, nobody);

  return write(tree, nobody) ?? '';
}

/**
 * What `read` returns, or null where it recurses deeper than the stack goes,
 * which the tree code does in a deep enough tree. That throws a RangeError.
 * Anything else thrown is a bug, and is thrown on.
 */
function withinStack<T>(read: () => T): T | null {
  try {
    return read();
  } catch (error) {
    if (error instanceof RangeError) {
      return null;
    }

    throw error;
  }
}

/** The ids of the users a tree's text names, each once, in order. */
function namedIn(tree: Root): string[] {
  return [...new Set(tokensIn(tree))];
}

/** The id of each token in a tree's text, in order, as often as it's there. */
function tokensIn(tree: Root): string[] {
  const ids: string[] = [];

  visit(tree, 'text', ({ value }) => {
    for (const [, id] of value.matchAll(TOKEN)) {
      ids.push(id);
    }
  });

  return ids;
}

/**
 * Resolves the tokens under `node`, in place: those in its text for whoever
 * `keep` keeps, and those in the titles of its links for nobody, since a
 * title is shown and names nobody. Returns whether that changed anything.
 *
 * Each text node is resolved alone: the cleaned tree holds one for each line
 * of text between other nodes, and no token is on two lines.
 */
function resolveMentions(node: Nodes, keep: Keep): boolean {
  switch (node.type) {
    case 'text': {
      const value = resolveTokens(node.value, keep);
      const changed = value !== node.value;
      node.value = value;

      return changed;
    }

    case 'definition': {
      return resolveTitle(node);
    }

    case 'link': {
      const titled = resolveTitle(node);
      const resolved = resolveChildren(node, keep);

      // Text that has become its own address, as `@ab` is of `mailto:@ab`, would be written `<@ab>`.
      node.children = outOfBrackets(node.url, node.children);

      return titled || resolved;
    }

    default: {
      return 'children' in node && resolveChildren(node, keep);
    }
  }
}

function resolveChildren(parent: Parents, keep: Keep): boolean {
  let changed = false;
  for (const child of parent.children) {
    changed = resolveMentions(child, keep) || changed;
  }

  return changed;
}

function resolveTitle(node: Definition | Link): boolean {
  const title = node.title ? resolveTokens(node.title, nobody) : node.title;
  const changed = title !== node.title;
  node.title = title;

  return changed;
}

/**
 * Writes `%3C` for the `<` of anything in a link's address that would be
 * written as a mention is stored, in place. Returns whether that changed any
 * address. An address isn't shown and has to lead where it did: `%3C` is how
 * a browser sends the `<` of an address, and how an email address is to
 * spell one.
 */
function encodeAddresses(tree: Root): boolean {
  let changed = false;

  visit(tree, (node) => {
    if (node.type === 'link' || node.type === 'definition') {
      const url = encodeAddress(node.url);
      changed ||= url !== node.url;
      node.url = url;
    }
  });

  return changed;
}

/**
 * An address with a space or a control character in it is written between
 * `<` and `>`, and that `>` would end what the address ends with.
 */
function encodeAddress(url: string): string {
  const encoded = url.replace(STORED_START, '%3C');
  const isWrittenInBrackets = Array.from(encoded).some((character) => character <= ' ' || character === '\u007F');

  return isWrittenInBrackets ? encoded.replace(START_AT_END, '%3C') : encoded;
}

/**
 * Text with each token in it resolved: a mention that `keep` keeps as
 * `<@id>`, and any other as `@label` or `@id`. A label goes without the
 * spaces at its ends, which at the end of a line could only be written as
 * character references, and one of only spaces counts as no label. What
 * that leaves is read again, innermost first, as `<<@a|b>>` leaves `<@b>`.
 * Text that isn't a token stays as it is, a `<` that starts as one does
 * included.
 *
 * The text is read once, with each `<` kept open until a `>` shows whether
 * it starts a token. Reading it over after each token taken out instead
 * would take time in the square of how deep tokens nest.
 */
function resolveTokens(text: string, keep: Keep): string {
  if (!text.includes('<@')) {
    return text;
  }

  const written: string[] = [];
  const open: Opening[] = [];
  let addressed = false;

  // What's before the text stands for its start, where an address can start.
  let before = ' ';

  const put = (piece: string): void => {
    written.push(piece);

    // An address can start in a label and go on after the token it was in, so over two pieces.
    const read = before + piece;
    const end = Math.max(...ADDRESS_ENDS.map((character) => read.lastIndexOf(character)));
    addressed = (end < 0 && addressed) || ADDRESS_START.test(read.slice(Math.max(end, 0)));
    before = read.slice(-ADDRESS_START_LENGTH);
  };

  /** Ends the innermost opening as a token, if it is one. A `>` that stays is inside no token, so the rest end. */
  const close = (): void => {
    const opening = open.pop();
    const token = opening ? TOKEN_BODY.exec(written.slice(opening.at + 1).join('')) : null;

    if (!opening || !token) {
      open.length = 0;
      put('>');
      return;
    }

    const [, id, label] = token;
    written.length = opening.at;
    ({ addressed, before } = opening);

    // Read back, a mention straight after a bare address would be the rest of the address.
    put(keep(id) && !addressed ? `<@${id}>` : `@${label?.trim() || id}`);
  };

  let from = 0;
  for (const { 0: mark, index } of text.matchAll(MARK)) {
    if (index > from) {
      put(text.slice(from, index));
    }

    from = index + 1;

    if (mark === '>') {
      close();
    } else {
      open.push({ addressed, at: written.length, before });
      put(mark);
    }
  }

  if (from < text.length) {
    put(text.slice(from));
  }

  return written.join('');
}

/**
 * A tree as the Markdown to store, or null when what it writes can't be
 * stored: it takes too long to write or to read back, or it reads back as
 * holding what a chat message may not, or as naming other users than the
 * tree does. It checks what `writeSanitized` checks, but parses what it
 * writes once, for those checks and a chat message's both.
 */
function write(tree: Root, keep: Keep): string | null {
  // Its tokens are resolved, so those left are the mentions kept.
  const kept = namedIn(tree);

  return withinStack(() => {
    if (isTooCostlyToWrite(tree)) {
      return null;
    }

    const markdown = serializeMarkdown(tree);

    return !isTooCostlyToParse(markdown) && readsAsChat(markdown, keep, kept) ? markdown : null;
  });
}

/**
 * Whether Markdown, no more than is parsed, reads as a chat message that
 * names the users in `kept` and nobody else: by pattern, as a read finds
 * them, and as the message it would be if it were sent again, cleaned and
 * with no token left to resolve.
 */
function readsAsChat(markdown: string, keep: Keep, kept: readonly string[]): boolean {
  const tree = parseMarkdown(markdown);
  const spelled = storedOutsideCode(markdown, codeIn(tree));

  if (holdsUnsafe(tree) || !holdsOnlyChat(tree) || !areSameIds(spelled, kept)) {
    return false;
  }

  // Cleaning can bring text together: a link inside a link becomes its text, for one.
  cleanChatTree(tree);

  return !resolveMentions(tree, keep) && areSameIds(namedIn(tree), kept);
}

/** Whether two lists name the same users as often as each other, in whatever order. */
function areSameMentions(ids: readonly string[], others: readonly string[]): boolean {
  const sorted = (list: readonly string[]): string => JSON.stringify([...list].sort());

  return ids.length === others.length && sorted(ids) === sorted(others);
}

/** Whether two lists name the same users, however often and in whatever order. */
function areSameIds(ids: readonly string[], others: readonly string[]): boolean {
  const distinct = new Set(ids);

  return distinct.size === new Set(others).size && others.every((id) => distinct.has(id));
}

/**
 * Where the code of a tree stands in the text it was read from, in order.
 * After a byte order mark, which the parser leaves out, each place is one
 * short. That moves no mention into code or out of it, as only a `<@` that
 * stood across where code starts or ends could be: code starts with a
 * backtick, a fence or an indent, and ends with a backtick, a fence or a
 * line's end.
 */
function codeIn(tree: Root): Span[] {
  const spans: Span[] = [];

  visit(tree, (node) => {
    const { end, start } = node.position ?? {};
    const isCode = node.type === 'code' || node.type === 'inlineCode';

    if (isCode && start?.offset !== undefined && end?.offset !== undefined) {
      spans.push({ end: end.offset, start: start.offset });
    }
  });

  return spans;
}

/** The ids of the mentions that Markdown spells as they're stored, outside its code. */
function storedOutsideCode(markdown: string, code: readonly Span[]): string[] {
  const ids: string[] = [];
  let next = 0;

  for (const { 1: id, index } of markdown.matchAll(STORED)) {
    while (next < code.length && code[next].end <= index) {
      next++;
    }

    if (next === code.length || code[next].start > index) {
      ids.push(id);
    }
  }

  return ids;
}
