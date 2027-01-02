# Plugin slugs carry their author, and never change

A plugin's slug is one string: an author name, a dot and the plugin's own name, such as `alice.s3-storage`. Every plugin has an author name, official ones included: `boardgamesempire.data-gateway-igdb`. The author name is the GitHub handle, in lowercase, of the account the plugin was first listed under. From then on the slug stays the same.

The slug used to be the plugin's own name and nothing else, so all authors shared one list of names. When two of them each released an `s3-storage`, a server could run only one, and refused the other as already installed. The slug is also the key of nearly everything a server keeps about a plugin: its row, its routes, its directory, the names of its events and queues, and the permissions it declares. So its form gets harder to change with every plugin released, and none had been when this was decided. The decision was made in #1102.

- **One string, so one key.** Everything keyed by the slug still has a single key. A dot is safe in a route, a directory and an event name. Neither part can hold one, so a slug always splits back into its two parts.
- **Every plugin has an author name.** A slug without one is refused, whoever wrote the plugin.
- **The author name is a GitHub handle, in lowercase.** It may start with a digit, as a handle may. A slug with capitals is refused rather than lowercased, so a plugin has one spelling everywhere.
- **An author name is one account's.** Several people who own a plugin together list it under an organization. The plugin's registry entry can credit everyone.
- **A slug never changes.** It stays when the account is renamed and when the plugin is handed to someone else. The server already refuses an update whose slug is not the installed plugin's.

## Considered options

- **A slash between the two parts, as npm has.** Authors would know it at once. But a slash splits a route and a file path, and an event name can't hold one, so each would need an escaped form of the slug. Rejected.
- **The author and the name in two columns.** Each part could be queried alone. But every place that holds one key today would need two, and nothing needs to find plugins by author. Rejected.
- **Official plugins without an author name, as on Docker Hub.** Their slugs would be shorter. But a plugin installed by link could then take an official-looking one. Rejected.
- **A free author name, claimed once in the official registry.** An author wouldn't need a GitHub account. But the official registry would need rules for who may claim a name, and for names claimed only to keep others out. Rejected.
- **A slug that follows a renamed account or a new owner.** The author name would always be current. But every server with the plugin would have to move its directory, its permissions and everyone's consent decisions to the new slug. Rejected.

## Consequences

- The server can't prove who wrote a plugin installed by link or by upload: the author name is only what the plugin manifest says. Checking it is the official registry's job, when a plugin is first listed (#2119). When a plugin was installed from a plugin registry and a plugin artifact for it comes from anywhere else, the server says so. It does so for an uninstalled plugin too, because a reinstall takes over the settings that plugin kept.
- A new slug is a new plugin. Each server installs it fresh, and consent and settings start again. A data-gateway plugin gets a new DataGateway too. Games imported through the old one stay linked to it, so importing one again makes a second game. The old DataGateway also keeps its name, so a server admin has to rename it before the new plugin can be installed.
- An author name can outlive the handle it came from, and someone else can then take that handle. So the official registry has to tie an author name to the account, not to the handle (#2119). Who maintains a plugin now is in its registry entry, not in its slug.
- The server gives one answer for a slug that is already installed. It can't know whether the author name or the plugin's own name is the one taken, so it doesn't say.
- The author name comes right after `plugin.` in an event name. So the words the server's own `plugin.` events have there, such as `installed`, can't be author names. Any of them can be a plugin's own name.
- A plugin registry's own slug, such as `bge-official`, has no author name and keeps its own rule.
- A slug can have 104 characters, more than the 63 bytes of a Postgres table name. So a plugin manifest lists plugin-owned tables by their bare names, and the server will build the real ones (#1856, #204).
