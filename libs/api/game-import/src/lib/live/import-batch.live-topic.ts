import type { LiveAuthorization, LiveSubscriber, LiveTopicType } from '@bge/live';
import { RegisterLiveTopicType } from '@bge/live';
import { Injectable } from '@nestjs/common';
import { isUUID } from 'class-validator';
import { GameImportStatusService } from '../services/import-status.service';
import { IMPORT_LIVE_TOPIC_TYPE } from './import-live.constants';

const TOPIC_PREFIX = `${IMPORT_LIVE_TOPIC_TYPE}:`;

/**
 * The live topic of one import batch, `import:<batchId>` (#1541). It admits a
 * subscriber who may read every job of the batch, now and later, through
 * `GameImportStatusService.isWholeBatchReadable`. Anyone else is refused as
 * `'not-found'`, the same answer as an unknown batch.
 *
 * `GET /games/import/:batchId` admits more people: anyone who may read one job
 * of the batch, shown only the jobs they may read. A frame goes to every
 * subscriber, whichever job it names, so it can't leave a job out per reader.
 * An actor whose access is pinned to some of the batch's jobs keeps the REST
 * read and doesn't get the topic.
 *
 * `authorize` reads the ambient ability, which the live namespace primes as the
 * subscriber, never the authority of whoever started the import (#1533). The
 * type has no `affectedBy`: no domain event changes who may read a batch.
 *
 * The batch id is checked the way the controller's `ParseUUIDPipe` checks it,
 * with any UUID version. A malformed id is no live topic of this type, so the
 * subscribe is refused as invalid, as REST answers 400 and not 404.
 */
@RegisterLiveTopicType()
@Injectable()
export class ImportBatchLiveTopic implements LiveTopicType<{ batchId: string }, null> {
  readonly affectedBy = [];
  readonly name = IMPORT_LIVE_TOPIC_TYPE;

  constructor(private readonly importStatus: GameImportStatusService) {}

  async authorize(_subscriber: LiveSubscriber, { batchId }: { batchId: string }): Promise<LiveAuthorization<null>> {
    return (await this.importStatus.isWholeBatchReadable(batchId))
      ? { allowed: true, state: null }
      : { allowed: false, refusal: 'not-found' };
  }

  parse(topic: string): { batchId: string } | null {
    if (!topic.startsWith(TOPIC_PREFIX)) {
      return null;
    }

    const batchId = topic.slice(TOPIC_PREFIX.length);

    return isUUID(batchId) ? { batchId } : null;
  }
}
