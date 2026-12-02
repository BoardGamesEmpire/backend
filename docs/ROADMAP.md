# Roadmap: proposed ordering

## Phase 0 — preparatory (weeks, in parallel with current work)

1. ~~#57 Phase 1 (audit log groundwork: Actor discriminated union, CLS migration, event meta). Touches everything; cheapest when done early; unblocks correct actor modeling for everything that follows.~~ Primitives + populators landed in #80; emit-site migration (event, game-import, auth, gateway-registry now emit `MutationEvent` subclasses with actor read from CLS) completed alongside Phase 2.
2. ~~#72 OpenTelemetry in core. Same logic — retrofit pain is real, observability you don't have when you need it is worse.~~ Completed in #82 with Prisma metrics deferred [#81](https://github.com/BoardGamesEmpire/board-games-empire-backend/issues/81). Prisma metrics completed in #93

These two can land alongside whatever else is in flight; they're cross-cutting prep, not standalone features.

## Phase 1 — foundations with immediate user value

3. ~~#55 SafeHttpService. Tiny, blocks #56.~~ Completed in #83.
4. ~~#56 Webhook subscriptions. Standalone primitive, immediately useful, exercises SafeHttpService end-to-end.~~ Completed in #88.
5. ~~#69 Quota primitive. Lands before storage so quota checks are in MediaObject create from day one (retrofit pain).~~ Completed in #91.
6. ~~#58 MediaObject + StorageDriver + LocalDiskDriver. Foundation; usable without plugin loader.~~ Completed across #95, #96, #97, #99, #104
7. ~~#68 AbilityService. Lands with user/apiKey/system dispatch; plugin dispatch added later. Existing services start migrating opportunistically.~~ Completed in #92.
8. ~~#57 Phase 2 (audit log table + listener). Now that Phase 1 prep is everywhere, the listener has substrate to work against.~~ Completed: `@bge/audit-log` (`onAny` persistence listener in all four emitting apps, `AuditLog` table with denormalized actor columns, `read:audit_log` admin endpoint, `SystemSetting.auditLogRetentionDays` soft-delete sweep in the worker, deduped admin notification for unattributed emissions).

## Phase 2 — feedback module completes

9. ~~Feedback module (#77) — finish, defining FeedbackSink interface inline. Local sink ships as the built-in implementation.~~ Completed in #77: `@bge/feedback` (`POST /feedback/reports`, persistence, server-side redaction, retention sweep, permission-based feedback bans, `feedback.report.submitted` event, and the `FeedbackSubmission` audit model). The report shape generalized beyond bugs to `Bug | Crash | FeatureRequest`.
10. ~~#70 FeedbackSink — formalize the interface that already exists from step 9. Mostly documentation + the eventual plugin-category wiring.~~ Completed: new `@bge/queue-feedback` lib — `FeedbackSink` contract (`submit`, optional category filter, deferred `syncStatus`), `FeedbackSinkRegistry` (index-by-slug, fail-loud), built-in `LocalDatabaseSink`, and BullMQ fan-out (producer in the API — which gained a `BullModule` root — consumer on `ActorAwareWorkerHost` in the worker) with one `FeedbackSubmission` per (report, sink), per-sink failure isolation, and a `@@unique([feedbackReportId, sinkSlug])` backstop. See [docs/FEEDBACK.md](FEEDBACK.md). Deferred to follow-up issues: per-household sink selection + `HouseholdFeedbackSinkConfig` (blocked on #59), sink auto-disable, `syncStatus()` implementation, and a reaper for stalled-`Pending` submissions.

## Phase 3 — plugin loader (extraction, not invention)

11. #62 Streaming + tus. Doesn't depend on plugins; can slot earlier if media uploads are user-pressing.
12. #59 Plugin loader. Generalizes lifecycle over the three shapes that now exist: DataGateways, storage drivers, feedback sinks. No plugin ships inside the server: DataGateways become official plugins installed from the official registry (#194; the registry is #84, seeded on every server), while local disk storage and the local feedback sink stay built-in drivers, which plugins can add to.
13. #60 Permission risk + selective grants. Tightly coupled to #59; lands immediately after.
14. #68 plugin dispatch — add the plugin actor kind to AbilityService now that PluginAbilityFactory exists.

## Phase 4 — first new plugin

15. #61 S3 storage driver plugin. Validates the abstraction with one real out-of-tree consumer. Expect this to surface design flaws in #59; fix them here before the next plugin.

## Phase 5 — second wave plugins

16. #66 NotificationChannel + Discord plugin. Higher value than further infrastructure work; reactive plugin pattern, simpler than media integrations.
17. #67 Plugin activity: counts of what each plugin does, per consent unit. It builds on the hooks that exist today (the plugin HTTP client, the emit publisher and DataGateway driver calls), so it doesn't wait for the plugins above (#67's lock, 2026-12-01). Anomaly alerting, which needs real traffic for its baselines, moved to #1638.
18. #74 CalendarSync category + first provider plugin. High user value once events are mature.

## Phase 6 — media integrations

19. #64 MediaReference + MediaIntegrationDriver.
20. #65 Paperless plugin (or Immich, whichever comes first).

## Phase 7 — observability layer & remaining infrastructure

21. #73 Sentry plugin. Layered on OTel; lower priority since OTel already gives most teams what they need.
22. #63 Storage migration service. Defer until a real user actually wants to migrate from local-disk to S3.
23. #71 BackupSink + built-in local backup. Critical for production self-hosters, but most early users can lean on Postgres dumps + filesystem backup of the storage dir until then.

## Phase 8 — speculative / opportunistic

24. #75 RecommendationEngine. Genuinely cool, no urgent demand; ships when you want it.
25. Client #19 SDUI. Don't start until you have a backend plugin needing UI extension AND the BGE widget library has shape. Likely Phase 5+ on the client side.
