# plugin-manifest

This library was generated with [Nx](https://nx.dev).

## Building

Run `nx build plugin-manifest` to build the library.

## Running unit tests

Run `nx test plugin-manifest` to execute the unit tests via [Jest](https://jestjs.io).

## Outbound domains

`network.outboundDomains` lists the hosts a plugin may reach (#1293). An entry
is one of:

- **A host**: a lowercase DNS name with at least one dot, such as
  `api.example.com`, or that name with a port, `api.example.com:8443`. No
  scheme, path, wildcard or IP address.
- **A setting**: `{ "setting": "address" }` names a string property of the
  server settings schema (`config.server.schema`) whose `format` is `uri` or
  `hostname`. The plugin may reach the host a server admin enters there, and
  nothing while it is empty. That host may be a single name or an IP address.
  A plugin secret can't be named.

A port allows that port only; an entry without one allows 80 and 443 (#1332).
In a setting, a port written out counts even when it is the scheme's own:
`https://nas:443` allows 443 only. An empty list means the plugin reaches
nothing.

The outbound HTTP policy applies on top, so a private address must be allowed
there as well.

## Settings and secrets

A manifest's `config` has one optional part for each kind of consent unit
(#581):

- `server`: the server's settings, which a server admin writes.
- `household`: each household's settings, written by its admins. Only a
  household-scope plugin may have this part.
- `user`: each user's own settings. Only a plugin that requests a permission
  at user scope may have this part, since a user switches a plugin on by
  accepting those requests.

Each part has a `schema` (a JSON Schema, draft 2020-12, that the settings
document must fit) and a `secrets` list. The `household` and `user` parts also
have `required`: when it is `true`, a first switch-on must bring settings.
Leave a part out when that kind of unit has nothing to set; nothing can be
written there, and nothing is judged. `config` itself may be left out.

```json
"config": {
  "server": {
    "schema": {
      "type": "object",
      "properties": { "channelName": { "type": "string" } }
    },
    "secrets": [
      {
        "name": "webhookUrl",
        "label": { "en": "Discord webhook URL" },
        "description": { "en": "Server Settings, Integrations, Webhooks, Copy Webhook URL." },
        "required": true
      }
    ]
  }
}
```

A secret is a credential the server stores encrypted, apart from the settings
document. Its value is never shown again: a response says only whether it is
set and when it last changed. Each declaration has a `name`, a `label`, an
optional `description` and `required`. A unit whose required secret is not
set needs configuration.

- A name is camelCase (`^[a-z][a-zA-Z0-9]*$`), unique within its part, and
  never also a property of that part's schema.
- `label` and `description` follow the manifest's localization rules: a
  string, or a map that includes the server's default locale.
- A value is a non-empty string of at most 4096 characters.

A credential belongs in `secrets`, never in a schema: a Discord webhook URL is
one. A settings document is recorded whole in the audit log and in events, and
a secret's value is recorded nowhere.

Plugin code reads them through its context (#581, #228):

- `context.config.current()` and `context.secrets.current()` return the
  server's settings and secrets.
- `context.config.unit()` and `context.secrets.unit()` return those of the
  household or user the plugin is acting for, read again on every call. For
  the Server unit they return what `current()` does. A household or user
  whose kind has no part in `config` holds no settings there, and gets `{}`.
- They reject with `PluginUnitNotServedError` from
  `@boardgamesempire/plugin-contract`, never with empty settings, when the
  unit the plugin is acting for is not served: a server admin switched the
  plugin off or uninstalled it, the household or user switched it off or
  never switched it on, or its settings or the server's need configuration.
  Its `code` is the stable `PLUGIN_UNIT_NOT_SERVED`, and its `scopeType`, a
  `PluginUnitKind`, names the kind of unit (`Server`, `Household` or `User`).
  They reject the same way when called outside the plugin's own actor scope,
  where there is no unit to name and `scopeType` is `null`.

A secret that no longer decrypts is left out of the record, so check that a
secret is there before using it.

### Reserved names

Some names can never be used, and validation refuses a manifest that uses
them:

- A setting, a top-level property of a part's `schema`, may not be named
  `constructor`, `__proto__` or `prototype` (`SETTING_NAME_RESERVED`). The
  server removes keys with those names from every request body before
  anything reads it, so a setting by one of them could never be written, and
  a document that requires one could never fit.
- A secret may not take those three names either, nor any name every
  JavaScript object inherits, such as `toString`, `valueOf` or
  `hasOwnProperty` (`SECRET_NAME_RESERVED`). The first three could never be
  sent, for the same reason; an inherited name would shadow a member of the
  object that holds a plugin's secrets.
- A secret may not share its name with a property of the same part's schema
  (`SECRET_NAME_SHADOWS_SETTING`): a value belongs in one or the other.
