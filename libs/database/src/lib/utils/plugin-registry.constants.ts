/**
 * The official plugin registry (#1097): the one registry source every server
 * has. The seed restores these fields at every boot, so a release can move the
 * index URL, and a trigger keeps the row from being deleted. The index lives in
 * `BoardGamesEmpire/plugin-registry` (#1098).
 */
export const OFFICIAL_REGISTRY_SOURCE = {
  indexUrl: 'https://raw.githubusercontent.com/BoardGamesEmpire/plugin-registry/master/registry/index.json',
  name: 'Board Games Empire official registry',
  slug: 'bge-official',
} as const;
