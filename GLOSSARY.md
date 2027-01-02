# Board Games Empire

The Board Games Empire backend, which serves game data to households and draws that data from external sources.

## Language

### Servers

**Server**:
One running copy of Board Games Empire, with its own users, households and data.
_Avoid_: instance, installation, deployment, site, system, global

**Process role**:
The part of a server a single process runs: api, worker, gateway worker or coordinator.
_Avoid_: role on its own, deployment role, service

**Operational port**:
The api's second port, for an operator's tools: it serves the full health report, the metrics and the API document, which the public port refuses, and answers only its allowed sources, the networks a connection may come from, which the operator lists as CIDR ranges in `OPERATIONAL_SOURCES` (private networks by default).
_Avoid_: admin port, management port, internal port

**Deployment profile**:
A ready-made way to run a whole server: split, with each process role in its own container, or, planned, all-in-one.
_Avoid_: profile on its own (a user's profile), topology, combined deployment

**BGE image**:
The one container image that every process role runs from, with each remote DataGateway shipping as an image of its own.

**Server version**:
The version of Board Games Empire a server runs, fixed when its BGE image is built. Every process role reports the same one, and plugins say which server versions they work with.
_Avoid_: product version (one printing of a product), deployment version, app version

**Core area**:
A core part of the server, such as households, events or friendships, that signed-in server discovery reports as offered or not. The server decides from its own state, and no admin switches one on or off.
_Avoid_: feature, feature flag, module

**Bootstrap**:
The work a process does at start, before it serves anything, such as applying migrations and seeding reference data. Connecting to DataGateways at start is not part of it.
_Avoid_: boot sequence, init

**Database role**:
A login on the database a server keeps its data in, holding only the privileges granted to it. Every process role connects as one.
_Avoid_: role on its own, database user

**Migration credential**:
The database role, and the way to reach it, that bootstrap applies migrations with: the one every process role connects as, unless a server gives its migrations one of their own.
_Avoid_: migration user, admin connection

**Gateway worker**:
The process role that does a server's DataGateway work in the background, such as fetching games to import.
_Avoid_: gateway-fetch, fetcher

**Coordinator**:
The process role that carries live DataGateway traffic for the api, such as searches, fetching one game and starting imports, and that runs every plugin DataGateway, both for that live traffic and for the gateway workers. The api, not the coordinator, keeps the DataGateway records.

**Worker**:
The process role that runs a server's background jobs.
_Avoid_: worker on its own for the gateway worker, any other job consumer, or a plugin's separate-process execution mode

**Job**:
The server's record of one piece of background work, such as an import: who or what started it, how far it has got and how it ended.

**Recurring job**:
A job the server runs again and again on a schedule, as opposed to a one-off job.
_Avoid_: scheduled job (a one-off job can be scheduled too)

**Server release**:
A published build of the server software.
_Avoid_: release on its own (a release belongs to a game's edition)

**Release channel**:
A named track releases are published on, telling how settled they are. Server releases and plugin releases keep their own channel names, such as edge for the server and beta or stable for plugins.
_Avoid_: channel on its own, image channel

**Setting**:
Anything a user or admin changes in the app: a user setting, a system setting or a plugin setting.
_Avoid_: preference, configuration

**Home section**:
One part of a user's home page in the app, such as upcoming events, or one a plugin provides.
_Avoid_: section on its own (a DataGateway vocabulary section); widget; shelf; panel (a part of the admin dashboard)

**Home layout**:
Which home sections a user's home page shows, and in what order. A user without one follows the default home layout.
_Avoid_: home page settings, dashboard

**Default home layout**:
The home layout a server admin designs for users who haven't chosen their own. Without one, the app's built-in order applies.

**Configuration**:
What an operator sets in a server's environment before it starts.
_Avoid_: settings, for the environment

**Operator**:
The person who runs a server's infrastructure, outside the app.
_Avoid_: self-hoster; operator for anyone acting inside the app (say staff or server admin)

**Outbound HTTP policy**:
The server-wide rules on which outside addresses webhooks, plugins and other outbound requests may contact. Some addresses stay blocked whatever the policy says.
_Avoid_: SSRF policy, egress policy, outbound policy; network policy (the infrastructure firewall)

**Retention**:
How long a kind of record is kept before it is removed. It doesn't say how: some records are deleted, others only hidden.
_Avoid_: retention to mean deletion, expiry

**Domain event**:
A notice that something happened on the server, announced to whatever listens for it.
_Avoid_: event on its own (an event is a gathering)

**Auto-disable**:
Switching something off automatically after repeated failures, such as a DataGateway, a webhook subscription or a crashing plugin.
_Avoid_: disabled on its own (disabling is a deliberate switch)

### Server setup

**First-run setup**:
The planned guided flow a new server shows whenever its state calls for it, such as having no Owner or no DataGateway yet: choosing how the first people get in, and adding the first DataGateways.
_Avoid_: onboarding, onboarding wizard, setup wizard

**Server onboarding**:
The client's flow for finding a server, checking that its version is compatible, and adding it to the app.
_Avoid_: onboarding on its own

**Server identity**:
The permanent, unique identifier a server gives itself when it is first set up, so that clients can tell servers apart.

**Server discovery**:
What a server tells a client about itself. Before anyone signs in: its identity, its name and the ways to sign in. Once signed in, a fuller view adds which core areas the server offers, such as households and events, and the plugins running on it. Registered users also see the server version there, and anonymous users don't.
_Avoid_: tier 1 and tier 2 discovery

**Privacy policy**:
What a server tells people about the data it keeps, why, and where it goes. The server ships a standard privacy policy, and in any language a server admin can replace it in the app, or the operator can mount their own files in its place. Either replacement is the operator's privacy policy: the operator answers for it, whoever writes it.

### People

**User**:
Any identity on a server: a registered user, an anonymous user, or the service account.
_Avoid_: account

**Registered user**:
A person with a full account on a server.
_Avoid_: human user, person

**Anonymous user**:
A temporary identity for someone taking part without registering, such as a person invited to an event.
_Avoid_: guest, account-less user; anonymous for a request that carries no identity (say unauthenticated)

**Service account**:
The server's own built-in user, which nobody can sign in as. It owns what belongs to the server rather than to a person, such as imported games and contributed media.
_Avoid_: system user, service principal; system actor (the service account owns, the system actor acts)

**Sign-in method**:
One way a registered user can sign in, such as a password or a linked external provider.
_Avoid_: account

**Sign-in provider**:
An identity server the operator configures, such as Authentik, Keycloak or Google, that registered users can sign in through. A first sign-in through one creates a registered user, if the provider confirms the email address or the operator allows this one not to; a registered user can also link one and then sign in through it. The operator gives each one a label (`OIDC_<ID>_DISPLAY_NAME`) that clients show; it is not a user's display name.
_Avoid_: identity provider, IdP, SSO

**Provider linking policy**:
The system setting that decides whether a sign-in through a sign-in provider can link that provider to the registered user who has the same email, or whether only a signed-in user can link one.
_Avoid_: account-linking policy, implicit linking (better-auth's term)

**App sign-in**:
How a native app signs in through a sign-in provider: it opens the provider in a browser through the server, and exchanges the single-use code the server hands back for a session of its own.
_Avoid_: native login, mobile OAuth, deep-link sign-in

**Link ticket**:
A single-use, short-lived token a signed-in native app asks the server for, then opens app sign-in with, so the server can link a sign-in provider to that app's user without a session in the browser. Nothing is linked until the app confirms the link with its link code.
_Avoid_: link token

**Pending link**:
A link a link ticket started that passed every check at the provider's callback but is not yet written: the server keeps it until the app confirms it, and drops it if the app never does.
_Avoid_: held-back link, unconfirmed account

**Link code**:
The single-use code the server sends the native app for a pending link. The app confirms the link with it, its PKCE verifier and the session that asked for the link ticket.
_Avoid_: link ticket (the request that starts a link), sign-in code (an app sign-in's)

**Session**:
A signed-in period of use by a registered or anonymous user.
_Avoid_: session for a play or a search

**Provisioning**:
What the server does for a newly signed-up user: giving them their starting role, profile and wishlist, and settling whether they are the server's first person.
_Avoid_: onboarding, setup, registration (for this after-signup step)

**Owner election**:
The one-time step that makes the first person to sign up on a new server its Owner, at the same moment the server creates its service account.
_Avoid_: first signup, first account, system birth, downlevelling

**Display name**:
The name a user chooses to be shown by, separate from their unique username; it starts out as their first and last name.
_Avoid_: full name, name on its own

**Profile**:
What a user shows others about themselves, such as about-me details and the games and ways of playing they like. Their settings are separate.
_Avoid_: external profile (for an account at another service)

**Closed profile**:
A profile that isn't open to the person viewing it, by its reach. They see its owner's username, and nothing under that user. Closed describes the two people: one viewer can find a profile closed that another reads in full.
_Avoid_: hidden profile, private profile (Private is one reach)

**Avatar**:
The picture that represents a user, set on their profile. A sign-in provider's picture only seeds it.
_Avoid_: image, profile picture

**Searchable**:
Whether other users can find someone in user search, separately from who may see their profile.
_Avoid_: discoverable (kept for households)

**Guardian**:
Planned: a person who may give or withhold consent on behalf of one particular minor. It is a relationship between two people, not a household role.
_Avoid_: household admin as a stand-in for guardian; capacity for legal capacity (it names an event's headcount)

**Invite**:
An offer to join a household, an event, a campaign or the server, which the invitee accepts or declines.
_Avoid_: invitation; invite for an attendee's RSVP state (say invited)

**Ban**:
A user being barred from a server, for a time or for good. A qualified ban, such as a feedback ban, or a planned chat or game-creation ban, bars them from one activity only. A household ban bars someone from one household: they can't be invited to it, and no admission lets them in.
_Avoid_: banned for the service account's sign-in lock (say cannot sign in)

### Friends and sharing

**Friendship**:
The single relationship between two users, from the first friend request through acceptance or refusal. Two users have at most one, whichever of them asked.
_Avoid_: friend relationship, connection

**Friend**:
A user whose friendship with you has been accepted. Only friends count for anything shown to friends.
_Avoid_: contact

**Friend request**:
One user asking to become another's friend, which the other accepts or declines and the asker may withdraw first. Users can choose not to receive requests at all.
_Avoid_: invite (for friends); sender and recipient (say requester and addressee)

**Friends of friends**:
Users two friendship steps away from you, with no block between you, as a reach between friends and the extended network.
_Avoid_: second degree

**Extended network**:
Users up to three friendship steps away from you, with no block between you, as a reach between friends of friends and everyone.
_Avoid_: third degree, network on its own

**Block**:
One user shutting out another, whether or not they are friends.
_Avoid_: blocked friendship

**Reach**:
How far from its owner an item can be seen: only the owner, friends, friends of friends, the extended network, or everyone. The five form a ladder, each rung reaching everyone the rung below it does. A household's reach is measured from its members, and a play's from the players and game masters who accepted being on it.
_Avoid_: visibility

**Share**:
A record that also shows one item to a named user or household, whatever its reach. The user or household it names is its recipient.
_Avoid_: visibility

### Roles and permissions

**Role**:
A named set of permissions held on a server, in a household or at an event.
_Avoid_: role for the part of a server a process runs (say process role), for a database login (say database role), or for what a product does for a game (say product role)

**Role scope**:
Where a role applies: the whole server, one household or one event.
_Avoid_: scope on its own

**Server role**:
A role that applies across the whole server, such as Owner, Admin or User.
_Avoid_: global role, system role

**Base role**:
The server role an identity starts with: User for a registered user, AnonymousUser for an anonymous one. Other server roles are added on top.
_Avoid_: everyone role, baseline user, plain user

**Scoped role**:
A role a user holds within one household or one event, whose permissions reach only that household or event. Household roles and event roles are scoped roles.
_Avoid_: membership role, attendee role

**Owner**:
The server-wide role with full control of a server (except event chats it does not attend, #1553, and other people's private play notes, #2011). Every other owner is qualified: household owner, key owner, owner of a record.
_Avoid_: system owner, site owner, server owner; owner on its own for anything but this role

**Staff**:
Holders of the Admin or Moderator role.
_Avoid_: admins, elevated (which includes the Owner)

**Server admins**:
Holders of the Owner or Admin role, who install plugins and decide server-wide consent.
_Avoid_: admins on its own

**Moderator**:
A server-wide role for keeping content in order: it can read everything (except event chats it does not attend, #1553, and other people's private play notes, #2011) and remove or correct content, but cannot change the server's settings.
_Avoid_: moderator on its own for the event role (say event moderator)

**Elevation**:
Gaining a server role on top of the base role, never in place of it. The elevated users are those holding the Owner, Admin or Moderator role.
_Avoid_: promotion; staff for the elevated users (that leaves out the Owner); elevation for a nomination joining an event's lineup (say added to the lineup)

**Custom role**:
Planned: a role defined on a running server rather than shipped with the code.
_Avoid_: user-defined role

**Permission**:
A named right to perform an action on one kind of resource. A condition can narrow which records it reaches, and a field list which parts of a record.
_Avoid_: rule, grant (for the permission itself), scope

**Permission slug**:
A permission's stable, readable name, made of its action, its resource type and sometimes a qualifier that says how it is narrowed.
_Avoid_: permission code, permission key

**Resource type**:
A kind of record that permissions are written against, such as games or households.
_Avoid_: subject, outside code

**Core permission**:
A permission that ships with the server, as opposed to a declared permission, which a plugin defines for its own features. Plugins request core permissions to act on the server's data.
_Avoid_: system permission, catalog permission, external permission check

**Condition**:
The part of a permission that limits which records it reaches, usually by tying it to the acting user or to the household or event a role belongs to.
_Avoid_: ABAC, filter, template, bounding condition

**Grant**:
Authority actually conferred: an allowance that a role holds or that a user is given directly, or a granted consent decision. A denial is never a grant.
_Avoid_: grant for a consent decision that refuses

**Denial**:
A permission that forbids instead of allowing. Among one user's direct permissions, a denial beats a conflicting allowance; a direct permission, allowance or denial, beats what the user's roles say.
_Avoid_: inverted permission, inverse denial, cannot rule; denial for a unit refusing a plugin's permission (that is a durable denial)

**Direct permission**:
A permission or denial given to one user outright rather than through a role. It can be limited to one record and can expire.
_Avoid_: override, per-user override, direct grant, user permission

**Risk level**:
How dangerous a permission is to hand over: low, medium, high or critical. It decides how prominently the permission is shown when consent is asked, and whether consent must be given again when the level rises.
_Avoid_: severity, sensitivity

**Retired permission**:
A permission that is kept but confers nothing, even through roles or keys that still list it. A core permission is retired when a newer version of the server drops it, so its name is never reused. A permission the Owner edited is retired when it fails its entry check at a start, and the edit is kept to fix or hand back.
_Avoid_: tombstone, deleted permission

**Revoked grant**:
A grant that is kept but confers nothing: one the server ships that the Owner took away on this server, or one the Owner edited that failed its entry check at a start. It is kept, so the next start doesn't give it back, and confers nothing until the Owner gives it again or hands it back.
_Avoid_: deleted grant

**Fail-open grant**:
A scoped role holding a permission with no condition, so it reaches every matching record on the server rather than only its own household or event.
_Avoid_: unconditioned scoped grant

**Inert grant**:
A role holding a permission whose condition depends on something that role never supplies, so it matches nothing while appearing to grant something.
_Avoid_: fail-closed grant, dead grant; decorative grant (a related defect: a grant no route exercises)

**Permission catalog**:
The full set of permissions and roles a server knows, brought up to date at every start.
_Avoid_: catalog on its own, manifest

**Managed by**:
Who maintains a permission catalog entry: shipped with the server, edited on the server, or added by a plugin.
_Avoid_: owner, Admin, provenance

**Entry check**:
The checks a permission catalog entry the Owner edits must pass: when the edit is saved, and again at every start, since a newer version of the server can make an edit that once passed fail. It refuses a condition the database cannot run, and a grant that would fail open, confer nothing, or read records past the reach their owners chose. At a start, an edited permission that fails is retired and an edited grant revoked, a grant the server ships that the Owner's edits make fail is withheld (not given until it passes), and the server starts.
_Avoid_: validation on its own

**Hand back**:
To mark a permission catalog entry the Owner edited as the server's again, so the next start brings it in line with the permission catalog this version ships: an edited permission gets the shipped version back, a revoked grant the server ships is restored, and a grant it doesn't ship is removed.
_Avoid_: reset, revert

### Actors and access

**Actor**:
Whoever is responsible for the operation in progress, as the server sees it for both permission checks and the audit log. An actor is a user, an API key, a plugin, the server itself, or an outside system.
_Avoid_: principal, caller

**Acting user**:
The user an actor's actions are attributed to: the user themselves, or the owner of an API key. The server itself, outside systems and plugins have no acting user today.
_Avoid_: owning user, triggering user, scope subject

**Access**:
What an actor may do with one resource type, as the server's checks decide it: for each action, whether its permissions reach every record, some records, or none.
_Avoid_: abilities, capabilities, permissions (for the answer)

**System actor**:
The actor for work the server does on its own with nobody behind it, such as recurring jobs, bootstrap and clean-ups. It always states its reason and holds unrestricted authority.
_Avoid_: service account (that is a user), system user

**External actor**:
Planned: an outside system, such as a DataGateway calling in, that is identified for the audit log but holds no authority of its own.
_Avoid_: gateway actor

**Plugin actor**:
The identity a running plugin acts under: the plugin itself plus the consent unit it is acting for. It carries only the authority consented to that plugin, and whoever triggered the work lends it none.
_Avoid_: plugin user, delegated user, on behalf of the user

**Trigger**:
The actor whose action set a plugin running, recorded for attribution only and lending the plugin no authority. Following triggers back through nested plugin runs always ends at an actor that is not a plugin, the originating actor.
_Avoid_: triggering or originating actor for work with no plugin in it (such as a queued job); originating principal

**Attribution**:
Recording which actor caused a change. A change recorded with no actor is unattributed, which is always a bug, so the server reports it instead of passing it off as its own work.
_Avoid_: anonymous change, system change

**Ceiling**:
The largest set of records an actor's permissions let it see or change for one resource type. A list read's own intrinsic scope is narrowed to fit under it. A read may skip the ceiling only on purpose, and must say why where it is made, as server discovery does to list the plugins running on the server to anyone signed in.
_Avoid_: ability conditions, authorization filter; ceiling for a quota's limit

**Intrinsic scope**:
The set of things a list read is about, such as "my households", set by that list itself and separate from what the actor may see.
_Avoid_: list scope, membership scope

**Unscoped read**:
A list read that deliberately has no intrinsic scope because its contents are the same for everyone. It must say why. The actor's ceiling still limits it, unless the read skips the ceiling on purpose too.
_Avoid_: global list, unfiltered read

**API key**:
A credential a user creates so that a program can act as them. It can do only what both its owner and its key scopes allow, and it stops working while its owner is banned.
_Avoid_: token, delegation

**Key scope**:
The permissions one API key is limited to. A key with no scopes can do nothing that needs a permission.
_Avoid_: key permission

**Impersonation**:
A staff member acting as another user through that user's own session. It is deliberately blocked, both to start and to use, until there is a decision on how it would be audited.
_Avoid_: act as user (a different, superseded idea)

**Client request id**:
A key a client sends with a create so that, if it has to send the create again, the server returns the record it already made instead of making another. Each user's keys are their own.
_Avoid_: idempotency key (reserved for a request header, #905), correlation id (request tracing)

**Replay**:
A repeated request that finds the record its first attempt made, and returns it without making another or notifying anyone again.
_Avoid_: retry (the client's act, not the server's answer), dedup (that names matching taxonomy and platforms on import)

### Quotas and audit

**Quota**:
A limit on how much of something may exist, such as members per household or storage used, or on how much may be made over a period, such as invites sent. Where no quota is set there is no limit.
_Avoid_: cap, plan; limit (for the rule itself; the limit is its number)

**Quota scope**:
What a quota applies to: the whole server, one household, one membership or one user. Each scope that applies is checked on its own, so a household can tighten a server-wide limit but never raise it.
_Avoid_: level, tier

**Quota resource**:
The thing a quota counts, such as household members, households a user created, entries in a collection, storage used, invites sent or events created. Some are defined before anything can measure them.
_Avoid_: metric, quota key

**Rolling quota**:
A quota on how much is made over a period looking back from now, such as household invites sent in the last 7 days. Room comes back as what was made grows older than the period, not when it is undone. The other kind is a total, which limits how much exists.
_Avoid_: daily quota, rate limit (for a quota; that is a limit on requests)

**Quota period**:
How far back a rolling quota counts: the last 24 hours, 7 days or 30 days. Each rolling quota has its own.
_Avoid_: window

**Default quota**:
A quota that applies to every household, membership or user that has no quota of its own.
_Avoid_: type-level default, wildcard

**Soft overage**:
Going over a quota that is set to warn rather than block: the action goes ahead and a warning is raised, where a hard limit would block it.
_Avoid_: soft cap, soft limit

**Audit log**:
The server's record of every change made to its data: what changed, who or what made it, and when. One record in it is an audit entry.
_Avoid_: audit row, audit event; audit log for a single entry

**Server log**:
What the server's processes write about what they are doing, as opposed to the audit log.
_Avoid_: audit log for this; log on its own where both could be meant

### Households

**Household**:
A trust group of any size whose members share their games and plan play together. Living together is not required.
_Avoid_: family (a group of related games), home

**Membership**:
A user's belonging to a household. Whoever holds one is a member, whatever their household role.
_Avoid_: member, for the record

**Household role**:
A member's standing in one household, which decides how much of it they can manage.
_Avoid_: household permission level

**Member role**:
The household role for regular members, above a household guest and below a household admin.

**Household role variant**:
Planned: a named set of extra permissions a household puts on top of one of the household roles the server ships. Whoever holds one keeps that household role, and gains permissions for the household's activity, such as its events and plays, but never for running the household.
_Avoid_: custom role, for a household (custom roles are defined by server admins); household-defined role

**Founder**:
The user who created a household. They start as its owner, but the title records history, not current authority.
_Avoid_: creator, created by

**Roster**:
The list of a household's members and their household roles. It is read under its own ceiling, apart from the household: an actor who may see a household but not its members, such as an API key limited to households, sees it with an empty roster.
_Avoid_: member list

**Ownership transfer**:
A household owner handing ownership to another member in one step: the member becomes an owner and the one handing over becomes a household admin. After a household is created, it is the only way anyone gains or loses ownership.
_Avoid_: promote to owner, change role to owner

**Last owner**:
A household's only remaining owner, who cannot leave or be removed until they transfer ownership.
_Avoid_: sole owner

**Admission**:
A user becoming a member of an existing household, which always takes that user's own act: accepting an invite, or asking to join and being approved. Nobody is added without agreeing.
_Avoid_: add member, admin adds; join as the general word (joining is one path)

**Membership origin**:
How a member came to belong to a household: they founded it, accepted an invite, or were approved after asking to join.
_Avoid_: consent path, provenance

**Join policy**:
Which ways into a household are open to people outside it.

**Member invite policy**:
A household setting that decides how holders of the member role may invite: directly, only once a household owner or admin approves each invite, or not at all. A household's owners and admins always invite directly, and its guests never do.

**Member share policy**:
A household setting that decides how holders of the member role may share games they created with the household: directly, only once a household owner or admin approves each share, or not at all. A household's owners and admins always share directly, and its guests never do. It does not govern collection sharing, which puts a member's games into the household's game pool.

**Join request**:
Planned: a user asking to join a household, which its owners or admins approve or deny.
_Avoid_: application

**Discoverability**:
Whether people outside a household can find it.
_Avoid_: visibility

**Restore window**:
The 30 days after a household owner deletes a household, during which any of its owners can undo the deletion. After that, or after a deletion by staff, only staff can restore it.
_Avoid_: recovery grant (the permission behind it), grace period

**Game pool**:
The games a household's members share with each other.
_Avoid_: pool on its own, household pool

**Collection sharing**:
A member's choice to share their collection with a household: their games join its game pool, and its members can see their collection entries. It is on by default, and single entries can be held back as excluded games. It works apart from reach: a shared game is in the game pool even when its collection entry reaches only the owner.
_Avoid_: show all games

**Excluded game**:
A collection entry, for a game or a product, that a member holds back from one household while still sharing the rest. A game held back leaves that household's game pool.
_Avoid_: hidden game, opt-out; exclusion on its own (see Categorical exclusion)

### Events

**Event**:
A gathering to play games, such as a game night.
_Avoid_: event for something that happened on the server (say domain event)

**Event type**:
What kind of gathering an event is, such as family night, strategy night or adults only, so people can decide whether to come.
_Avoid_: game night type; game night for events in general

**Host**:
The person running an event. An event can also have co-hosts.
_Avoid_: host for the server as a plugin or DataGateway sees it (say the server)

**Event role**:
An attendee's part in an event, such as host, co-host, organizer or spectator, each allowing different actions.
_Avoid_: attendee role

**Recurring event**:
A planned series of separate events generated from a template, such as a weekly game night.
_Avoid_: occurrence, for one event in the series

**Occurrence**:
One scheduled date of an event: its single date, one day of a multi-day event, or a date proposed while attendees vote on availability.

**Date in play**:
A date of an event that is proposed or confirmed, so neither declined nor cancelled.
_Avoid_: live date (that is a date that has gone live)

**Live date**:
A date of an event that a host has opened, or that its first check-in has opened, and that has not yet ended. It ends when a host ends it, when it is cancelled, or on its own: at the later of its scheduled end and a number of hours, which a server setting decides, after it went live. A host can reopen an ended date that is still confirmed; after a reopening, the automatic end counts that many hours from the reopening.
_Avoid_: active event, live event (an event has many dates); live, for a date that is only in play

**Scheduling mode**:
How an event's dates are settled: one fixed date, several fixed dates, or an availability poll.
_Avoid_: event mode

**Cancelled event**:
An event called off by its host or co-host, or by an owner or admin of its household. Its dates are cancelled with it, and it can be reopened. Until then it takes no RSVPs, invites, nominations, votes, offered games or changes to its dates. Unless it is archived too, its host can still edit it, its policy and each date's own policy. Anyone can take back what they brought to it.
_Avoid_: deleted event (deleting removes it)

**Archived event**:
A cancelled or past event its host or co-host has put away. It is left out of event lists but can still be opened. Until it is unarchived it can't be planned or edited. It can still be deleted, and undoing still works, such as removing an attendee, taking back an offered game, withdrawing a nomination, undoing a check-in, or declining, withdrawing or revoking an invite.

**Availability poll**:
Settling an event's dates by proposing several and letting attendees answer available, maybe or unavailable for each, after which the host confirms or declines each proposal. One attendee's answer is an availability vote.
_Avoid_: date poll, scheduling poll

**Attendee**:
Anyone on an event's list, whatever their RSVP.
_Avoid_: participant (an event role), invitee

**RSVP**:
An attendee's answer to an event: attending, maybe, or not attending. Before answering they are simply invited.
_Avoid_: participation status, attendee status; confirmed (to mean attending)

**Check-in**:
An attendee's recorded arrival at one date of an event, made by the attendee themselves or by a host. It is a record of its own beside the RSVP, and never changes it. The first check-in to a date nobody has opened makes it a live date.
_Avoid_: attendance (for the RSVP), RSVP

**Event policy**:
An event's rules: who may invite, how many may come, which games are allowed, how games get chosen, how voting works, who may read and post in the event chat, and the editing level its new plays start at. An occurrence can override them for its day, except who may invite, who may read and post in the event chat, and who edits the event's plays. The event's occurrence override scope limits how far it may change which games are allowed and how many may come.
_Avoid_: event settings, event rules

**Event chat**:
An event's one conversation, held among its attendees.
_Avoid_: event messages, group chat

**Chat message**:
One message in an event chat. When it is deleted, a placeholder stays in its place and its text is erased.

**Read position**:
How far one attendee has read in an event chat, as the number of the last message that counts as read for them. It starts at the latest message when they join or are added back. It is private: only that attendee is ever shown it. It never moves back.
_Avoid_: read receipt (that would show others who has read a message, and event chat has none), last seen

**Unread count**:
How many messages in an event chat are past an attendee's read position, deleted ones and their own left out.

**Reaction**:
One emoji a user puts on a chat message. Deleting the message erases its reactions.

**Mention**:
A chat message's naming of a user by `<@id>`, kept only for a user who can read the chat.
_Avoid_: tag (that is the occurrence tag)

**Occurrence tag**:
The occurrence a chat message was sent from, set automatically. It never controls who can read the message.

**Live topic**:
What a client subscribes to on the live namespace to receive changes as they happen, such as an event chat's new messages. It is not a domain event: it carries changes out to clients, where a domain event is announced within the server.
_Avoid_: topic on its own (that is an inbound stream entry); domain event; gateway (it also names WebSocket endpoints and DataGateways)

**Live namespace**:
The single WebSocket namespace through which a client subscribes to every live topic. Game search keeps a namespace of its own.
_Avoid_: gateway on its own (it also names WebSocket endpoints and DataGateways)

**Signal**:
A short-lived notice one user sends to the others following a live topic, such as that they are typing. It is relayed and never written to the database.
_Avoid_: domain event, notification

**Host mute**:
A host, co-host or event moderator stopping one attendee from posting in an event chat.
_Avoid_: mute on its own

**Chat mute**:
A user silencing an event chat's notifications for themselves.
_Avoid_: mute on its own

**Occurrence override scope**:
How far an event's occurrences may change its restrictions, meaning which games are allowed and how many may come: not at all, only narrower, or freely, including lifting a restriction for that day.

**Capacity**:
The most people an event will take, with or without spectators, and whether that limit is strict.
_Avoid_: capacity for a person's legal capacity to consent

**Venue**:
Where an event or a play takes place.
_Avoid_: location

**Offered games**:
The games an attendee offers to bring to an event.
_Avoid_: game list, attendee pool, pool

**Supplier**:
The attendee who will bring a given game to an event.
_Avoid_: supplied from, brought by; owner (whoever nominates a game need not own it)

**Nomination**:
An attendee's proposal that an event play a particular game from those its attendees have offered. Depending on the event's game addition mode, it is added at once, goes to a vote, or waits for the host.
_Avoid_: suggestion

**Game addition mode**:
An event's rule for how games get chosen: anyone adds directly, nominations go to a vote, nominations need the host's approval, or only hosts add games.
_Avoid_: nomination mode

**Game vote**:
An attendee's vote on a nomination: for, against, or interested. The event's rules decide whether "interested" counts as for, against, or not at all.
_Avoid_: ballot; availability vote (a different thing)

**Vote threshold**:
How much support a nomination needs to pass: a simple majority, a set percentage, everyone, or a fixed number of votes for.
_Avoid_: pass mark

**Vote eligibility**:
Which attendees may vote on nominations: everyone on the list, only those attending, or only those offering games. In every case, only an attendee with an account whose event role can vote counts.
_Avoid_: confirmed (to mean attending), pool participants

**Quorum**:
How many of an event's eligible voters must vote before a vote's result stands.
_Avoid_: percent of attendees

**Lineup**:
The games an event has settled on playing.
_Avoid_: suggested games, scheduled games, confirmed games, event games

**Primary game**:
One of the main games in an event's lineup.
_Avoid_: main game

**Filler game**:
Planned: a short game, up to a set length, played between an event's primary games or while waiting.
_Avoid_: side game

### Games

**Game**:
A title a group can pick when deciding what to play, with facts of its own about how it plays, such as its player count and play time. It stands apart from any platform it is played on: Catan, not Catan on PlayStation 5. Expansions and bundles are games too, told apart by their content type. An accessory is a product, not a game.
_Avoid_: game record, title (that is only its name)

**Game catalog**:
Every game and product a server knows about.
_Avoid_: catalog on its own, catalogue, game library

**Base game**:
A game that stands on its own and that expansions, DLC and other add-ons attach to.
_Avoid_: parent game, main game

**Add-on**:
A game that attaches to a base game: an expansion, standalone expansion, DLC or mod, as its content type says.
_Avoid_: expansion (one kind of add-on), extension, child game

**Expansion**:
An add-on that extends a base game and needs it to be played, such as Catan: Seafarers.
_Avoid_: expansion for add-ons in general; mini expansion (an expansion)

**Standalone expansion**:
An add-on that can also be played without its base game, such as Half-Life 2: Episode Two.

**DLC**:
A video game add-on delivered as downloadable content, such as Skyrim: Dawnguard. It is a full game in the game catalog.
_Avoid_: DLC for a DLC item

**DLC item**:
Planned: a minor pack, such as a cosmetic pack, that its upstream marks as one. It is listed under its game without being a game, or a product, itself.
_Avoid_: DLC (a full game), pack on its own

**Bundle**:
A game made up of other games and sold as one, such as Catan: Big Box or Mass Effect Trilogy.
_Avoid_: compilation, big box (for bundles in general), collection (what a user owns)

**Add-on link**:
The link from an add-on to a base game it attaches to. An add-on can have several. A link holds only on the platforms where both games have a platform game. Only an add-on has one: a remake, remaster, port, expanded edition or bundle that names its original is not linked to it.
_Avoid_: expansion link, parent link

**Works-with link**:
A two-way link between two games that are played together, such as Horizons of Spirit Island and Spirit Island, naming neither one as the base game. It is worked out from the ids the DataGateway sends, on either game.
_Avoid_: integration, compatibility

**Contents link**:
The link from a game to each game it contains, usually from a bundle. It is worked out from the ids the DataGateway sends, on either game.
_Avoid_: compilation link

**Imported game**:
A game brought in from a DataGateway. It belongs to the server, and everyone can see it.

**Manual game**:
A game a registered user creates by hand. Every registered user can create one unless banned from it.
_Avoid_: game creation request (creating a game is not a request)

**Game merge**:
Planned: combining two games that turn out to be the same title, usually spotted when a game imported from one DataGateway resembles one imported from another, so that a single game is linked to both.
_Avoid_: dedup (that names matching taxonomy and platforms on import)

**Frozen**:
Describes a game, or a record attached to it, that is locked so later imports cannot overwrite its data. Imports already leave frozen records alone; a way to freeze one is planned.
_Avoid_: locked, pinned

**Edition**:
A distinct published form of a game, such as a deluxe or game-of-the-year edition.
_Avoid_: edition for a tabletop RPG's rules edition (that is an RPG line, and a game of its own) or for a printing of a product (say product version)

**Release**:
An edition's availability in one region.
_Avoid_: version, for games

**Platform**:
What a game is played on: tabletop, hardware such as PC, PlayStation 5 or Xbox Series X, or a virtual tabletop such as Board Game Arena.
_Avoid_: platform for a store

**Store**:
Where a digital copy of a game is sold, such as Steam or the PlayStation Store. A store is never a platform: Catan bought on Steam is a game on PC, Mac or Linux, not a Steam game. A store is retired, never deleted: a retired store can't be chosen for a copy, and the copies that name it keep it.
_Avoid_: storefront, shop

**Platform game**:
One game on one platform, such as Catan on PC. It is what users collect, bring to events and play.
_Avoid_: platform incarnation, PG

**Platform type**:
The broad class of platform a game is played on, such as tabletop, console, PC or mobile. Virtual tabletop covers the sites and apps that stand in for a table, such as Board Game Arena, Tabletopia, Tabletop Simulator, Roll20 and Foundry.
_Avoid_: tabletop for a virtual tabletop; VTT

**Game type**:
The kind of game something is: a board game, video game, tabletop RPG, trading card game or traditional card game. A game has one, or none when its DataGateway can't classify it. Game search leaves out tabletop RPGs and trading card games unless asked for. The game type says what a game is, and the platform type says where it's played.
_Avoid_: game kind; not to be confused with content type, platform type or category

**RPG line**:
The one game that stands for a whole tabletop RPG, such as the Dungeon Crawler Carl RPG or D&D 5th Edition. Its books, adventures and accessories are products linked to it. A rules edition that its DataGateway lists separately is an RPG line of its own, so "5th Edition" there is part of the game's name, not an edition.
_Avoid_: RPG system (one system can run many lines), series, core rulebook (a product); line on its own

**Content type**:
What a game is in relation to other games, such as a base game, expansion, DLC or bundle. A platform game can have its own, which overrides the game's on that platform, since Jagged Earth is an expansion on tabletop and DLC on PC.
_Avoid_: expansion type; not to be confused with content format or game type

**Override**:
A value set at a narrower level that replaces the broader one: a release's over its platform game's, and a platform game's over its game's. A user's customization overrides for that user only.
_Avoid_: override for an add-on link's player count and play time modifiers, which add rather than replace (its minimum and maximum player overrides do replace the game's range); override for a direct permission

**Credit**:
A person or company credited on a game: a designer, artist or publisher.
_Avoid_: person (publishers are companies), contributor, creator

**Required component**:
Planned: equipment a game needs to be played but does not include, such as a standard deck of cards, dice, or pencil and paper.
_Avoid_: component on its own (it also names a product role and a kind of artwork credit)

**Play mode**:
A way a game can be played on a platform, such as solo, local, online, asynchronous or real-time.
_Avoid_: capability, platform feature

**Play time**:
How long one sitting of a game is expected to take, as a range in minutes. A single time is a range whose ends are equal, and a typical time a source gives stands for both ends when it gives no range. It isn't the time to finish a game over many plays, such as a campaign.

**Time played**:
How long a user has spent in a game, as their upstream account reports it. It belongs to their collection entry, not to any play.
_Avoid_: play time, playtime (that is how long a game is expected to take)

**Game length**:
A named band of play time, such as short or long, that a user can pick as the length they prefer.

### Describing games

**Taxonomy**:
The shared labels that describe what a game is like: its mechanics, categories and families.
_Avoid_: game details, metadata

**Mechanic**:
A rule pattern a game is built on, such as worker placement or deck building.
_Avoid_: mechanism

**Category**:
A label for what kind of game something is, such as a genre.
_Avoid_: genre; category on its own for anything else (say plugin category, feedback category, document kind, house-rule area)

**Family**:
A named group of related games: a series or a universe.
_Avoid_: collection (what a user owns); family for a topic such as a theme or a component

**Series**:
A family of games released as one line, such as Mario Kart or Uwe Rosenberg's Harvest games.

**Universe**:
A family of every game set in one world or built around one game, such as Catan or Warhammer 40,000.
_Avoid_: franchise, setting

**Tag**:
A label users put on a game, which everyone sees. Who added it is recorded only as attribution.
_Avoid_: tag for a category from a DataGateway

**Complexity**:
How hard a game is to learn and play, on a scale of 1 to 5.
_Avoid_: weight

**Community rating**:
How highly a game's wider community rates it, as reported by the DataGateway it came from, together with how many ratings that rests on.
_Avoid_: average rating, Bayes rating, geek rating (forms of the same idea); rating on its own (see Personal rating)

### Products

**Product**:
Something a user can own that is neither a game nor an edition of one, such as an RPG book, a dice tower or a deck of cards. It is linked to each game it belongs to, and can belong to none.
_Avoid_: item, accessory (one kind of product); product for a game, an edition or a bundle

**Product version**:
One printing or format of a product, such as a rulebook's first printing or its PDF. A copy of a product, or a list entry for one, can name it, as a copy of a game can name an edition.
_Avoid_: edition or release, for a product

**Product role**:
What a product does for a game it is linked to, which decides what owning the product lets a user do. It **Plays** a game when owning it is enough to play, as with a starter set. It **Adds** to a game it extends, as an adventure does. It **Supports** a game it only makes better to play, as a dice tower does. It is a **Component** when it is one piece of a game, such as a single Magic card.
_Avoid_: role on its own, link type; component on its own for the Component role

### Owning games

**Collection**:
A user's whole set of owned games and products.
_Avoid_: library, shelf

**Collection entry**:
One game or one product in a user's collection, with its copies.
_Avoid_: game collection

**Copy**:
One physical or digital copy of the game or product in a collection entry, with its own acquisition, condition, edition (for a product, its product version) and removal. A game sold and bought again is two copies.
_Avoid_: item, unit, instance

**Acquisition**:
When, where from and for how much a user got a copy.
_Avoid_: purchase, for a gift or trade

**Medium**:
Whether a copy of a game or product is physical or digital, on any platform. A print-and-play file is a digital tabletop copy.
_Avoid_: format; digital for a platform other than tabletop (say video game)

**Personal rating**:
A user's own score, from 1 to 10, for a game or product in their collection.
_Avoid_: rating on its own (see Community rating)

**Favorite**:
A game or product a user has marked as a favorite among those they own.
_Avoid_: favourite

**Top games**:
The planned ranked list of a user's favorite games on their profile, whether or not they own them.
_Avoid_: favorites, for this list

**List**:
A user's named, ordered list of games and products, such as their top 100 or the games they want to play. Every registered user has a wishlist.
_Avoid_: list for an attendee's offered games

**List entry**:
One game, platform game or product on a list, with its position and an optional note. An entry for a product can name one of its versions.
_Avoid_: game list

**Wishlist**:
The one list every registered user has, of the games and products they want to own. It can't be deleted.
_Avoid_: wantlist

**Wishlist priority**:
How much a user wants a game or product on their wishlist, from must have to don't buy this.
_Avoid_: priority on its own for a list's order (say position)

**Game customization**:
A user's planned private changes to a game, such as its title or image, which only that user sees.
_Avoid_: user game customization; customization for a change everyone sees

**Game location**:
A planned named place where a user keeps the games and products they own, such as a shelf or a home.
_Avoid_: location for where an event or play takes place (say venue)

**Removal**:
Recording that a user no longer owns a copy, with its date and optionally a reason such as sold or traded. A removal is a copy's: an entry is removed with its last owned copy, then stays listed as previously owned and gets its history back if the user adds the game or product again.
_Avoid_: delete, tombstone, resurrection

**Taken back**:
A copy or rating change the user says never happened. It counts as neither owned nor removed, and can be restored.
_Avoid_: deleted, or retracted, in prose. Code names it `retractedAt` and the `retraction` routes.

**Revision**:
An earlier state kept when something changes: a house rule's earlier wording, and the earlier values of a copy or rating change the user edited. A chat message keeps no earlier state: its revision is a number, raised by each edit, reaction change and delete, that tells which of two copies of the message is newer.
_Avoid_: version, for a revision

**Loan**:
Planned: lending an owned copy of a game or product to someone, who need not have an account, recording when it went out, when it is due and came back, and its condition each way.
_Avoid_: loaned game, borrow (as the noun)

### Playing games

**Play**:
One recorded playing of a game, from its start to its end. A game that is paused and finished another day is still one play.
_Avoid_: play session, game session, session

**Sitting**:
Planned: one stretch of a play, in one place. Its date is the day it began, so playing past midnight is still one sitting. Most plays have one; a paused play gains another each time it resumes.
_Avoid_: session, continuation

**Player**:
Planned: someone who took part in a play: a user, or a person without an account recorded by name.
_Avoid_: session player; guest on its own

**Side**:
Planned: the players who win or lose together in one play. In a game where each plays for themselves, every player is a side; in a cooperative game, everyone is on one. A side lasts for that play only, whatever it is called.
_Avoid_: team (for the players on one side of a play)

**Outcome**:
Planned: how a play ended for a side: won, lost, drew or not recorded. A player shares their side's outcome unless they are given their own.

**Score**:
Planned: the number a side finished a play with, in whatever the game counts.
_Avoid_: points (as something other than the score)

**Score part**:
Planned: one piece of a side's score or time: what it scored in a round, for a score category, through one player, or several of these at once. A side's parts are added up beside its score, and the two need not agree.
_Avoid_: sub-score, points

**Round**:
Planned: a numbered stretch of a play that the game itself counts. Rounds belong to the play, so they carry on from one sitting into the next.
_Avoid_: turn, sitting

**Score category**:
Planned: what a score part was scored for, such as birds or eggs. Each play names its own.
_Avoid_: category on its own (a game's)

**Play log**:
Planned: the shared, ordered account of what happened in a play, such as an elimination or a hard round. Two things that happen have a kind of their own: a player was eliminated, and a player changed sides. Everything else is text. Whoever can edit the play writes it. It explains a result and never decides it.
_Avoid_: audit log (what happened on the server), play notes

**Play note**:
Planned: what one person writes about a play they took part in or watched. It is private, read by its author alone, unless they share it. They can share it with their side, with the people on the play, which also shows it to whoever can see a play limited to them, or with everyone who can see the play.
_Avoid_: comment; play log (for one person's own words)

**Play flag**:
Planned: what someone on a play says is wrong with what was recorded about it. It changes nothing by itself: whoever can edit the play settles it, by fixing the play or dismissing the flag.
_Avoid_: report, dispute; feature flag; flag on its own, outside plays

**Play audience**:
Planned: who can see a play. The user who recorded it and the people on it always can. So can everyone at the events it was played at, the household's members and guests if it was recorded for one, and whoever its reach admits, measured from the players and game masters who accepted being on it. A play can be limited to the people on it. Then only they see it, with the user who recorded it, the hosts and organizers of the event it is at now, its chosen editors there, and its household's owners and admins.
_Avoid_: reach (one part of it), visibility

**Editing level**:
Planned: who can edit a play's shared record: locked, players or everyone. Locked leaves it to the user who recorded it, the hosts and organizers of the event it is at now, its household's owners and admins, and its chosen editors. Players adds the players and game masters who accepted being on it. Everyone adds the event's participants, or, while the play is at no event, whoever holds its household's member role. The user who recorded the play sets it, and so do an event's hosts and organizers when it was never played anywhere else. Once that user is gone, the hosts and organizers of the event it is at now set it. If it is at no event, its household's owners and admins do, or with no household the players and game masters who accepted being on it.
_Avoid_: play permissions, edit mode

**Play context**:
Planned: the setting a play happened in, such as casual, competitive, a tournament, a league, a convention, a demo or part of a campaign.
_Avoid_: organized event (when the play belongs to an event on the server)

**Duration**:
How long a play actually lasted, across all its sittings.
_Avoid_: playtime, for a play

**Campaign**:
A planned long-running play-through of one game by a fixed group across many plays, such as a D&D campaign. A single play finished over several sittings is not one. It has its own chapters, characters and house rules, and may be run by a game master.

**House rule**:
A planned change to how a game is played that a group agrees to, which may apply only on some platforms. A change to a house rule makes a new revision.
_Avoid_: rule variant, variant; version, for a revision

### Data gateways

**Upstream**:
The external service a DataGateway draws its data from, such as BoardGameGeek or IGDB.
_Avoid_: source, provider

**DataGateway**:
What an admin adds to connect the server to an upstream, as a remote service or a plugin. It either finds games or only adds data to games the server already knows.
_Avoid_: game gateway, data source, data adapter, provider, gateway on its own (it also names WebSocket endpoints)

**Remote DataGateway**:
A DataGateway that runs as a separate service, which the server reaches over the network. The BoardGameGeek and IGDB DataGateways are remote.
_Avoid_: game gateway, gateway microservice, data adapter, tier 3

**Plugin DataGateway**:
A DataGateway installed as a plugin, rather than run as a separate service. Installing the plugin adds its one DataGateway, and the coordinator runs it, as a single copy the gateway workers reach over the network.
_Avoid_: in-process DataGateway (a plugin need not run in the server's process), registered driver

**Driver factory**:
What a data-gateway plugin's factory returns: a function the server calls for a new driver for the plugin's DataGateway.
_Avoid_: plugin factory (the plugin's own export, which returns the driver factory)

**Shared DataGateway**:
Planned: a remote DataGateway that serves many servers at once, combining their requests to a rate-limited service.
_Avoid_: community gateway

**Enabled**:
An added DataGateway that the server may use. An admin enables or disables it, and repeated failures auto-disable it.
_Avoid_: connected (each process holds its own connections); registered, for adding a DataGateway (say added)

**Ping**:
A quick check that a DataGateway is reachable and answering. Learning what the DataGateway can do is the interview's job, not the ping's.
_Avoid_: ping handshake

**Upstream account**:
An account on an upstream that a user links, such as their BoardGameGeek username, used to sync their collection. The link is the user's claim that the account is theirs; it is verified only once the upstream vouches for it, as Steam sign-in does, and a BoardGameGeek link stays unverified. Its external ID is the account's id at the upstream (a SteamID; for BoardGameGeek, the username), not an External ID in the catalog sense, which names an item at a DataGateway.
_Avoid_: gateway connection, gateway account, external profile, linked account (a sign-in method)

**Steam sign-in**:
Signing in at Steam to prove that a Steam upstream account belongs to the user. It is never a way to sign in to this server. A pending Steam sign-in lasts 30 minutes.

**Capability**:
Something a DataGateway can do that the server routes requests by: an operation it serves, or a kind of game it covers.
_Avoid_: feature (a plugin's consent grouping)

**Coverage**:
The platform types, content types and game types a DataGateway can return.
_Avoid_: game kind

**DataGateway link**:
The pairing of a record on a server with the matching item at a DataGateway. A game can have one to each of several DataGateways, and the game's first DataGateway is that of its oldest link whose DataGateway isn't deleted.
_Avoid_: alias, game source, gateway link, source

**External ID**:
An item's id at a DataGateway, exactly as the DataGateway gave it.
_Avoid_: external ID for the server's own id

**Cross-reference**:
An item's id at another upstream, as one DataGateway reports it, such as IGDB naming a game's Steam app. It takes the form of that upstream's external IDs. An import links to a game the server already has when a cross-reference matches, or when a DataGateway of the same upstream already brought the same external ID. When linking would be wrong or a guess, such as when several games match, the match is refused and the import creates a game. A game that merely looks the same is left for a game merge.
_Avoid_: alias, store identifier, external ID (that is the id at the DataGateway itself)

**Traffic class**:
Whether a call to a DataGateway is live, a call a user is waiting on screen for, such as a search, or background, work that runs as a job, such as every import and a sync's backfill. A DataGateway keeps part of its upstream's budget for live calls.
_Avoid_: priority (that is the job queue's order)

**Budget**:
What a DataGateway keeps to stay inside its upstream's rate limits. It is made of layers.
_Avoid_: quota (that limits a server's users), rate limiter

**Layer**:
One limit an upstream enforces, such as Steam's store per network address. A call goes out only when every layer it draws on has room.
_Avoid_: tier, bucket

**Window**:
The most calls a layer allows in any period of one length, such as 4 in any second.
_Avoid_: quota period

**Reserve**:
The part of a window, or of the calls a layer allows at once, that only live calls may use.
_Avoid_: buffer, headroom

**Interview**:
The server asking a DataGateway to describe itself: its capabilities, formats and the vocabularies it can list. Its sections load after it. It recurs over the DataGateway's life.
_Avoid_: handshake, registration, discovery, sync, language sync

**DataGateway onboarding**:
The first interview of a newly added DataGateway, together with an admin's review of whatever that interview couldn't settle.
_Avoid_: onboarding on its own, registration

**Review**:
An admin settling what the server could not settle on its own, such as which language a DataGateway's language name means. It follows any interview or import that leaves something unsettled.
_Avoid_: curation, curate; curating, for staff changing games (say editing)

**Vocabulary**:
A set of things the server and each DataGateway name in their own terms, such as languages, platforms or regions.

**Section**:
One vocabulary as a DataGateway lists it, such as its platforms. After each interview, every section the DataGateway declares and no admin has switched off loads as its own job, and the server records when it last loaded or failed.
_Avoid_: list sync, vocabulary sync

**Language code format**:
The scheme a DataGateway uses to identify languages: a BCP 47 tag, a two- or three-letter ISO 639 code, or a language's name in English or in the language itself.

**Content format**:
The form a DataGateway's free text arrives in, such as plain text, HTML or BBCode.

**Topic**:
Planned: a named stream of changes that an outside service pushes in through a plugin or DataGateway, such as a game being updated. Users can subscribe to a topic and read it as a feed, as a personal choice rather than a consent.
_Avoid_: inbound event, webhook (that is outbound), feed or subscription on their own; topic for a live topic (say live topic)

### Getting games in

**Game search**:
One search that looks in the game catalog and asks DataGateways at the same time, returning each DataGateway's results as they arrive. Each result says whether that game is already in the catalog. Unless asked, it leaves out tabletop RPGs and trading card games, and says which game types it left out.
_Avoid_: fan-out search, gateway search, search session; source (for one DataGateway's results); local, in system (say in the catalog)

**Product search**:
One search that looks among the products on a server and asks DataGateways at the same time, answering with both together. Each DataGateway's result says whether that product is on the server as one the actor may see, and each list says whether it has more. Unless asked, it leaves out products for tabletop RPGs and trading card games, and says which game types it left out. The products of one game can also be asked for at its DataGateways, where nothing is left out by game type.
_Avoid_: item search; source (for one DataGateway's results); local, in system

**Import**:
Bringing a game from a DataGateway into the game catalog, with its platforms, releases, credits and taxonomy, or a product, with its versions, credits and links to games. If it already has a DataGateway link to that item, its data is updated instead, unless it is a frozen game. If another DataGateway already brought the game, the import adds a DataGateway link to it. A game's first DataGateway updates it; any other only fills what is empty.
_Avoid_: upsert; fetch (that is only the first half)

**Fetch**:
Asking one DataGateway for a game's or a product's full data: the first half of an import, before the result is stored.

**Import batch**:
The games and products of one import request, tracked and reported as a group with one overall outcome: each requested game or requested product, a requested game's chosen expansions, and any added base game or added linked game. Each is in it once, however many reasons there are for it.
_Avoid_: import flow, co-import

**Requested game**:
A game an import request asks for by name. One request can ask for many, from more than one DataGateway.
_Avoid_: base job, main game; base game (what a game is, not why it is imported)

**Requested product**:
A product an import request asks for by name. One request can ask for many, from more than one DataGateway.

**Chosen expansion**:
An add-on picked along with a requested game, imported once that game is in the game catalog. Two requested games can share one.
_Avoid_: co-import, child import

**Added base game**:
A base game the server adds to an import batch because a game in it needs one that is not in the game catalog.
_Avoid_: missing base, implied game

**Added linked game**:
A game the server adds to an import batch because a product in it is linked to it and the game catalog lacks it.

**Job origin**:
Why a game or a product is in its import batch: as a requested game or requested product, a chosen expansion, an added base game or an added linked game. It says nothing about whether the game is an expansion.
_Avoid_: job type, role

**Re-import**:
Fetching a game or a product again from the DataGateway it came from.
_Avoid_: sync, re-sync, enrichment update

**Import activity**:
The public list of games and products a server has recently added to its game catalog by import.
_Avoid_: imports feed

**Sync**:
Bringing a user's collection in from their upstream account, again and again over time.
_Avoid_: sync for a re-import, a refresh, the interview, or a client catching up on changes

**Refresh**:
Bringing a server's mechanics, categories or families up to date from a DataGateway.
_Avoid_: sync

**Enrichment**:
Adding to, or replacing, the data of a record the server already has, using a DataGateway other than the one the record came from. The records include games and the people and publishers credited on them.
_Avoid_: augmentation

**Game watch**:
Planned: a user's request to be told when a new add-on of a particular base game enters the game catalog, optionally importing it automatically.
_Avoid_: follow, subscription

### Languages

**Language**:
A human language as the server knows it, such as Chinese, grouping the more specific language tags under it.

**Language tag**:
A standard identifier for a language, used on data and in a user's settings.
_Avoid_: locale, for the language of data

**Language link**:
The server's record of what one DataGateway's name for a language means in the server's own terms. Links the server cannot settle on its own wait for review.
_Avoid_: gateway language link, mapping

**Unknown-language policy**:
The server's rule for a language a DataGateway reports that the server does not know: a well-formed code is added automatically, or held for review if the server requires that, and a bare name is always held for review.
_Avoid_: hybrid policy, auto-add policy

**Core languages**:
The languages every server starts with, chosen by the project to cover the languages games ship in.
_Avoid_: curated languages, curated vocabulary

**Preferred language**:
The language tag a user or household has chosen. For a user it sets the language the server answers in, and their searches ask DataGateways for it by default.
_Avoid_: display language, locale preference

**Search language**:
The language a game search asks DataGateways for. It defaults to the user's preferred language, and a client can override it.
_Avoid_: locale hint (a locale is a language the server writes in)

**Locale**:
A language a server writes its own messages in. The supported locales are those it can write; the request locale is the one picked for a request.
_Avoid_: display language, catalog locale

### Media

**Media**:
A file on the server, such as an image, video or document, together with its description.
_Avoid_: media object, for the file alone

**Game image**:
The picture that represents a game. An attached cover image wins over a platform's own picture, which wins over the DataGateway's.
_Avoid_: default image (say cover)

**Attachment**:
Media attached to a game, an event or a feedback report.
_Avoid_: link, for media

**Contribution**:
Giving a piece of media to the server so that it becomes public and owned by the server, such as a scan of a game's rulebook. Depending on the server's settings it may first wait for staff approval.
_Avoid_: donation, submission; contributor (for the uploader's credit)

**Reclaim window**:
The time after a contribution is rejected during which the contributor can take the file back. After it, a file uploaded only for that contribution is deleted.
_Avoid_: grace period, sweep, purge

**Uploader**:
The user who uploaded a piece of media, who keeps the credit for good, even after it is contributed and the server owns it.
_Avoid_: owner (for this sense: the owner is whoever controls it now)

**Upload**:
A file on its way in, before it becomes media: one `MediaUpload` row, which counts against the uploader's open uploads and their storage quota, and its staged file. It becomes media when it finishes, and is dropped when it is refused or left unfinished past the upload idle time.
_Avoid_: pending upload, pending media (media exists only once the upload finishes)

**Staging folder**:
The `.uploads` folder at the root of the local media folder (`MEDIA_LOCAL_DISK_ROOT`), where an upload's bytes wait until it finishes. No stored file's key may start with it, so nothing in it is ever served or listed as media.
_Avoid_: temp dir, tmp folder, upload cache

**Media reference**:
Planned: a pointer to a document or photo that lives in another system a household already uses, such as Paperless-ngx or Immich, shown on the server without copying the file in.
_Avoid_: integration (for the reference itself)

**Storage driver**:
A pluggable place where the server keeps uploaded files, such as a local disk or, planned, S3-compatible storage.
_Avoid_: backend, store; driver on its own

### Notifications, webhooks and feedback

**Notification**:
A message inside the app to one user about something that concerns them, such as an invite, an RSVP, a nomination's outcome or a finished import, which they mark as read. Email and push delivery are planned.
_Avoid_: alert; notification for a webhook delivery

**Notification target**:
What a notification opens when the reader selects it, such as an invite they received, an import batch or a game, named by a `kind` and the ids that kind needs. A notification with nothing to open has none. A client that doesn't know a `kind` opens nothing and still shows the message.

**Outgoing mail**:
Email the server sends, such as password reset links and an admin's test email, through the SMTP server set in the mail settings. The worker sends it; nothing is sent until the mail settings name a host and a From address.
_Avoid_: mailer, email transport

**Mail settings**:
The part of the server settings that says how outgoing mail is sent: the SMTP host, port, connection security, user, password and From address. An admin changes them, and a change applies to the next email without a restart.

**Announcement**:
Planned: a notice from staff to a chosen audience, with acknowledgement and reminders, which the server also uses to warn of scheduled plugin updates and uninstalls.
_Avoid_: notification (a way of delivering it, not the notice)

**Webhook subscription**:
A user's standing request for the server to call a web address of theirs when chosen kinds of change happen to records they can see. Delivery stops for anything they can no longer see, and repeated failures auto-disable it.
_Avoid_: subscription on its own, hook

**Webhook event type**:
The published, versioned name of one kind of change that a webhook subscription can ask to receive, such as a household changing owner.
_Avoid_: event type on its own, webhook event

**Webhook audience**:
Whether a webhook subscriber can still read the record a delivery is about.
_Avoid_: visibility

**Feedback report**:
A bug report, crash report or feature request a user sends from the app. The server keeps it and forwards it to its sinks, and staff move it through statuses such as acknowledged, in progress and resolved.
_Avoid_: feedback as a countable noun, ticket; issue (the copy made in an outside tracker)

**Analytics event**:
Something a user did in the app, such as adding a game to their collection, sent without saying who they are. Only users who agreed send any.
_Avoid_: event on its own (a gathering), telemetry, tracking

**Analytics recipient**:
Who receives analytics events from a server, as shown to users when they are asked to agree. Each running analytics sink is one.
_Avoid_: recipient on its own (a share's), provider

**Sink**:
A place the server forwards feedback reports or analytics events to, such as the server's own database or, planned, an issue tracker or chat channel; choosing sinks per household is planned too.
_Avoid_: driver, destination

**Forwarding**:
Sending one feedback report to one sink, which succeeds or fails on its own.
_Avoid_: submission (the user submits the report); delivery (a webhook word)

**Redaction**:
Removing sensitive details, such as email addresses, tokens or fields the user chose to strip, from a feedback report before the server keeps it.
_Avoid_: sanitization

**Triage**:
Planned: staff reviewing a feedback report and moving it through its statuses.
_Avoid_: processing

### Plugins

**Plugin**:
A package of code installed on a server to add one kind of functionality. It acts with the authority consented to it, never by borrowing the authority of whoever triggered it.
_Avoid_: extension, integration; driver (a plugin may provide one)

**Plugin author**:
The person or group who writes and releases a plugin.
_Avoid_: publisher (a game credit), vendor

**Plugin slug**:
A plugin's permanent name on every server: its author name, a dot and the plugin's own name, such as `alice.s3-storage`.
_Avoid_: plugin id, plugin name (what people read is its display name)

**Author name**:
The first part of a plugin slug: the GitHub handle, in lowercase, of the account the plugin was first listed under. It stays when the account is renamed or the plugin changes hands.
_Avoid_: publisher, scope, namespace

**Plugin manifest**:
A plugin's own description of itself, shipped with it: who it is, its category, its features, the permissions it requests and declares, the internet addresses it contacts, its events and the shape of its settings. Everything anyone is asked to consent to is read from it.
_Avoid_: manifest on its own, metadata

**Plugin category**:
The kind of extension point a plugin fills, such as DataGateway, notification channel, storage driver or feedback sink.
_Avoid_: plugin type; category on its own

**Feature**:
A named, user-visible part of a plugin that groups the permissions it needs. For a given consent unit it works only when every permission it groups is granted.
_Avoid_: capability, capability surface, feature flag

**Plugin registry**:
An index of plugins a server can install from.
_Avoid_: registry on its own

**Official registry**:
The project's own plugin registry, present on every server from the start. It is where official plugins are installed from.
_Avoid_: default registry, bundled registry

**Registry entry**:
One plugin as a plugin registry's index lists it, with its releases on each release channel.
_Avoid_: listing, package

**Registry source**:
One plugin registry a server reads from. Every server has the official registry, which cannot be removed. A server admin can add more by the address of their index, switch any one off, and remove any but the official one. Removing or switching off a source leaves the plugins installed from it.
_Avoid_: registry on its own, source on its own

**Official plugin**:
A plugin the project's maintainers publish through the official registry, installed like any other plugin. The BoardGameGeek and IGDB DataGateways are meant to become official plugins.
_Avoid_: bundled plugin (no plugin ships inside the server), first-party, built-in

**Built-in driver**:
Code that ships inside the server and provides what a plugin could also provide, such as local disk storage or the local feedback sink. It is not a plugin.
_Avoid_: bundled plugin, built-in plugin

**Plugin artifact**:
The packaged, checksummed file one version of a plugin is distributed as. A server admin installs from one by link or by upload.
_Avoid_: package, bundle

**Plugin author CLI**:
`bge-plugin`: the command a plugin author runs to check a plugin and build its plugin artifact, using the server's own checks.
_Avoid_: toolkit on its own, SDK

**Provenance**:
Where a plugin's artifact came from: its link, checksum and registry.
_Avoid_: provenance for who maintains a permission catalog entry (say managed by), the lifecycle history, or a revocation reason

**Install**:
Adding a plugin to a server, which only server admins do. A household admin can switch on, for their household, a plugin that is already installed.
_Avoid_: household install

**Install ingress**:
The way a plugin's artifact reaches a server to be installed, by link, by upload or from a registry entry.
_Avoid_: ingress on its own (data pushed to a running plugin comes in through topics)

**Plugin scope**:
Where a plugin is switched on and configured: for the whole server, or by each household. A plugin is installed once per server whatever its scope.
_Avoid_: installation scope, enablement level; consent scope (who must consent to a permission)

**Execution mode**:
How a plugin's code is run: inside the server's own process, or in a separate process, a child of the server that Node's permission model keeps to the plugin's own folder and off the network. Data-gateway plugins run in a separate process unless a server admin overrides it. Further modes, such as remote, are added as they ship. The server decides it when read and never stores it: a server admin's override first, then a separate process where the plugin category can run there, then in-process. The plugin manifest's execution mode is only the author's request.
_Avoid_: isolation tier, tier; isolation (the separate-process mode is not a security boundary); worker, for the separate-process mode

**Plugin load record**:
What a running process writes about a plugin whose category it loads: which install, from which plugin artifact, and whether it is ready, or, for a plugin it is not running, why. Ready means the load completed and the plugin runs now: a plugin whose separate process has crashed is not ready until a new one has loaded it.

**Not running**:
A switched-on plugin that the process loading its category does not run, for a reason a restart alone does not fix, such as a separate process on a Node.js too old for it. The process writes the reason on its plugin load record, and the inventory reports it per process role, with a stable code and a plain message.
_Avoid_: not loaded, for this state (a plugin not loaded is one a restart will load)

**Plugin context**:
The deliberately narrow set of server services a plugin is handed: logging, its own settings, emitting its declared events, a read-only view of who triggered it, and an HTTP client held to its plugin manifest's outbound domains. It is the only way a plugin is meant to reach the server; nothing stops a plugin importing the server's internals directly, which is why such code is a forbidden import.
_Avoid_: capability surface, DI scope

**Plugin secret**:
A credential a plugin's settings need, such as an API key or a webhook link, declared in the plugin manifest for the server, a household or a user. It is stored encrypted, apart from the settings document, and never shown again: a response says only whether it is set and since when. It is deleted when the plugin is uninstalled.
_Avoid_: password, token on its own, credential setting

**Settings part**:
The settings a plugin manifest declares for one kind of consent unit: the server's, a household's or a user's. Each part has its own schema, its own plugin secrets and its own settings document for each unit of that kind. A plugin with no part for a kind of unit has no settings there, and a write or read of them is refused as undeclared.
_Avoid_: config section, settings block

**Forbidden import**:
Code in a plugin that reaches for the server's internals or for raw network or database access, found by a scan at install. A hit blocks the install unless whoever installs it accepts that exact import on the record, since the scan is a check for honest authors, not a sandbox.
_Avoid_: sandbox, security scan

**Advisory check**:
A look at npm's list of known security problems for the dependencies in a plugin artifact's lockfile, made when the artifact is posted or when a server admin runs it again. It leaves out development dependencies. Installing the plugin or staging it as an update needs each package with a High or Critical problem retyped, or, when the check could not run, a confirmation to go on without it.
_Avoid_: npm audit, audit (that is the audit log), vulnerability scan

**Outbound domains**:
The hosts a plugin declares it will contact, named in its plugin manifest or taken from a server setting the manifest names, which a server admin fills in. One that names a port allows that port only; one that names none allows 80 and 443. An update that adds a host, or a setting to take one from, needs approval.
_Avoid_: allowlist, network reach

**Plugin-owned storage**:
Planned: data a plugin keeps for itself, apart from the server's own records, in a simple key-value store by default and in tables of its own only if that proves too little.
_Avoid_: own tables, plugin tables

**Discovery contribution**:
Planned: information a plugin adds, according to its category, to what the server tells clients about itself.
_Avoid_: tier

**Plugin inventory**:
The list of plugins installed on a server as one viewer sees it: the server's view with operational detail, a household's view, or a user's own.
_Avoid_: catalog, installed list

**Plugin-emitted event**:
An event a plugin publishes under its own name. It may emit only the events its manifest declares.
_Avoid_: plugin event, lifecycle event

**Plugin activity**:
Counts of what a plugin did (outbound HTTP calls, emitted events, DataGateway calls, refusals) per consent unit, kept as history. Each count names what it counted, such as the host or the event, but never a household or a user.
_Avoid_: telemetry, usage stats

**Refusal**:
A plugin trying a host or port outside its outbound domains, an event its plugin manifest didn't declare, or a request the outbound HTTP policy refuses. Plugin activity counts it by reason, never by the refused host, which only the server's log keeps.
_Avoid_: blocked call

### Plugin consent

**Consent scope**:
Who must consent before a plugin may use a permission it requests: the server, a household, or each user. The plugin's author sets it per permission, and it defaults to the server.
_Avoid_: grant scope, scope type, axis; scope on its own

**Consent unit**:
The one server, household or user that gives or refuses consent to a plugin's permissions, and on whose behalf the plugin is acting at a given moment. A plugin's authority is always that of the unit it is acting for.
_Avoid_: unit on its own (in anything users read), operating unit, principal, scope

**Requested permission**:
A permission a plugin's manifest asks for. The plugin may use it only once the consent it needs is given.
_Avoid_: check, permission check

**Declared permission**:
A permission a plugin defines in its own namespace for its own features. It is always classed as low risk and is removed with the plugin.
_Avoid_: own-namespace permission, plugin-declared, plugin permission

**Required permission**:
A permission a plugin asks for and cannot work without: a server admin cannot refuse one short of uninstalling the plugin, and approving an update that requires one grants it, an earlier refusal included; a household or user cannot switch the plugin on without granting every one. A unit that later owes one keeps running on what it granted, with the plugin's state reported as review pending. Refusing an optional permission only switches off its feature.
_Avoid_: mandatory

**Consent standing**:
What a consent unit still owes a plugin under the current manifest and today's risk levels: the required permissions that do not confer and the optional ones that are off. Each says why: never asked, refused, risk raised, owed by another scope, or ungrantable, which no answer from anyone can fix until a server admin or a plugin update changes the permission. Worked out when read, never stored.
_Avoid_: late acceptance

**Consent decision**:
An answer to a plugin's request for a permission, given for the server, a household or a user: granted or denied.
_Avoid_: grant, plugin grant (for the record itself)

**Consent act**:
One recorded answer a server admin, household or user gives about a plugin: installing it or approving an update, switching it on, changing one optional permission, or reviewing what an update or a risk change left outstanding. The record keeps which version of the plugin was shown and what it showed, and is never changed afterwards. An act whose permissions' risks changed after they were shown is refused, so nobody consents to a risk they did not see.
_Avoid_: consent event, decision batch

**Pending decision**:
A permission a plugin requests that the deciding unit has not answered, or whose earlier grant no longer counts, for example because its risk has risen since. It confers nothing.
_Avoid_: undecided, never asked; pending for a staged update

**Durable denial**:
A consent decision that refuses a permission and stays refused until someone changes it.
_Avoid_: rejected grant, denied grant

**Stale consent**:
A grant given when the permission carried a lower risk level than it does now. It counts as pending until the unit consents again.
_Avoid_: stale risk, risk-stale grant

**Revocation**:
A consent decision undone without anyone choosing to undo it: the staged update a pre-consent was given to was rejected. An update never revokes a decision: one the active manifest does not request at its consent scope is kept and confers nothing, and confers again if a later manifest requests it there. A decision is never revoked because whoever gave it left or lost their role. The permission goes back to awaiting an answer, and the rejection's lifecycle event lists what it removed.
_Avoid_: invalidation; durable denial (a refusal someone chose)

**Categorical exclusion**:
The permissions no plugin may ever be granted, whatever anyone consents to, such as administering plugins or anything covering every resource type.
_Avoid_: hard exclusion

**Consent surface**:
Everything a consent unit is shown about a plugin's requested permissions: grouped by feature, marked by which are its own to decide, and showing where each stands.
_Avoid_: consent presentation, consent screen

**Critical confirmation**:
Retyping each Critical-risk permission that an install or update gives server consent to, one a server admin had refused included, or gives it again after its risk rose, to approve that install or update. Permissions households or users decide, and those already granted at their current risk, are not retyped.
_Avoid_: second factor, typed confirmation

**Unit enablement**:
A household's or user's own participation in a plugin: their on/off choice and their settings. A household creates it by switching the plugin on; a user creates theirs the same way, for a plugin that asks something of users. A client receives one of five state codes for a unit: `off` (not switched on, or no unit enablement), `on` (running with everything the plugin asks for), `review_pending` (running on what was agreed while a required permission is outstanding or a granted optional one's risk rose), `needs_configuration` (switched on but its own settings or plugin secrets no longer fit the plugin: the server's for the Server unit, a household's for a household unit, a user's for a user unit; a required plugin secret that is not set counts as not fitting) and `unavailable` (switched on, but the server cannot run it for this unit: the server switch is off, the stored manifest cannot be read, this version has no surface at the unit's scope, its settings schema cannot be used, or, for a household or user unit, the server's settings or plugin secrets do not fit this version). Beside the state code, a client receives the unit's dormancy, whether or not the unit is switched on.
_Avoid_: enablement row, anchor, enrolled, unit row

**Re-consent**:
A fresh answer a unit owes because an update made a permission newly required for it, raised its risk, or moved it to the unit's consent scope.
_Avoid_: reconsent, re-prompt

**Review pending**:
The state of a unit that is switched on and running while its consent standing lists a required permission as outstanding, or an optional permission it granted has a risk that rose. The outstanding permission can be the unit's own to answer, when it owes re-consent, or a server admin's, when the unit is waiting on the server. The plugin runs on the grants it has.
_Avoid_: suspension, suspended, suspended for consent, disabled, auto-disabled

**Pre-consent**:
Consent given ahead of an update, which takes effect when the update lands. It can only accept, and only permissions the current version does not already request. It is deleted if the update is rejected.
_Avoid_: dormant grant

### Plugin lifecycle and updates

**Server switch**:
The on/off control for a plugin across the whole server. Nothing runs for anyone while it is off, and each unit's own switch sits beneath it.
_Avoid_: kill switch, server-level switch; enabled on its own

**Dormancy**:
What keeps a plugin unit from running apart from the two switches, its own and the Server switch, until something is fixed. It is worked out each time it is read, from the plugin's active version, the server's settings and plugin secrets and the unit's own, and never stored. `unavailable` means the server cannot run the plugin for this unit: its stored manifest cannot be read, this version has no surface at the unit's scope, its settings schema cannot be used, or, for a household or user unit, the server's settings or plugin secrets do not fit this version. `needs_configuration` means the unit's own settings do not fit this version's schema, or one of its required plugin secrets is not set, and supplying settings that fit, or the missing secret, cures it: for the Server unit that is the server's settings and plugin secrets, and while they do not fit, every household and user unit reads `unavailable` until a server admin fixes them; for a household or user unit it is that unit's own settings and plugin secrets. Nobody chooses it; switching a plugin off on purpose is disabling it.
_Avoid_: dormant for consent given ahead of an update (say pre-consent)

**Served**:
A plugin unit the server runs the plugin for: the plugin is enabled and installed, the unit is switched on, and the unit is not dormant. It is what the plugin's permissions take effect under, and the state a plugin reading the settings and plugin secrets of the unit it acts for needs; otherwise that read is refused with `PLUGIN_UNIT_NOT_SERVED`, never answered with empty settings.
_Avoid_: active or live for a unit as a whole (a feature is active)

**Restart required**:
A change the server has recorded but will act on only after its next restart, such as a new active version, a plugin switched on while not loaded, a write of settings or plugin secrets to a switched-on plugin that is not loaded, a change of the execution mode a plugin runs in, or an uninstall. The server names the process role to restart.
_Avoid_: pending restart, hot reload

**Uninstalled plugin**:
What remains when a plugin is uninstalled: every consent is discarded and every unit is switched off, so a reinstall starts afresh and each unit is switched on again by whoever decides for it. Plugin secrets are deleted, so a reinstall needs each required one entered again, while the server's and units' settings are kept, unless purged, so a reinstall restores them.
_Avoid_: tombstone, deleted, removed

**Lifecycle event**:
A permanent record of one thing that happened to a plugin, recorded as its cause rather than the state it left. It is kept after uninstall and never cleaned away. There are fifteen kinds: `Installed`, `Uninstalled`, `ConfigUpdated`, `UpdateCheckCompleted`, `UpdatePending` (an update was staged), `UpdateApproved`, `UpdateRejected`, `LoadFailed`, `ConsentGiven`, `ConsentRefused`, `UnitSwitchedOn`, `UnitSwitchedOff`, `ReconsentRequested`, `Updated` (an activation left a switched-on unit owing nothing) and `ExecutionModeChanged` (a server admin set or cleared the execution mode override). Each consent act leaves exactly one, which lists the consent decisions it made, and a switch at any consent unit, the server's included, is `UnitSwitchedOn` or `UnitSwitchedOff`.
_Avoid_: plugin event, audit entry, provenance timeline

**Enabled release channels**:
The set of plugin release channels a server accepts: `dev`, `beta` and `stable`, each switched on or off by a server admin. Only `stable` is on at first, and the set is never empty. A channel can be switched on before any release is published on it. The release channel, never the version, decides whether a release is offered. A registry source may have its own set, which replaces the server's for that registry. A plugin may have extra release channels, which add to whichever of those sets applies to it and count only for that plugin, in the registry it follows.
_Avoid_: channel floor, minimum channel, train

**Update check**:
A server asking whether a newer plugin release exists for an installed plugin: it reads the plugin registry the plugin came from, asks the plugin's author at the address its plugin manifest names, or both. It only reports what it finds, and stages and installs nothing. A server admin can check at once, or turn on a scheduled check for one plugin. That check is off by default, so a self-hosted server contacts nobody on its own without being told to.
_Avoid_: update polling, phone home; check on its own

**Security advisory**:
What a plugin release says about a security problem it fixes, in the words of the plugin registry or plugin author that lists it. An update check that finds one tells each server admin, once for one advisory's text until a release that fixes it is installed. It counts on any release the server could install, the newest or not.
_Avoid_: advisory check (that is the look at npm's list), vulnerability report

**Plugin update**:
Replacing a plugin's active version with a newer one. A server runs one version of a plugin for everyone, never different versions for different units.
_Avoid_: per-unit version, version pinning

**Staged update**:
A plugin's new version, checked and waiting for approval before it goes live.
_Avoid_: pending update (pending means a consent awaiting an answer)

**Escalation**:
A change in a new plugin version that widens what the plugin can reach or changes who must consent, such as a new or newly required permission, a risk that rose, a permission moved to another consent scope, a new outside host, or new write access to the server's data. Translations and new features are not escalations.
_Avoid_: breaking change, permission escalation

**Server-gating escalation**:
An escalation the server must approve before an update can go live. An update that requires a server-scope permission a server admin refused waits for approval the same way, though that is not an escalation. A risk that rose on an optional permission the server granted does not hold the update either: approving would not answer it, so it waits for the server admin's review instead. Escalations that households or users own never wait for the server; those units go to review pending instead.
_Avoid_: blocking escalation

**Update approval**:
The server's consent to a staged update, which activates it; rejecting it discards the staged update instead.
_Avoid_: accept, grant; reject (for a refused permission)

**Activation**:
A staged update becoming the plugin's version on record. The running code switches at the next restart.
_Avoid_: activation for a feature working (say feature state) or for plugin-owned tables (say enabling them)

**Plugin rollback**:
Planned: returning a plugin to an earlier version, for the whole server and never for one unit.
_Avoid_: rollback on its own, per-household downgrade
