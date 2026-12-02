/**
 * Retention entrypoint: `@bge/plugin/retention`.
 *
 * Kept out of `src/index.ts` because the worker, which only deletes expired
 * plugin activity buckets (#67), must not load the rest of this library: the
 * loader, installer and static analysis come in with the main entrypoint, and
 * the worker bundle (no tree shaking) would carry and evaluate all of them.
 * Everything here reaches only `@bge/actor-context` and `@bge/database`.
 */
export * from './lib/activity/plugin-activity-retention.module';
export * from './lib/activity/plugin-activity-retention.service';
