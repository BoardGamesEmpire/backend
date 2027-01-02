# play

`@bge/play` holds the rules for reading a play's result. It has no routes yet: #478 adds them here.

A play's result belongs to its **sides**, and a game paused and finished another day is one play with several **sittings**. `docs/adr/0011-results-belong-to-a-side.md` says why, and `GLOSSARY.md` defines the terms. The models are in `prisma/models/play/`.

## What it does

- **`defaultSides`** gives a play sent without sides one for each person who played. A game master and a spectator are on no side.
- **`resolveSideOutcomes`** gives each side's outcome, and says whether someone stated it.
- **`resolvePlayerOutcome`** gives one player's outcome.
- **`playDuration`** totals the recorded lengths of a play's sittings, in minutes.
- **`scoreTotals`** totals each side's score parts, and says whether the total is the side's final score.
- **`sharingOf`** says who a play note is shared with now.
- **`makeNotesPrivate`** makes someone's notes private when they are taken off a play.
- **`sharingChangeWhere`** gives the `where` of a write that changes who a note is shared with.

## How an outcome is read

1. A player's own outcome, if they were given one.
2. Their side's stated outcome.
3. One worked out from placements: sides in first place won, and the rest lost. It applies only to a completed play with two or more sides, a side in first place, and no stated outcome for any side. A side with nobody on it doesn't count.
4. Otherwise `NotRecorded`. The database stores null, and the API names it.

An outcome that is worked out is never stored, so correcting a placement corrects the winner. The scores never decide one, because the lowest score wins some games.

## Scores by round and category

A side's score can be recorded in **score parts**: what it scored in a **round**, for a **score category**, through one player, or several of these at once (#2009). A time, in seconds, is recorded the same way. The models are `PlayRound`, `PlayRoundResult`, `PlayScoreCategory` and `PlayScorePart`.

- **Each part counts once.** `scoreTotals` adds up every part of a side, whatever it names, and totals scores and times apart. A play recorded both by round and by category is counted twice, and that shows as a total that doesn't agree. It is answered, never refused.
- **Whether the total agrees has three answers:** yes, no, or null when the side has no score parts or no final score. Scores can have fractions, so both are rounded first, to six decimals, or fewer for a score of 100 million or more.
- **A part keeps its side when its player moves.** A part always belongs to a side and may also name the player who scored it. A player who changes sides leaves what they scored with the side it was scored for, so a part can name a player who is now on another side.
- **There is one value for each side, player, round, category and measure.** Merging two sides can put two parts in one cell, which the database refuses, so whoever writes the merge adds them together.
- **A side with parts or round results can't be deleted.** Move them first, as with its players. Deleting a round, a category or a player deletes its parts, and deleting the play deletes everything.
- **A round's result never decides the play.** Each side can be recorded as having won, lost or drawn a round, because the lowest score wins some rounds and a score can't say who did. A play's outcome is still read as above.
- **Rounds belong to the play.** A paused play carries on at the next number in its next sitting. A round names the sitting it began in, and that sitting can't be deleted while it does.

Parts, rounds, round results and categories are part of the shared record, with no permission of their own. Check a change to one as an update of its play that names an edit field, as for its players and sides.

## Play log

A play's log is the shared, ordered account of what happened in it (#2010). The model is `PlayLogEntry`.

- **An entry has a kind, text or both.** The two kinds are an elimination and a side change, which a client can translate and show on a timeline. Both name a player, and a side change names a side too.
- **The log never decides a result.** Logging an elimination doesn't set the player's `eliminated`. That stays a fact on the player.
- **Its order is a stored position,** counted from 0, so an entry that was forgotten can go where it happened. Read it by position, then by id. A position isn't unique: to put an entry in the middle, move the later ones up in one update, then write it.
- **A round, side or player named by an entry can't be deleted.** Change or delete the entry first. An entry of text can stop naming it. An entry with a kind has to name a player, and a side change a side, so point it at another one, turn it into text by clearing its kind as well, or delete it. Deleting the play deletes its entries.
- **An entry outlives its author's account.** It keeps its text and loses the author.

Whoever can edit the play writes its log and removes entries from it, as part of the shared record. Staff can delete a play and can't edit one, so Admin and Moderator hold `delete:play_log_entry:moderate` to remove an entry from any play's log.

## Play notes

A play note is what one person writes about a play they are on (#2011). The model is `PlayNote`. It isn't part of the shared record, so the editing level doesn't matter: any registered user on a locked play writes one, whatever their role and whether or not they accepted.

| Level      | Who reads it, besides its author                                                                                                                                |
| ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Private`  | Nobody, the elevated users included. `docs/adr/0012-only-its-author-reads-a-private-play-note.md` says why.                                                     |
| `Side`     | The people on the side it was shared with. Whoever recorded, hosts or looks after the play doesn't unless they are on it, since they may be playing against it. |
| `People`   | Whoever sees the play when it is limited to the people on it.                                                                                                   |
| `Audience` | Everyone who can see the play.                                                                                                                                  |

The elevated users read and remove any shared note. Only its author edits one or changes who it is shared with, and nobody writes one in someone else's name, the Owner included. Whoever controls the play's access removes a note shared with `People` or `Audience`, and so do its household's owners and admins. At an event the play was at, its hosts, organizers and moderators remove an `Audience` note they can read.

The rules are permission conditions, under Play notes in the permission catalog. The routes come with #2123. Code that works with notes has to do these things:

- **Use `sharingOf`, never `sharing` alone.** Deleting a play keeps its notes, and deleting a side keeps the notes shared with it. Each leaves `sharing` as it was, and the note is private from then on.
- **Call `makeNotesPrivate` when taking someone off a play,** in the same transaction. They keep their notes, and can edit and delete them, and can't share one again.
- **Ask `update:play_note:sharing` of the note as it will be,** naming `sharing` and `sideId`. Put `sharingChangeWhere` in the write's `where`, never that permission's conditions: asked of the stored note, they refuse an author whose note was shared with a side they have left, and they couldn't take it back.
- **Look a side up by its play and its id together** before asking about a note shared with it. The permission tests who is on the side and not whose play it is, so a side of another play the author is on passes it, and the write then fails on a foreign key.
- **Lock the author's place on the play before sharing a note, and before taking them off.** Otherwise the two can cross, and leave a note shared by someone who is no longer on the play.
- **Read notes through their own query, never in a play's `include`.** The ability's conditions don't reach an `include`.
- **Load a note to check with its `play`, as below, and its `side` with that side's `players`.**
- **Move the notes when merging two sides.** A note stays with the side it was shared with, even when its author moves to another. Deleting that side makes the note private.

## Play flags

A play flag is what someone on a play says is wrong with what was recorded (#2012). The model is `PlayFlag`. Anyone on the play raises one, in any role, accepted or not, and at every editing level, so a locked play can still be corrected. Someone who can edit the play can raise one too, and a client offers them the edit instead.

- **A flag is open, fixed or dismissed.** Settling it always records when. It records who as well, until that account is deleted. A dismissal can carry a reason, which whoever raised the flag sees.
- **Raising or settling a flag never changes the play.** Whoever fixes the play edits it as usual, and settles the flag beside it.
- **Settling a flag, and reading a play's other flags, are asked of the play:** `update` on the play, naming an edit field, as for its log. No permission on `PlayFlag` allows either, and nobody edits or deletes a flag.
- **Whoever raised a flag goes on reading it,** with what became of it, after they are taken off the play. Nobody else on the play reads it unless they can edit the play.
- **Staff read every flag and settle none,** because Admins and Moderators can't edit a play.
- **A flag outlives the account that raised it,** without a name. Deleting the play deletes its flags.

The routes come with #2123.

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

`npm run nx -- run play:test`. How plays are stored is held by `apps/api-e2e/src/database/play-schema.spec.ts` and `play-results.spec.ts`, their scores by `play-score-schema.spec.ts` and `play-scores.spec.ts`, the log by `play-log-schema.spec.ts`, the notes by `play-note-schema.spec.ts`, and the flags by `play-flag-schema.spec.ts`. Who can see and edit a play is held by `apps/api-e2e/src/permissions/play-access.spec.ts`, against a real database, and by `libs/common/permissions/src/lib/play-conditions.spec.ts`. `play-note-access.spec.ts` and `play-note-conditions.spec.ts`, beside them, hold who reads, writes, shares and removes a note, and `play-flag-access.spec.ts` who raises, reads and settles a flag.
