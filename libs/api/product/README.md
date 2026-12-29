# product

Products (#1571): what a user can own that is neither a game nor an edition of one, such as an RPG book, a dice tower or a deck of cards. This lib holds the product routes and the functions that write products. It imports no other `libs/api` feature lib, so the game, the game import and the game collection can each import it.

## The routes

- `GET /products/:id` reads a product with its links to games and its versions.
- `POST /products` makes a product of the caller's own. It needs a `clientRequestId` (ADR 0002).
- `PATCH` and `DELETE /products/:id` edit and delete it. A delete is by tombstone and takes the versions with it, and the entries and copies that name the product are kept.
- `PUT` and `DELETE /products/:id/games/:gameId` link it to a game and unlink it. A new link needs a game the caller can read.

A write answers the product without the product read rule, since the caller just wrote it. Its games and versions keep their read rules. No route makes a version.

## The writes

`product-writes.ts` holds the rules a database row can't prove on its own:

- A product made with no platform named is on Tabletop; null means none.
- A product with a Plays link has a platform, so clearing it while the link stands is refused.
- A product has one link to a game, and only a live game can be linked.
- Versions are one deep, and have no links of their own.
- Deleting a product deletes its versions with it, by their tombstones.
- A version's reach, creator and kind are copied from its product, and reach and kind change with it in the same transaction. Its platform and game type stay null and are read from the product.

Each function runs in the caller's transaction, under READ COMMITTED. Rows are locked in one order, which any other write to a product follows too: the users it refers to, then the product, then the games it links, then its links or versions. Users come first so a write can't deadlock with an account deletion. Every write to an existing product takes its row lock, so two writes to a product take turns. **None of them checks a permission**: whoever calls one has already decided the actor may. `description` is stored as given, so a caller sanitizes it first.

The routes call them, adding the permission, the game read check, the sanitizing and the keyed create. The import (#1576) calls them next.

## Running unit tests

Run `npm run nx test product` to execute the unit tests via [Jest](https://jestjs.io).
