# @bge/content-format

The server stores every game description as Markdown, and sends each game search result's summary as Markdown too: CommonMark with GitHub's extensions. A client renders it with one Markdown renderer, with raw HTML turned off (#709, #714).

- `convertToMarkdown(text, format)` converts a DataGateway's free text from the content format it declared: plain text, HTML, BBCode or Markdown. Text from a DataGateway that declared no format, or one the server doesn't know, is read as plain text. Import uses it for game and DLC descriptions, and game search for each result's summary.
- `sanitizeMarkdown(markdown)` strips raw HTML, and reduces a link or image whose address isn't http, https or mailto to its text. Converted text is sanitized the same way, and the game create and update paths run typed-in descriptions through it. What either writes is read back and checked, and when it doesn't hold to this, the text is kept as plain text instead. A bare address isn't checked, as Markdown links it however it's escaped: `http://example.com:99999` is one a link may not have, and it still shows as written.

The coordinator's `FetchGame` still relays a DataGateway's game as it sent it, since import converts what it stores.

## How each format converts

- **Plain text** is escaped, so nothing in it reads as Markdown syntax. A blank line starts a paragraph, and a single newline becomes a hard break. A bare web or email address still becomes a link, as Markdown makes it however it's escaped.
- **HTML** is parsed as a browser would, then converted element by element. HTML that would take too long to convert is read as plain text instead (see Cost). Scripts and styles are dropped, and elements with no Markdown equivalent leave their text. A protocol-relative address, such as `//cdn.example/box.png`, is read as https.
- **BBCode** converts `b`, `i`, `u` (as emphasis), `s`, `url`, `quote`, `code`, `list` and `*`. Any other tag is reduced to its text, and a tag counts only when it's closed. An address without a scheme, such as `[url=www.example.com]`, is read as https, and one may hold brackets in pairs. Tags nested more than 32 deep are only text, formatting inside the same formatting is its text, and a quote or list inside emphasis is its text on lines of its own.
- **Markdown** is only sanitized. Markdown with nothing to remove is kept exactly as sent. A block of raw HTML in it keeps its text, converted as HTML is, as a paragraph of its own.

Text that fails to convert, such as markup nested thousands deep, is read as plain text instead, so converting never fails an import or a search.

## Cost

Converting HTML, BBCode or Markdown takes time that grows faster than its length, and it runs inside a request, an import or a search stream. So these are kept as plain text:

- Markup longer than 20,000 characters.
- Markdown with more than 2,000 runs of an emphasis marker (`*`, `_` or `~`). A run counts once for every two markers in it, unless it has a space or a line end on both sides. Underscores inside a word aren't counted, as they start and end nothing.
- Markdown whose closing brackets (`]`) count for more than 1,000,000. Each counts the punctuation and line ends before it, itself included, back to the last opening bracket: 1,413 in a row come to that. They're counted through lines with no blank line between, which is as far as a paragraph can run, and from the start again at a heading, at a list item's bullet and after a fence of code. A numbered item, a quote and a table's rows are counted on through. What's in a fence isn't counted where the fence is certain to be one: it starts its line, at the text's start or after a blank line or another such fence, and the text has no `<pre>`, script, style, text area, comment, instruction or declaration, nor a fence anywhere else before it. A closing bracket counts in code too, but not after a backslash. An opening bracket counts as one unless its word has `http://`, `https://` or `www.` before it, it stands between backticks that pair up on its line, or there has come since the count started a `<` other than a plain tag's, or a backtick with no partner on its line. Backticks are taken to pair up only within what may be a table's cell, with no backslash before them, and until a line has what may take one for its own: a link's address or title unless its `](` is closed at once, a reference's label or a footnote's with one in it, a definition, or a bare web address with one in it.
- Markdown where reading on from each `](` comes to more than 1,000,000 characters. After one the parser reads a link's address and title, and a title in parentheses runs to the next `)`. So each `](` counts the characters from it to the next `)` that no backslash escapes, or to a blank line.
- Markdown whose containers (quotes, list items and footnote definitions) could nest more than 32 deep, or number more than 2,000, or that has more than 2,000 lines from the first of them. Markers and indentation are counted without parsing. A quote counts once for each line it's marked on, and a row of `- - -` that is a thematic break isn't counted.
- HTML, whether it's a description's format or a block of raw HTML in Markdown, that nests too deep: more than 24 quotes, lists and list items, 6 links, media and strikethroughs, or 64 elements of any kind. So is HTML with more than 64 nodes in a row that show nothing, with no text or block between them; with too much to join in formatting side by side, such as more than 200 bold phrases that each hold a line break; or with a table that would come to more than 400 cells, and more than 24 for each row and cell in it, once every row is as long as the longest. And so is HTML whose fields would take more than 20,000 characters from lists of options (`<datalist>`): a field that names a list counts for the longest option of any list, and one that takes several for every option there is.
- HTML or BBCode, or Markdown with something to remove, that would take too long to write out: with blocks more than three deep in phrasing, such as a list in a heading, or with too much phrasing. That's more than about 13,000 pieces of it in all, 3,800 in one link, or 2,200 marks of punctuation in a link or an image's alt text, or too much that's tangled: phrases that are emphasized, strong or struck through inside the same formatting, or four and more that touch or nest. Beside those, any that touch or nest count. Phrases with text between them don't touch, so a paragraph may hold any number of them. `cost.ts` says how each is counted.
- HTML or BBCode, or Markdown with something to remove, that would come out longer than 20,000 characters.

What's written is held to the same bounds before it's read back. A closing bracket in text is written with a backslash, so text costs nothing to read back for the brackets in it. Plain text of up to 10,000 characters with no NUL character in it is always written within these bounds, and longer text is unless it's written with more than 20,000 characters.

Plain text has no bound. It converts in time in proportion to its length, about 3 µs a character at worst, so 0.8 s for 256 KB of one-letter lines. The serializer's own text handler searched for each node among its siblings, which made that 8 s, so `serializeMarkdown` passes it one that doesn't.

Typed-in descriptions are capped at 20,000 characters too, so none is too long to convert (`GAME_DESCRIPTION_MAX_LENGTH` in `@bge/game`). The game service holds a new or changed description to the cap, and leaves one the game already has as it is, however long.

## ESM

The parsers and serializers are the unified packages (micromark, mdast and hast), which are pure ESM. Jest transforms them through `UNIFIED_ESM_PACKAGES` in the root `jest.preset.js`. The apps `require()` them at runtime, which Node 24 supports.
