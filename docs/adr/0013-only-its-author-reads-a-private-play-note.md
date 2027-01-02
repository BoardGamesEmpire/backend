# Only its author reads a private play note

A private play note is its author's alone. Nobody else reads, edits or deletes one, and that includes the Owner, Admins and Moderators together, the elevated users. A note its author shared is different: whoever the sharing reaches reads it, and so do the elevated users, who can also remove it.

A note is what one person writes about a play for themselves, such as how they got stuck in a campaign, or what they think of an opponent's strategy. Everywhere else, an elevated user can read what the server holds: the Owner holds `manage:all`, and Admins and Moderators hold `read:public_content`, a read on every subject (`libs/database/src/lib/catalog/role-permission.catalog.ts`). Event chat was the first exception (ADR 0009), and a private note is the second, for the same priority: users control their own data (`AGENTS.md`). Without a record, a later review could "fix" it as an inconsistency. The decision was made in #2011.

- **The ability factory denies it.** `denyOthersPrivatePlayNotes` (`libs/common/permissions/src/lib/ability.factory.ts`) denies every action on a note that someone else wrote and that isn't shared now. `createForUser` calls it last, after the roles and the direct permissions, because CASL lets a later rule win. So no role's reach and no direct permission opens one.
- **Nobody writes or edits a note for its author, shared or not.** `denyWritingOthersPlayNotes`, beside it, denies creating a note in someone else's name and every update to one they wrote. Without it the Owner's `manage:all` could rewrite a shared note under its author's name, or change who it is shared with.
- **It asks whether the note is shared now, and not only what its sharing says.** Deleting a play keeps the notes on it, and deleting a side keeps the notes shared with it, each with its `sharing` as it was. No permission that asks about the play or the side matches such a note, but an elevated user's read asks about neither. So the denial does: a note whose play is gone is private, and so is one shared with a side that is gone. `sharingOf` (`libs/api/play/src/lib/play-notes.ts`) answers the same for a loaded note.
- **An unknown sharing level is private.** The denial lists the levels that are shared (`SHARED_PLAY_NOTE_LEVELS`, `libs/database/src/lib/catalog/play-note-sharing.ts`) and refuses the rest. A level added later stays closed until someone lists it, and a note loaded without its level is refused.
- **An API key reaches its owner's own notes and nobody else's,** shared or not. A person can take their notes out of the server with a key. `createForApiKey` denies the rest, and `firstGrantableContext` (`libs/common/permissions/src/lib/api-key/grantable.ts`) offers a key only the note permissions that are bound to their author.
- **A plugin reaches no note,** not even one written by the person who consented. `createForPlugin` denies the whole type, and consent refuses a permission on it wherever it is asked for (`consentRefusal`, `libs/database/src/lib/catalog/plugin-consent-unit-binding.ts`).
- **The system actor keeps `manage:all`.** Jobs act as the system and work on every type, as ADR 0009 says.

## How it differs from event chat

An elevated user who doesn't attend an event reads nothing in its chat. They do read a shared note, because its author showed it to others, and a note shown to others is content a moderator may have to take down. They can remove one and can't edit it. And a key reaches its owner's own notes, while no key reaches a chat, its owner's own messages included.

## Considered options

- **Adding the type to `ATTENDANCE_ONLY_RESOURCE_TYPES`.** One line, and every guard that reads the list would cover it. But it denies the whole type, so the elevated users couldn't read or remove a shared note, and a key couldn't reach its owner's own. Rejected.
- **A denial in the permission catalog.** A catalog entry can't express one, as ADR 0009 explains. Were it possible, the Owner could edit it (#772), and a rule that protects people from the Owner can't be the Owner's to change. Rejected.
- **Checking in the routes.** Each route would have to remember, and so would every query written later. Rejected as the guard. The routes (#2123) still ask the ability, which carries this denial into the query.

## Consequences

- An elevated user can't look into a report about a private note, nor about one that was shared and then made private, though others read it while it was shared.
- A note keeps its game from being deleted, even once its play is gone, and no elevated user can see which note it is. They hear `GAME_IN_USE`, which names the kinds of record that can keep a game and not the one that does.
- The protection is the server's rules, not secrecy from whoever runs the database. Notes are stored as plain rows, and the operator who controls the database can read them there.
- It rests on impersonation staying blocked (#408). Whoever unblocks it decides again whether an admin acting as someone reads their notes.
- Notes are read through a query of their own and never through a play's `include`, where a deny-all is dropped (`docs/agents/gotchas.md`).
- The Owner and Moderator entries in `GLOSSARY.md` name both exceptions.
