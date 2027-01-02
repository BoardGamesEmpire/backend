# @bge/content-format

The server stores every game description as Markdown, and sends each game search result's summary as Markdown too: CommonMark with GitHub's extensions. A client renders it with one Markdown renderer, with raw HTML turned off (#709, #714).

- `convertToMarkdown(text, format)` converts a DataGateway's free text from the content format it declared: plain text, HTML, BBCode or Markdown. Text from a DataGateway that declared no format, or one the server doesn't know, is read as plain text. Import uses it for game and DLC descriptions, and game search for each result's summary.
- `sanitizeMarkdown(markdown)` strips raw HTML, and reduces a link or image whose address isn't http, https or mailto to its text. Converted text is sanitized the same way, and the game create and update paths run typed-in descriptions through it. What either writes is read back and checked, and when it doesn't hold to this, the text is kept as plain text instead. A bare address isn't checked, as Markdown links it however it's escaped: `http://example.com:99999` is one a link may not have, and it still shows as written.

The coordinator's `FetchGame` still relays a DataGateway's game as it sent it, since import converts what it stores.

## How each format converts

- **Plain text** is escaped, so nothing in it reads as Markdown syntax. A blank line starts a paragraph, and a single newline becomes a hard break. A bare web or email address still becomes a link, as Markdown makes it however it's escaped.
- **HTML** is parsed as a browser would, then converted element by element. HTML that would take too long to convert is read as plain text instead (see Cost). Scripts and styles are dropped, and elements with no Markdown equivalent leave their text. A protocol-relative address, such as `//cdn.example/box.png`, is read as https.
- **BBCode** converts `b`, `i`, `u` (as emphasis), `s` and `strike`, `url`, `quote`, `code`, `list`, `olist` (numbered) and `*`, `p`, `h1` to `h3` (each heading on one line), `hr` and `table` with `tr`, `th` and `td`. Any other tag, such as `spoiler`, is reduced to its text, and a tag counts only when it's closed. A tag may have named attributes, as `[img src="…" width="600"]` does, after a value of its own too: `[img=a.png alt="Map"]`. `noparse` shows what it holds as written. An image is dropped, and its alt text is kept where it has any. A link around only an image shows its address, or nothing where a link may not have that address. A table's first row is its heading row when every cell of it is a `th`, and otherwise an empty one is added, so a screen reader announces no data as headings. Text in a table outside its cells goes before it. Formatting around a row or cell goes inside each cell, and a row or cell in no table leaves what it holds, lists and headings included. A table too uneven to write out, by HTML's bound (see Cost), has the whole text read as plain text. An address without a scheme, such as `[url=www.example.com]`, is read as https, and one may hold brackets in pairs. Tags nested more than 32 deep are only text, formatting inside the same formatting is its text, and a block inside emphasis, such as a list or a table, is its text on lines of its own.
- **Markdown** is only sanitized. Markdown with nothing to remove is kept exactly as sent. A block of raw HTML in it keeps its text, converted as HTML is, as a paragraph of its own.

Text that fails to convert, such as markup nested thousands deep, is read as plain text instead, so converting never fails an import or a search.

## Chat messages

An event chat's messages are Markdown too, held to less than a description: bold, italics, strikethrough, links, line breaks, inline and block code, and lists and quotes nested at most 4 deep (#1545). That's what a message needs, and a screen reader still gets its lists, quotes and code. Everything else is reduced to its text: a heading becomes a paragraph, a table a paragraph for each row, and a task list's boxes go. An image leaves its alt text, since showing one would tell whoever sent it who read the message, and when.

Raw HTML is stripped, as from a description, so a tag goes and the text around it stays: `<sigh>` alone renders as nothing, and `List<String>` as `List`; write `\<` to keep one. A link definition no link or image refers to, such as `[1]: Catan` on a line of its own, is kept as the text it was typed as, and so is a message of markers alone, such as `4.`, `-` or `---`, which as Markdown would show nothing.

A message names a user with a token: `<@id>`, or `<@id|label>` to say what to show where the user can't be named.

`prepareChatMarkdown(markdown)` reads a message once. Its `mentionIds` are the users the text names, so the caller can look up who of them can read the chat. Its `render(readers)` gives the `body` to store, with a mention of a reader as `<@id>`, without its label, and any other token as text: `@label`, or `@id`. With it come the `mentionIds` the body keeps, in the order it names them, to store beside it. A message that shows nothing renders as an empty `body`.

For a client that writes tokens:

- An id is 1 to 64 letters (`A` to `Z`, `a` to `z`) and digits.
- A label is 1 to 100 UTF-16 code units, none of them `<`, `>`, `|` or a line end, not even as a character reference. It's counted once Markdown is read, so `\*` counts as one.
- A token is read in the text a message shows, so a label holding Markdown, as in `<@ana|*Star*>`, isn't a token: it stays as written, and names nobody. Escape Markdown punctuation in a label, as in `<@ana|\*Star\*>`.
- A label holding a web or email address can't be escaped, since Markdown makes a link of one however it's escaped, so it too leaves the token as written. Send no label for a name that holds one.
- A label is written as plain text whatever it holds, without the spaces at its ends, and one of only spaces counts as no label: the id is shown instead.

Only text names users. A token in code stays as it is, and one in a link's title or a Markdown image's alt text becomes text. An image in a block of raw HTML is read as the block's text, so a token in its `alt` can name a user. Text that only starts as a token does, such as `<@ab` with no `>`, stays as written.

A mention isn't kept straight after text that, written out, reads as a bare web address running on into it. Typed as Markdown, a bare address ends at the `<`, so `see https://x.com/a<@ana>` keeps its mention. Text from elsewhere can run on: a block of HTML's, a link definition's kept as text, a message's read as plain text, or a label or a stripped tag that completes an address, as in `w<b></b>ww.x.com<@ana>`.

A message with nothing to change is stored exactly as sent. Any other is written out again and read back, and kept as plain text, with no mention in it, when it doesn't read back as what a message may hold, or stored as nothing when even that is over the bounds. The bounds under Cost hold here too: a message over them is read as plain text, which can still name users, and one that would be written over them is kept as plain text.

## Cost

Converting HTML, BBCode or Markdown takes time that grows faster than its length, and it runs inside a request, an import or a search stream. So these are kept as plain text:

- Markup longer than 20,000 characters.
- Markdown with more than 2,000 runs of an emphasis marker (`*`, `_` or `~`). A run counts once for every two markers in it, unless it has a space or a line end on both sides. Underscores inside a word aren't counted, as they start and end nothing.
- Markdown whose closing brackets (`]`) count for more than 1,000,000. Each counts the punctuation and line ends before it, itself included, back to the last opening bracket: 1,413 in a row come to that. They're counted through lines with no blank line between, which is as far as a paragraph can run, and from the start again at a heading, at a list item's bullet and after a fence of code. A numbered item, a quote and a table's rows are counted on through. What's in a fence isn't counted where the fence is certain to be one: it starts its line, at the text's start or after a blank line or another such fence, and the text has no `<pre>`, script, style, text area, comment, instruction or declaration, nor a fence anywhere else before it. A closing bracket counts in code too, but not after a backslash. An opening bracket counts as one unless its word has `http://`, `https://` or `www.` before it, it stands between backticks that pair up on its line, or there has come since the count started a `<` other than a plain tag's, or a backtick with no partner on its line. Backticks are taken to pair up only within what may be a table's cell, with no backslash before them, and until a line has what may take one for its own: a link's address or title unless its `](` is closed at once, a reference's label or a footnote's with one in it, a definition, or a bare web address with one in it.
- Markdown where reading on from each `](` comes to more than 1,000,000 characters. After one the parser reads a link's address and title, and a title in parentheses runs to the next `)`. So each `](` counts the characters from it to the next `)` that no backslash escapes, or to a blank line.
- Markdown whose containers (quotes, list items and footnote definitions) could nest more than 32 deep, or number more than 2,000, or that has more than 2,000 lines from the first of them. Markers and indentation are counted without parsing. A quote counts once for each line it's marked on, and a row of `- - -` that is a thematic break isn't counted. Nor is what's in a fence of code certain to be one, as for closing brackets, or a line ending at the text's end.
- HTML, whether it's a description's format or a block of raw HTML in Markdown, that nests too deep: more than 24 quotes, lists and list items, 6 links, media and strikethroughs, or 64 elements of any kind. So is HTML with more than 64 nodes in a row that show nothing, with no text or block between them; with too much to join in formatting side by side, such as more than 200 bold phrases that each hold a line break; or with a table that would come to more than 400 cells, and more than 24 for each row and cell in it, once every row is as long as the longest. And so is HTML whose fields would take more than 20,000 characters from lists of options (`<datalist>`): a field that names a list counts for the longest option of any list, and one that takes several for every option there is, unless it has a value or placeholder of its own, which it shows instead.
- HTML or BBCode, or Markdown with something to remove, that would take too long to write out: with blocks more than three deep in phrasing, such as a list in a heading, or with too much phrasing. That's more than about 13,000 pieces of it in all, 3,800 in one link, or 2,200 marks of punctuation in a link or an image's alt text, or too much that's tangled: phrases that are emphasized, strong or struck through inside the same formatting, or four and more that touch or nest. Beside those, any that touch or nest count. Phrases with text between them don't touch, so a paragraph may hold any number of them. `cost.ts` says how each is counted.
- HTML or BBCode, or Markdown with something to remove, that would come out longer than 20,000 characters.

What's written is held to the same bounds before it's read back. A closing bracket in text is written with a backslash, so text costs nothing to read back for the brackets in it. Plain text of up to 10,000 characters with no NUL character in it is always written within these bounds, and longer text is unless it's written with more than 20,000 characters.

Plain text has no bound. It converts in time in proportion to its length, about 3 µs a character at worst, so 0.8 s for 256 KB of one-letter lines. The serializer's own text handler searched for each node among its siblings, which made that 8 s, so `serializeMarkdown` passes it one that doesn't.

Typed-in descriptions are capped at 20,000 characters too, so none is too long to convert (`GAME_DESCRIPTION_MAX_LENGTH` in `@bge/game`). The game service holds a new or changed description to the cap, and leaves one the game already has as it is, however long.

## ESM

The parsers and serializers are the unified packages (micromark, mdast and hast), which are pure ESM. Jest transforms them through `UNIFIED_ESM_PACKAGES` in the root `jest.preset.js`. The apps `require()` them at runtime, which Node 24 supports.
