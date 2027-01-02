import type { ReleaseRegion } from '@bge/database';
import { DatabaseService, PlatformType, retryOnConflict } from '@bge/database';
import { LanguageLinkService } from '@bge/language';
import { VocabularyLinkService } from '@bge/vocabulary';
import type { GameData, GameReleaseData, LanguageData, PlatformData } from '@boardgamesempire/proto-gateway';
import { Injectable, Logger } from '@nestjs/common';
import { toEditionKey, toPlatformType, toReleaseDate, toReleaseRegion, toReleaseStatus } from './helpers';
import { ReleaseGraphResolver } from './release-graph.resolver';

export type PlatformGameMap = Map<string, string>;

/**
 * A release of one import, as it is stored. applyParentHierarchy finds the
 * parents among these, once every one of them has an id.
 */
interface StoredRelease {
  editionKey: string;
  id: string;

  /** True when the platform game had it already and this import only fills (#927). */
  isKept: boolean;

  region: ReleaseRegion;
}

interface ReleaseToStore {
  editionKey: string;
  platformGameId: string;
  region: ReleaseRegion;
  release: GameReleaseData;
}

@Injectable()
export class PlatformUpsertService {
  private readonly logger = new Logger(PlatformUpsertService.name);

  constructor(
    private readonly db: DatabaseService,
    private readonly languageLinks: LanguageLinkService,
    private readonly releaseGraphResolver: ReleaseGraphResolver,
    private readonly vocabulary: VocabularyLinkService,
  ) {}

  /**
   * The Platform record the DataGateway's platform resolves to, through the
   * shared vocabulary resolver (#718): its link, else a platform of the same
   * slug, else a new one, or null while its link is Pending or Ignored.
   */
  resolvePlatform(data: PlatformData, gatewayId: string): Promise<string | null> {
    return this.vocabulary.resolveForImport('platform', gatewayId, {
      externalId: data.externalId,
      name: data.name,
      abbreviation: data.abbreviation,
      platformType: toPlatformType(data.platformType),
    });
  }

  /**
   * Creates or updates PlatformGame records for each platform in the list.
   * Returns a map of Platform.id → PlatformGame.id for use by downstream
   * methods (e.g. upsertReleases).
   *
   * Capabilities are inferred from platform type and game data:
   *   - Tabletop: supportsLocal=true, hasRealtime=true
   *   - All: supportsSolo derived from minPlayers <= 1
   *   - Digital platforms: conservative defaults (false) until enrichment
   *
   * Respects frozenAt — skips updates for frozen PlatformGame records.
   *
   * With `keepExisting`, a platform game the game already has keeps its
   * capabilities and only missing ones are created. That is an import through a
   * DataGateway that isn't the game's first: one that sends no player count
   * would turn off a solo play the first one knew of (#927).
   */
  async upsertPlatformGames(
    gameId: string,
    platforms: PlatformData[],
    gameData: GameData,
    gatewayId: string,
    { keepExisting }: { keepExisting: boolean },
  ): Promise<PlatformGameMap> {
    const map: PlatformGameMap = new Map();

    for (const platformData of platforms) {
      const platformId = await this.resolvePlatform(platformData, gatewayId);
      if (!platformId) {
        // Its link waits for review or was ignored, so the game has no
        // PlatformGame on it until a re-import after the link is settled.
        this.logger.debug(
          `Leaving out platform ${platformData.externalId} of DataGateway ${gatewayId}: its link isn't Resolved`,
        );
        continue;
      }

      const platformType = toPlatformType(platformData.platformType);
      const capabilities = this.inferCapabilities(platformType, gameData);

      const existingPlatformGame = await this.db.platformGame.findUnique({
        where: { gameId_platformId: { gameId, platformId } },
        select: { id: true, frozenAt: true },
      });

      if (existingPlatformGame && (keepExisting || existingPlatformGame.frozenAt)) {
        this.logger.debug(`Left the capabilities of PlatformGame id=${existingPlatformGame.id} as they are`);
        map.set(platformId, existingPlatformGame.id);
        continue;
      }

      // Another import can have created it since the look above. With nothing
      // to update, Prisma looks and then inserts, so a lost race is refused,
      // and the second run finds the winner's.
      const platformGame = await retryOnConflict(() =>
        this.db.platformGame.upsert({
          where: { gameId_platformId: { gameId, platformId } },
          create: {
            gameId,
            platformId,
            ...capabilities,
          },
          update: keepExisting ? {} : capabilities,
          select: { id: true, frozenAt: true },
        }),
      );

      map.set(platformId, platformGame.id);
    }

    return map;
  }

  /**
   * Resolves proto LanguageData to a canonical LanguageTag id through this
   * gateway's LanguageGatewayLink rows (hybrid unknown-language policy).
   * Returns null when the value is pending review, unresolved, or ignored —
   * the association is skipped and a re-sync attaches it once reviewed.
   */
  async resolveLanguageTag(data: LanguageData, gatewayId: string): Promise<string | null> {
    return this.languageLinks.resolveLanguageData(gatewayId, {
      ietfTag: data.ietfTag,
      iso6393: data.iso6393,
      iso6391: data.iso6391,
      name: data.name,
    });
  }

  /**
   * Upserts all GameRelease rows from the proto releases list and applies
   * edition hierarchy in a second pass.
   *
   * Algorithm:
   *   1. Group incoming releases by their resolved PlatformGame.id
   *      (via the platformGameMap)
   *   2. For each PG batch, pre-resolve parent map via
   *      ReleaseGraphResolver.
   *   3. Upsert each release on (platformGameId, editionKey, region), and its
   *      language associations.
   *   4. Apply parentReleaseId from the parent map.
   *
   * Releases targeting an unresolved Platform (no entry in platformGameMap)
   * are skipped with a warning — preserving the existing behavior.
   *
   * With `keepExisting`, a release the platform game already has under the same
   * edition key and region is left as it is, and only gets languages when it has
   * none (#927). A release another import stores meanwhile counts as one it
   * already had. Edition keys aren't scoped to a DataGateway, so such a release
   * may be another one's, even another edition.
   */
  async upsertReleases(
    platformGameMap: PlatformGameMap,
    releases: GameReleaseData[],
    gatewayId: string,
    { keepExisting }: { keepExisting: boolean },
  ): Promise<void> {
    if (releases.length === 0) {
      return;
    }

    const releasesByPG = await this.groupReleasesByPlatformGame(platformGameMap, releases, gatewayId);
    for (const [platformGameId, batch] of releasesByPG.entries()) {
      const parentMap = this.releaseGraphResolver.preResolve(batch);
      const stored: StoredRelease[] = [];

      for (const release of batch) {
        const editionKey = toEditionKey(release.externalId);
        const region = toReleaseRegion(release.localizations);

        const toStore = { editionKey, platformGameId, region, release };
        const { hasLanguages, id, isKept } = keepExisting
          ? await this.createMissingRelease(toStore)
          : { ...(await this.upsertSingleRelease(toStore)), hasLanguages: false, isKept: false };

        stored.push({ editionKey, id, isKept, region });
        if (!hasLanguages) {
          await this.upsertReleaseLanguages(id, release.languages ?? [], gatewayId);
        }
      }

      await this.applyParentHierarchy(stored, parentMap);
    }
  }

  /**
   * Groups proto releases by the resolved PlatformGame.id from the supplied
   * map. Releases whose Platform is unresolvable are dropped with a warning.
   *
   * Also detects duplicate (editionKey, region) pairs within a single
   * PlatformGame's batch — the second and later occurrences will overwrite
   * earlier upserts on the unique constraint, which can quietly destroy
   * data when a gateway emits the same edition under different metadata.
   */
  private async groupReleasesByPlatformGame(
    platformGameMap: PlatformGameMap,
    releases: readonly GameReleaseData[],
    gatewayId: string,
  ): Promise<Map<string, GameReleaseData[]>> {
    const grouped = new Map<string, GameReleaseData[]>();
    const seenByPG = new Map<string, Set<string>>();

    for (const release of releases) {
      if (!release.platform) {
        this.logger.warn(`Skipping release editionKey=${release.externalId} — missing platform`);
        continue;
      }

      const platformId = await this.resolvePlatform(release.platform, gatewayId);
      if (!platformId) {
        this.logger.debug(
          `Skipping release editionKey=${release.externalId}: the link to platform ${release.platform.externalId} isn't Resolved`,
        );
        continue;
      }

      const platformGameId = platformGameMap.get(platformId);

      if (!platformGameId) {
        this.logger.warn(`No PlatformGame found for platformId=${platformId} during release upsert — skipping release`);
        continue;
      }

      const editionKey = toEditionKey(release.externalId);
      const region = toReleaseRegion(release.localizations);
      const dedupKey = `${editionKey}:${region}`;

      const seen = seenByPG.get(platformGameId) ?? new Set<string>();
      if (seen.has(dedupKey)) {
        this.logger.warn(
          `Duplicate (editionKey=${editionKey}, region=${region}) within import batch ` +
            `for platformGameId=${platformGameId}; later occurrence will overwrite earlier ` +
            `via upsert. If this represents a legitimate distinct release (reprint, ` +
            `regional publisher split), the GameRelease unique constraint needs revisiting.`,
        );
      }

      seen.add(dedupKey);
      seenByPG.set(platformGameId, seen);

      const bucket = grouped.get(platformGameId) ?? [];
      bucket.push(release);
      grouped.set(platformGameId, bucket);
    }

    return grouped;
  }

  /**
   * Performs the upsert for a single release. Edition fields are written
   * on both create and update paths — gateways are the source of truth
   * for edition-name / release-year / overrides, and re-imports should
   * pick up corrected values upstream.
   *
   * parentReleaseId is intentionally not set here; it's applied in the
   * second pass via applyParentHierarchy after all releases are persisted.
   */
  private upsertSingleRelease({
    editionKey,
    platformGameId,
    region,
    release,
  }: ReleaseToStore): Promise<{ id: string }> {
    const fields = releaseFields(release);

    return this.db.gameRelease.upsert({
      where: {
        platformGameId_editionKey_region: { platformGameId, editionKey, region },
      },
      create: { platformGameId, editionKey, region, ...fields },
      update: fields,
      select: { id: true },
    });
  }

  /**
   * Stores a release the platform game doesn't have, or answers the one it has
   * as it is (#927). The insert decides, in one statement: after a look first,
   * a release another import stored in between would be taken for this one's.
   */
  private async createMissingRelease({
    editionKey,
    platformGameId,
    region,
    release,
  }: ReleaseToStore): Promise<{ hasLanguages: boolean; id: string; isKept: boolean }> {
    const [created] = await this.db.gameRelease.createManyAndReturn({
      data: [{ platformGameId, editionKey, region, ...releaseFields(release) }],
      select: { id: true },
      skipDuplicates: true,
    });
    if (created) {
      return { hasLanguages: false, id: created.id, isKept: false };
    }

    const { _count: held, id } = await this.db.gameRelease.findUniqueOrThrow({
      where: { platformGameId_editionKey_region: { platformGameId, editionKey, region } },
      select: { id: true, _count: { select: { languages: true } } },
    });

    return { hasLanguages: held.languages > 0, id, isKept: true };
  }

  /**
   * Second pass: now that every release has a DB id, walk the releases and
   * apply parentReleaseId. A release whose parent isn't in this batch keeps
   * its existing value — null for new releases, preserved for re-imports —
   * and so does one that was kept (#927).
   *
   * An edition can have a release in several regions, and the DataGateway
   * names the parent edition alone. Each takes the parent's release of its own
   * region, or else the last one sent.
   */
  private async applyParentHierarchy(
    stored: readonly StoredRelease[],
    parentMap: ReadonlyMap<string, string>,
  ): Promise<void> {
    for (const { editionKey, id, isKept, region } of stored) {
      const parentEditionKey = parentMap.get(editionKey);
      if (isKept || parentEditionKey === undefined) {
        continue;
      }

      const parents = stored.filter((release) => release.editionKey === parentEditionKey);
      const parent = parents.find((release) => release.region === region) ?? parents.at(-1);
      if (!parent) {
        // Defensive — preResolve already filters orphans. This branch should
        // be unreachable.
        this.logger.warn(
          `Could not apply parent hierarchy: child=${editionKey} (${id}), parent=${parentEditionKey} (missing)`,
        );
        continue;
      }

      await this.db.gameRelease.update({
        where: { id },
        data: { parentReleaseId: parent.id },
      });
    }
  }

  /**
   * Upserts language-tag associations for a single release. Entries whose
   * link is pending/unresolved are skipped (the link row records the
   * encounter); resolved entries attach the canonical tag. Two DataGateways
   * can attach the same one at once, and the loser finds it on the second run
   * (#927).
   */
  private async upsertReleaseLanguages(
    releaseId: string,
    languages: readonly LanguageData[],
    gatewayId: string,
  ): Promise<void> {
    for (const lang of languages) {
      const languageTagId = await this.resolveLanguageTag(lang, gatewayId);
      if (!languageTagId) {
        continue;
      }

      await retryOnConflict(() =>
        this.db.gameReleaseLanguage.upsert({
          where: { releaseId_languageTagId: { releaseId, languageTagId } },
          create: { releaseId, languageTagId },
          update: {},
        }),
      );
    }
  }

  /**
   * Infers PlatformGame capability defaults based on platform type and game data.
   * Tabletop games get sensible physical-game defaults.
   * Digital platforms get conservative defaults until enrichment provides data.
   */
  inferCapabilities(
    platformType: PlatformType,
    gameData: GameData,
  ): {
    hasAsyncPlay: boolean;
    hasRealtime: boolean;
    hasTutorial: boolean;
    supportsLocal: boolean;
    supportsOnline: boolean;
    supportsSolo: boolean;
  } {
    const supportsSolo = gameData.minPlayers != null && gameData.minPlayers <= 1;

    if (platformType === PlatformType.Tabletop) {
      return {
        supportsSolo,
        supportsLocal: true,
        supportsOnline: false,
        hasAsyncPlay: false,
        hasRealtime: true,
        hasTutorial: false,
      };
    }

    // Digital platforms — conservative defaults
    return {
      supportsSolo,
      supportsLocal: false,
      supportsOnline: false,
      hasAsyncPlay: false,
      hasRealtime: false,
      hasTutorial: false,
    };
  }
}

/** The fields of a release that its DataGateway sends, as they are stored. */
function releaseFields(release: GameReleaseData) {
  return {
    status: toReleaseStatus(release.status),
    releaseDate: toReleaseDate(release.releaseDate),
    editionName: release.editionName ?? null,
    releaseYear: release.releaseYear ?? null,
    minPlayers: release.minPlayers ?? null,
    maxPlayers: release.maxPlayers ?? null,
    minPlayTime: release.minPlaytime ?? null,
    maxPlayTime: release.maxPlaytime ?? null,
  };
}
