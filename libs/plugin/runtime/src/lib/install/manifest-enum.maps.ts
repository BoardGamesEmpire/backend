import { PluginExecutionMode, PluginScope } from '@bge/database';
import type { PluginExecutionModeValue, PluginScopeValue } from '@boardgamesempire/plugin-manifest';

/**
 * Manifest scope / executionMode values (the framework-free
 * `@boardgamesempire/plugin-manifest` source of truth) → generated Prisma
 * enums. Same convention as `MANIFEST_CATEGORY_TO_PRISMA`
 * (registry/plugin-category.map.ts): each map is the ONE bridge between the
 * two vocabularies, and the bijection spec asserts totality and injectivity
 * in both directions so a value added to one side without the other fails
 * CI rather than drifting silently. The install pipeline (#59 C2) persists
 * the scope onto the `Plugin` row; the execution mode it never persists, since
 * the manifest's value is the author's request and the stored column is the
 * override only a server admin sets (#197, #579).
 */
export const MANIFEST_SCOPE_TO_PRISMA: Readonly<Record<PluginScopeValue, PluginScope>> = {
  server: PluginScope.Server,
  household: PluginScope.Household,
};

/** The manifest's requested execution mode, as the Prisma enum that also types the override (#197). */
export const MANIFEST_EXECUTION_MODE_TO_PRISMA: Readonly<Record<PluginExecutionModeValue, PluginExecutionMode>> = {
  'in-process': PluginExecutionMode.InProcess,
  'separate-process': PluginExecutionMode.SeparateProcess,
};
