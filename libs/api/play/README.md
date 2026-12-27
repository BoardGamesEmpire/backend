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

## Tests

`npm run nx -- run play:test`. How plays are stored is held by `apps/api-e2e/src/database/play-schema.spec.ts` and `play-results.spec.ts`.
