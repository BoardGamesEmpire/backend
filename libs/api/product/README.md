# product

Products (#1571): what a user can own that is neither a game nor an edition of one, such as an RPG book, a dice tower or a deck of cards. This lib holds `GET /products/:id` and the functions that write products. It imports no other `libs/api` feature lib, so the game, the game import and the game collection can each import it.

## The writes

`product-writes.ts` holds the rules a database row can't prove on its own:

- A product made with no platform named is on Tabletop; null means none.
- A product with a Plays link has a platform, so clearing it while the link stands is refused.
- A product has one link to a game, and only a live game can be linked.
- Versions are one deep, and have no links of their own.
- A version's reach, creator and kind are copied from its product, and reach and kind change with it in the same transaction. Its platform and game type stay null and are read from the product.

Each function runs in the caller's transaction, under READ COMMITTED. Rows are locked in one order, which any other write to a product follows too: the users it refers to, then the product, then the games it links, then its links or versions. Users come first so a write can't deadlock with an account deletion. Every write to an existing product takes its row lock, so two writes to a product take turns. **None of them checks a permission**: whoever calls one has already decided the actor may. `description` is stored as given, so a caller sanitizes it first.

No route or job calls them yet. The import (#1576) and the write routes (#1577) call them next.

## Running unit tests

Run `npm run nx test product` to execute the unit tests via [Jest](https://jestjs.io).
