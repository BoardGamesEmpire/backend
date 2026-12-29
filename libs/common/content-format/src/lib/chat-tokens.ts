/** A user's id, as a token holds it. */
export const ID = '[A-Za-z0-9]{1,64}';

/** The name a token gives its user, which is what's left of a token that isn't kept. */
const LABEL = String.raw`[^<>|\r\n]{1,100}`;

/** A token as it's sent: `<@id>`, or `<@id|label>`. */
export const TOKEN = new RegExp(String.raw`<@(${ID})(?:\|${LABEL})?>`, 'g');

/** What a token holds between its `<` and its `>`. */
const TOKEN_BODY = new RegExp(String.raw`^@(${ID})(?:\|(${LABEL}))?$`);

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

/** Whether a mention of the user with this id is kept. */
export type Keep = (id: string) => boolean;

export const nobody: Keep = () => false;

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
export function resolveTokens(text: string, keep: Keep): string {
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
