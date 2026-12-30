import type { InitiatorType } from '@bge/database';
import type { GameData } from '@boardgamesempire/proto-gateway';
import type { ImportErrorCode } from '../utils/sanitize-import-error';
import type { ThrottleState } from '../utils/throttle-decision';

/**
 * Why an import job is in its import batch (#971). Whether its game is an
 * expansion is a separate matter, read from its content type and its base
 * games.
 */
export enum ImportJobOrigin {
  /** A game the import request asked for. */
  Requested = 'Requested',
  /** An expansion chosen with a requested game. */
  ChosenExpansion = 'ChosenExpansion',
  /** A base game the server added because a game in the batch needed it. */
  AddedBaseGame = 'AddedBaseGame',

  /** A game the server added because a product in the batch is linked to it (#1576). */
  AddedLinkedGame = 'AddedLinkedGame',
}

/** What an import job imports (#1576). */
export enum ImportEntity {
  Game = 'game',
  Product = 'product',
}

/**
 * Common fields shared by every job in the import flow. The DB Job row
 * is the user-facing tracking entity; one row per thing being imported
 * (each requested game, chosen expansion, added base game and requested
 * product).
 */
interface JobContext {
  /**
   * Whether the import runs as background traffic, after the ones a user
   * started: set by a producer such as a sync or a re-import sweep, and
   * inherited by the flows the job spawns. It is the producer's call, not
   * something read off who started the job, since a user's own sync is
   * user-initiated and still background (#928).
   */
  background?: boolean;

  /**
   * Groups base + all expansion children
   */
  batchId: string;

  /**
   * Socket.io room and tracing correlation
   */
  correlationId: string;

  gatewayId: string;
  initiatorType: InitiatorType;

  /**
   * BGE Job.id — drives status updates and WS events
   */
  jobId: string;

  /** Why the job is in its batch. Also stored on its Job row's payload. */
  origin: ImportJobOrigin;

  userId: string | null;
}

/**
 * Payload for GameFetch / ExpansionFetch jobs. Carries only what the
 * fetch processor needs to make the gateway call. The processor's
 * return value (GameData) is read by the parent import job via
 * getChildrenValues().
 */
export interface GameFetchJobPayload extends JobContext {
  externalId: string;
  searchLanguage?: string;

  /**
   * Set once a throttled DataGateway has delayed the job, and kept in the job's
   * data so the wait is measured across the delays (#928). It covers throttles
   * in a row only: a state saved under an earlier attempt is ignored, so
   * nothing clears it. The job's producer never sets it.
   */
  throttle?: ThrottleState;
}

/**
 * Payload for GameImport / ExpansionImport jobs. The import processor reads
 * the game's GameData from its fetch child's return value, or from
 * `gameData` when a batched fetch added the job with no fetch child (#928).
 */
export interface GameImportJobPayload extends JobContext {
  /**
   * External ids of the expansions chosen with this requested game, imported
   * once it persists. The import processor spawns one expansion flow per id
   * *after* the base source exists, so expansions never run before their base
   * (the ordering bug this replaces). Empty/absent on expansion jobs.
   */
  expansionExternalIds?: string[];

  externalId: string;

  /**
   * The game, as a batched fetch's FetchGames call answered it. Set only on an
   * import job a batched fetch added, which has no fetch child: one BullMQ
   * flow child can't feed several import jobs, so the game travels in the
   * payload. It is the same data a fetch child's return value holds (#928).
   */
  gameData?: GameData;

  /**
   * Search language forwarded to the fetch jobs of the expansions this
   * requested game spawns. Requested games only; expansion fetch payloads
   * carry their own search language directly.
   */
  searchLanguage?: string;
}

/**
 * Payload for ProductImport / ProductFetch jobs (#1576). The import processor
 * reads the product's data from its fetch child's return value.
 */
export interface ProductImportJobPayload extends JobContext {
  externalId: string;
  searchLanguage?: string;

  /** As on a game's fetch job (#928). */
  throttle?: ThrottleState;
}

/** One game of a batched fetch: its Job row, its import batch and its external id (#928). */
export interface BatchedFetchGame {
  batchId: string;

  /** The expansions chosen with the game, which its import job spawns once it persists (#122). */
  expansionExternalIds?: string[];

  externalId: string;

  /** BGE Job.id, and the BullMQ jobId of the import job the game is handed to. */
  jobId: string;
}

/**
 * Payload for a batched fetch job (`JobNames.GamesFetch`): one FetchGames call
 * for many games of one DataGateway. Each game has a Job row of its own, in an
 * import batch it may share with the others. The job narrows `games` to the ones still unanswered before
 * it is retried or delayed, so a game it already handed off or failed is never
 * fetched or failed again (#928).
 */
export interface BatchedFetchJobPayload {
  /** Whether the games import as background traffic; their import jobs inherit it. */
  background?: boolean;

  correlationId: string;
  games: BatchedFetchGame[];
  gatewayId: string;
  initiatorType: InitiatorType;
  searchLanguage?: string;

  /**
   * Set once a throttled DataGateway has delayed the job, as on a fetch job:
   * the wait is measured across the delays (#928).
   */
  throttle?: ThrottleState;

  userId: string | null;
}

/**
 * PlatformGame ids created/resolved for the imported game — one per
 * platform the gateway reported. Collections (and everything else
 * downstream of the client's "add to collection" step) key on
 * PlatformGame.id, so the import pipeline surfaces them rather than
 * forcing clients to re-derive them from gameId.
 */
export interface PlatformGameRef {
  platformGameId: string;
  platformId: string;
}

export interface ImportJobResult {
  /**
   * The base games the game is linked to, in the order its DataGateway named
   * them. Empty for a game linked to none (#971). A requested game that chose
   * it is one of them only once stored, and makes the link itself when it is
   * stored later (#122).
   */
  baseGameIds: string[];

  /**
   * External id of the base game to add to the import batch: set when the
   * game needs a base game and none of those its DataGateway names is in the
   * game catalog (#971).
   */
  baseGameToAdd?: string;

  /**
   * True when the Game row was created for the first time (not a re-import)
   */
  gameCreated: boolean;

  gameId: string;

  /**
   * True when the game is an add-on (an expansion, DLC, mod, standalone
   * expansion or accessory) with a base game: linked to one, missing the one
   * it needs and adding it to the batch (#971), or chosen with a requested game
   * that is still to be stored (#122).
   */
  isExpansion: boolean;

  platformGames: PlatformGameRef[];

  /**
   * True when this specific gatewayId+externalId GameSource was new
   */
  sourceCreated: boolean;
}

/**
 * Shape persisted to Job.result on completion — the durable summary the
 * REST status endpoint (GET /games/import/:batchId) returns to clients.
 */
export interface PersistedJobResult {
  gameId: string;
  gameTitle: string;
  platformGames: PlatformGameRef[];
  thumbnail: string | null;
}

/** What Job.result holds for a completed product import (#1576). */
export interface PersistedProductJobResult {
  productId: string;
  productTitle: string;
  thumbnail: string | null;
}

/**
 * Shape persisted to Job.result on terminal failure — sanitized code +
 * static message, safe for the REST status endpoint. `GET
 * /games/import/:batchId` is deliberately not owner-scoped (imported games
 * are public), so its audience is exactly as broad as a webhook
 * subscriber's; the raw `Job.error` column (which can carry gRPC transport
 * detail, internal hostnames, Prisma error text) is written for operator
 * debugging only and must never be serialized into an API response.
 */
export interface PersistedJobFailure {
  error: string;
  errorCode: ImportErrorCode;
}

/**
 * Emitted once per batch when every Job row in the batch has reached a
 * terminal status. Emission is best-effort-exactly-once: two jobs
 * finishing concurrently in different processes can both observe the
 * batch as terminal and double-emit; webhook delivery dedups via the
 * batchId occurrenceId, in-process listeners must tolerate a duplicate.
 */
export interface ImportBatchCompletedEvent {
  batchId: string;
  correlationId: string;
  counts: ImportBatchCounts;
  status: ImportBatchStatus;
  userId: string | null;
}

export interface ImportBatchCounts {
  cancelled: number;
  completed: number;
  failed: number;
  total: number;
}

/**
 * Batch-level rollup derived from the statuses of a batch's Job rows.
 * Terminal states: Completed, PartiallyCompleted, Failed, Cancelled.
 */
export enum ImportBatchStatus {
  /** No job has started yet */
  Pending = 'Pending',
  /** At least one job is still Pending/Running */
  Running = 'Running',
  /** Every job completed successfully */
  Completed = 'Completed',
  /** All jobs terminal; some completed, some failed/cancelled */
  PartiallyCompleted = 'PartiallyCompleted',
  /** All jobs terminal; none completed, at least one failed */
  Failed = 'Failed',
  /** Every job was cancelled */
  Cancelled = 'Cancelled',
}
