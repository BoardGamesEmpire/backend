# @bge/quota

Quotas for Board Games Empire: limits an admin sets on how much of something may exist, or on how much may be made over a period. The library answers one question, "does this write fit in the quotas that apply to it?", and knows nothing of why a limit was chosen.

It ships two things:

- `QuotaService.take(...)`: a write path calls it in its transaction, to take a place in a quota or be refused.
- `QuotaService.setQuota(...)`, `getQuotas(...)` and `getHouseholdQuotas(...)`: write and read the quotas. The HTTP routes that wrap them live in `@bge/quotas`, except a household's list, which is in `@bge/household`.

> Where no quota is set there is **no limit**. A fresh install enforces nothing until someone sets a quota.

---

## Concepts

### Scopes

A quota applies to one `QuotaScope` target:

| Scope             | Target             | Example                                         |
| ----------------- | ------------------ | ----------------------------------------------- |
| `Server`          | the whole instance | total storage across everyone                   |
| `Household`       | one household      | members per household                           |
| `HouseholdMember` | one membership     | planned: a member's slice of the household pool |
| `User`            | one user           | webhook subscriptions per user                  |

### Resolution

Two independent operations, often conflated as "strictest wins":

1. **Within a scope, most-specific wins.** An _instance_ row (e.g. `Household` `hh_42`) overrides the _type-level default_ for that scope — including a disabling override (`enforced: false` → unlimited for that scope). The default is a row whose target is the whole scope class, stored under the sentinel `scopeId` `'*'` and surfaced as `scopeId: null`.
2. **Across scopes, every applicable scope is an independent ceiling.** A write is checked against each scope the resource is _measured_ in; usage is computed **per scope** and the write must satisfy every _hard_ constraint. This is stronger than `min(limit)` because usage differs per scope. The reported binding constraint is the one with least headroom (hard violations first).

In effect: set **one** `Server` quota, or one default per scope, and everyone is limited; set an instance row to override; because each scope is its own ceiling, a narrower scope can only ever _tighten_ a server- or tier-set ceiling, never raise it. A household admin is meant to tighten through a `HouseholdMember` sub-limit; that is planned, since no resource is measured in that scope yet and `setQuota` rejects a row there.

### Totals and rolling quotas

A quota resource is one of two kinds, fixed in code:

- A **total** limits how much exists, such as storage used. Deleting some makes room.
- A **rolling quota** limits how much is made over a period, such as invites sent (#1934). Room comes back with time: what was made stops counting once it is a whole period old. Undoing it first, by revoking an invite for example, frees nothing.

A rolling quota's `period` is `Day` (the last 24 hours), `Week` (the last 7 days) or `ThirtyDays` (the last 30 days), always counted back from now. Each quota has its own, so a user's quota can count over a day while their household's counts over a week. A total has none: its `period` is null.

### Soft, hard and enforced

- `enforced: false`: the quota is switched off. Its row is kept and limits nothing.
- `softOverage: true`: a write past the limit goes ahead, and raises a `quota.soft_overage.v1` event **every** time.
- `softOverage: false`, the default: a write past the limit is refused.

---

## Setup

`QuotaModule` provides and exports `QuotaService` + `QuotaResourceRegistry`. Import it wherever you enforce a quota:

```ts
import { QuotaModule } from '@bge/quota';

@Module({
  imports: [QuotaModule],
  // ...
})
export class HouseholdModule {}
```

`EventEmitter2` is expected from the app's global `EventEmitterModule` (used to emit `quota.updated.v1` / `quota.soft_overage.v1`).

---

## Enforcing a quota (`take`)

Call `take(resource, amount, ctx, tx)` inside the transaction that makes the write, just before it. It locks the quotas that apply, measures them, and throws `QuotaExceededException` (402) when a hard one has no room, which rolls the transaction back. Because the lock is held until commit, two requests can't both take the last place.

```ts
import { QuotaService } from '@bge/quota';

const { invite, softOverages } = await this.databaseService.$transaction(async (tx) => {
  const softOverages = await this.quotas.take('event_invite_count', 1n, { userId: inviterId }, tx);
  const invite = await tx.invite.create({ data });

  return { invite, softOverages };
});

// After the commit, so a write that rolled back warns nobody.
this.quotas.emitSoftOverages(softOverages);
```

- `amount` is a `bigint`: `1n` for one record, a number of bytes for storage. A negative one is refused with 400.
- Take everything a request needs **at once**. A create that sends five invites takes `5n`, so its refusal says when all five would fit.
- `ctx.userId` is required. Pass `householdId` or `householdMemberId` when the write counts for one. A scope whose id is missing is skipped.
- `take` returns the soft quotas the write went past. Pass them to `emitSoftOverages` once the transaction has committed.
- A resource that nothing can measure yet makes it **throw** a plain error, since no write path should be calling it.

Two methods sit beside it, and both answer with a `QuotaCheckResult` rather than throwing on a refusal:

- `consume(...)` is `take` without the throw, for a caller with work of its own to do on a refusal.
- `check(...)` takes no lock, so it is **never enough before a write**: two requests can both pass it. Use it to refuse early, as an upload does before it receives the bytes. It emits soft overages itself.

### The result

`QuotaCheckResult` is one of two shapes, told apart by `allowed`:

- `allowed: true`: `scope`, `limit` and `currentUsage` describe the quota with the least room left, and are null when none applied.
- `allowed: false`: the same three describe the refusing quota with the least room, and are never null. `period` is that quota's, and `nextPlaceAt` is when the same request could pass.

Both carry `constraints`, one entry for each quota that applied, and `softOverages`.

### The refusal

`QuotaExceededException` answers 402 with the code `QUOTA_EXCEEDED`, a sentence that names the resource, and the fields `resource`, `scope`, `limit`, `currentUsage` and `attemptedAmount`. Amounts are strings, because JSON can't carry a `bigint`.

A rolling quota's refusal adds two more. A total's has neither.

- `period`: the period of the quota it names.
- `nextPlaceAt`: when the same request would fit, if nothing else is made meanwhile. When several quotas refuse, it is the latest of their times, because at an earlier one another would still refuse; so it can belong to a quota other than the one named. It is null when waiting can't help, because the request asks for more than a whole limit.

---

## Managing quotas (`setQuota` / `getQuotas` / `getHouseholdQuotas`)

These are normally reached over HTTP (`PATCH /api/quotas/:scope/:scopeId/:resource`, `GET /api/quotas` and `GET /api/households/:householdId/quotas`), but the service methods are the programmatic entry points. Each acts as the current actor, so none takes an actor id or abilities.

```ts
// Set a default quota of 5 GiB of storage for every user (the User scope's default).
// publicScopeId = null addresses the type-level default (stored as '*').
await quotas.setQuota(QuotaScope.User, null, 'storage_bytes', { limit: '5368709120' });

// Override one household to 25 members, with a note.
await quotas.setQuota(QuotaScope.Household, 'hh_42', 'household_member_count', {
  limit: '25',
  description: 'Board game café — larger group',
});

// Let every user send 50 household invites a week.
await quotas.setQuota(QuotaScope.User, null, 'household_invite_count', {
  limit: '50',
  period: QuotaPeriod.Week,
});

// Partial update: change only enforcement, leave the limit untouched.
await quotas.setQuota(QuotaScope.Household, 'hh_42', 'household_member_count', { enforced: false });
```

Notes:

- **`limit` is required to create**, optional to update. A limit-less call on a non-existent row is rejected; on an existing row it patches only the fields you pass.
- **`bigint` crosses every boundary as a decimal string** (`limit: '5368709120'`) — JSON can't carry `bigint` losslessly. `QuotaView.limit` comes back as a string too.
- **`period` is only for a rolling quota.** Left out, a new quota takes its resource's default and an existing one keeps its own. One on a total is refused with 400 `QUOTA_PERIOD_NOT_APPLICABLE`.
- The `scope` must be one the resource declares in `applicableScopes`, otherwise the write is rejected (a quota at a scope nothing measures would limit nothing).
- `setQuota` re-authorizes the **concrete row** inside its transaction (the controller's type-level `PoliciesGuard` can't see conditions), so a household admin can't write a `Server` or other-household row even though they pass the guard.

Both lists answer one page as `{ rows, total }`, clipped to what the current actor may read:

- `getQuotas(query)` lists the quotas that belong to no household: server and user quotas, and every default. `query` is a `ListQuotasQueryDto`, so it can also filter by `scope` and `resource`. A household owner or admin gets an empty page.
- `getHouseholdQuotas(householdId, query)` lists the quotas that limit one household: its own, its members', and the household default for each resource it has no quota of its own on. It picks the default by the rule under [Resolution](#resolution), the one `check()` and `consume()` use, so the limit listed is the one a refusal names. An own quota that is switched off still hides the default. A default's `description`, `createdById` and `updatedById` are null in this list.

---

## The quota resources

| Resource                     | Kind    | Unit  | Scopes                | Default period | Enforced |
| ---------------------------- | ------- | ----- | --------------------- | -------------- | -------- |
| `household_member_count`     | Total   | Count | `Household`           |                | yes      |
| `webhook_subscription_count` | Total   | Count | `User`                |                | yes      |
| `storage_bytes`              | Total   | Bytes | `Server`, `User`      |                | yes      |
| `plugin_install_count`       | Total   | Count | `Server`, `Household` |                | not yet  |
| `household_invite_count`     | Rolling | Count | `User`, `Household`   | `Day`          | yes      |
| `event_invite_count`         | Rolling | Count | `User`                | `Day`          | yes      |
| `event_count`                | Rolling | Count | `User`, `Household`   | `ThirtyDays`   | yes      |
| `household_count`            | Total   | Count | `User`                |                | yes      |
| `collection_entry_count`     | Total   | Count | `User`                |                | yes      |

`GET /api/quotas/resources` serves this table to anyone who may read quotas, so a client needs no copy of it (#1922).

`webhook_subscription_count` counts the webhook subscriptions a user created that are neither deleted nor off (#1253). One disabled by its owner, or by failed deliveries, frees its place; reactivating it takes the place back, and past a hard quota is refused like a create.

`household_invite_count` counts, at `User` scope, the invites the inviter sent. At `Household` scope it counts the invites the household made: one sent directly counts from when it was sent, and a member's invite that waits for approval (#166) counts from its approval. So proposals an owner never approves take none of the household's places, and an approval past a hard quota is refused. A counted invite counts whatever its status since, so revoking one frees no place. A withheld invite (#278) counts too: leave it out, and the room the inviter has left would show which of their invites were withheld.

`event_invite_count` counts the event invites a user sent (#742), whatever their status since. Creating an event with invitees takes a place for each of them at once.

`event_count` counts, at `User` scope, the events a user created and, at `Household` scope, the events created in the household, whoever created them (#1932). Every one counts, so cancelling, archiving or deleting an event frees no place.

`household_count` counts the households a user created that aren't deleted (#1931). Who owns one now doesn't matter, so an ownership transfer changes nobody's count. Restoring a deleted household counts it again: its founder is refused past a hard quota, and the household stays deleted. Another owner or server staff can restore it all the same, which may leave the founder over their limit.

`collection_entry_count` counts the entries in a user's collection that aren't removed (#1933), however many copies each has. One game on two platforms is two entries. A new entry takes a place, and so does a removed one that comes back, whether the game is added again, a copy is added or restored, or a take-back is undone. Nothing else asks it, so a user over a lowered limit can still edit, rate and add copies to the games they own.

A resource that isn't enforced yet has no way to be measured. A quota on it can be set ahead, and limits nothing until the model it would measure exists.

### Adding a resource

1. Add its key to `QUOTA_RESOURCES` in `constants/quota-resource.ts`. The compiler then asks for the next two.
2. Add its facts to `QUOTA_RESOURCE_TRAITS` in `constants/quota-resource-traits.ts`: its kind, unit, scopes and, for a rolling one, its default period.
3. Add its sentence to `QUOTA_EXCEEDED_MESSAGE` in `exceptions/quota-exceeded.exception.ts`, and to `errors.quota.exceeded` in the English catalog.
4. Define it in `QuotaResourceRegistry`, with how it is measured. The registry's spec fails until every key is there.

How a **total** is measured is one function of the target. For `Server`, the target's id is the sentinel `'*'`: count across the whole server and ignore it.

```ts
[
  'household_member_count',
  {
    key: 'household_member_count',
    ...QUOTA_RESOURCE_TRAITS.household_member_count,
    usage: this.countHouseholdMembers.bind(this),
  },
],

// ...
private async countHouseholdMembers(_scope: QuotaScope, scopeId: string, db?: QuotaExecutor) {
  const client = db ?? this.databaseService;
  const count = await client.householdMember.count({ where: { householdId: scopeId } });
  return BigInt(count);
}
```

How a **rolling** resource is measured is a `RollingUsageProvider`, with two methods over the same rows: `count`, how many were made after `since`, and `countedAt`, when the one at a given position was, which `nextPlaceAt` is worked out from. Neither knows the period; the service works out `since` from it. Give the column they read an index that starts with the scope's id.

Always read through the `db` you are handed. It is the caller's transaction, and another connection wouldn't see the rows that transaction has written.

---

## Events

Emitted on `EventEmitter2`:

| Event                   | Constant                  | When                                                                        |
| ----------------------- | ------------------------- | --------------------------------------------------------------------------- |
| `quota.updated.v1`      | `QuotaEvents.Updated`     | a quota is created or changed (auditable)                                   |
| `quota.soft_overage.v1` | `QuotaEvents.SoftOverage` | a write went past a soft quota; `take()`'s caller emits it after the commit |

Payloads carry `bigint` fields as strings and surface `scopeId` as `null` for defaults. The full change history with actor lives in the audit log (#57) via the auditable `quota.updated.v1` event — the `createdById` / `updatedById` row columns are current-state attribution, not a history substitute.

---

## Authorization

CASL is DB-driven (`Permission` rows, Mustache-templated conditions). Server admins get unconditional `manage`/`read` on `Quota`; household admins (and owners) get `manage` on `{ scope: 'HouseholdMember', householdId: '{{ householdId }}' }` plus `read` on their household's rows, which they list with `getHouseholdQuotas`. That list also shows them the defaults that limit the household, after a check that they may read the household's quotas; no permission covers the default rows themselves. Because the controller guard is type-level, instance authorization is enforced in `setQuota` via `accessibleBy(ability, manage)` against the upserted row inside the transaction — an unauthorized target rolls the write back with `ForbiddenException`.

---

## Testing

The service resolver is tested against a controllable registry stub so resolution logic stays isolated from the concrete usage SQL (which the registry's own spec covers against `MockDatabaseService`):

```ts
const registry = { has: jest.fn(), require: jest.fn(), requireEnforceable: jest.fn() };

const moduleRef = await createTestingModuleWithDb({
  providers: [
    QuotaService,
    { provide: QuotaResourceRegistry, useValue: registry },
    { provide: EventEmitter2, useValue: { emit: jest.fn() } },
  ],
});

// drive a single-scope resource with a fixed usage, then assert on check()
registry.requireEnforceable.mockReturnValue({
  key: 'storage_bytes',
  ...QUOTA_RESOURCE_TRAITS.storage_bytes,
  usage: async () => 5n,
});
db.quota.findMany.mockResolvedValue([
  { scope: QuotaScope.User, scopeId: 'user_1', limit: 5n, softOverage: false, enforced: true, period: null },
]);

await expect(service.check('storage_bytes', 1n, { userId: 'user_1' })).resolves.toMatchObject({ allowed: false });
```

---

## API surface

- `QuotaService`: `take`, `consume`, `check`, `emitSoftOverages`, `getQuotas`, `getHouseholdQuotas`, `setQuota`
- `QuotaResourceRegistry`: `has`, `require`, `requireEnforceable`, `keys`
- `QuotaExceededException`: the 402, with the refusing quota's figures
- Constants: `QUOTA_RESOURCES`, `QUOTA_RESOURCE_TRAITS`, `QUOTA_KINDS`, `QUOTA_UNITS`, `QUOTA_PERIOD_MS`, `DEFAULT_SCOPE_ID`, `QuotaEvents`
- Helpers: `isQuotaResource`, `periodOf`, `rollingPeriod`
- DTOs and views: `SetQuotaDto`, `ListQuotasQueryDto`, `QuotaView`, `QuotaResponseDto`
- Serialization: `toPublicScopeId`, `toStorageScopeId`, `toQuotaView`, `toHouseholdQuotaView`
- Types: `QuotaCheckContext`, `QuotaCheckResult`, `QuotaAllowance`, `QuotaRefusal`, `QuotaConstraint`, `QuotaResourceDefinition`, `QuotaUsageProvider`, `RollingUsageProvider`, `QuotaUpdatedEvent`, `QuotaSoftOverageEvent`
