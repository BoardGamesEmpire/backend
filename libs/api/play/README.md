# play

`@bge/play` holds the rules for reading a play's result. It has no routes yet: #478 adds them here.

A play's result belongs to its **sides**, and a game paused and finished another day is one play with several **sittings**. `docs/adr/0011-results-belong-to-a-side.md` says why, and `GLOSSARY.md` defines the terms. The models are in `prisma/models/play/`.

## What it does

- **`defaultSides`** gives a play sent without sides one for each person who played. A game master and a spectator are on no side.
- **`resolveSideOutcomes`** gives each side's outcome, and says whether someone stated it.
- **`resolvePlayerOutcome`** gives one player's outcome.
- **`playDuration`** totals the recorded lengths of a play's sittings, in minutes.

## How an outcome is read

1. A player's own outcome, if they were given one.
2. Their side's stated outcome.
3. One worked out from placements: sides in first place won, and the rest lost. It applies only to a completed play with two or more sides, a side in first place, and no stated outcome for any side. A side with nobody on it doesn't count.
4. Otherwise `NotRecorded`. The database stores null, and the API names it.

An outcome that is worked out is never stored, so correcting a placement corrects the winner. The scores never decide one, because the lowest score wins some games.

## Who can see and edit a play

`GLOSSARY.md` defines the **play audience** and the **editing level**. The rules are permission conditions in `libs/database/src/lib/catalog/permission.catalog.ts`, under Plays (#2008). Code that checks a play has to do five things:

- **Name the field an update changes.** Editing the shared record and choosing who can edit and see the play are separate permissions, each bound to its columns. A check that names no field passes on either.
- **Load the whole row, with what the conditions read:** `editors`, `household`, `players` with each user's friendships, `sittings` with their occurrences, and `currentSitting` with its occurrence and that occurrence's event. A test for null passes on a column that wasn't loaded.
- **Answer the two middle reaches with a query.** Friends of friends and the extended network need more friendships than a loaded play carries.
- **Give a new play its first sitting before asking.** `create:play:own` asks for a sitting at no event, and refuses a play with none.
- **Ask about an event and a household separately.** Any one of the create permissions is enough for a check, so a play that names both passes when either allows it. Ask once for the play with its sitting and no household, and once with its household and no sitting.

No permission changes `householdId`, `recordedById` or `currentSittingId` yet, because they decide whose rules a play follows.

A play can move from one event to another, or from someone's house to an event. The hosts and organizers of the event it is at now edit it. They choose who else can edit and see it only when it was never played anywhere else, or whoever recorded it is gone. Otherwise the recorder keeps that choice, so moving a play to an event doesn't hand its access to that event's hosts.

Deleting a household or an event keeps its row, so a play still names it. A play whose household was deleted counts as in none, until the household is restored, for who edits it and who chooses its access once its recorder is gone. A play whose event was deleted counts as at none, though that event's own roles still reach it. Neither lets whoever recorded a play delete it.

## Tests

`npm run nx -- run play:test`. How plays are stored is held by `apps/api-e2e/src/database/play-schema.spec.ts` and `play-results.spec.ts`. Who can see and edit one is held by `apps/api-e2e/src/permissions/play-access.spec.ts`, against a real database, and by `libs/common/permissions/src/lib/play-conditions.spec.ts`.
