import type { Prisma } from '@bge/database';
import { DatabaseService, NotificationType } from '@bge/database';
import { Injectable, Logger } from '@nestjs/common';
import { InputJsonValue } from '@prisma/client/runtime/client';
import type { CreateNotificationInput } from './interfaces';

/**
 * Writes notifications, for the workers and listeners that raise them. Reading
 * them and marking them read is the API's (`UserNotificationsService` in
 * `@bge/notifications`), which composes the caller's ceiling and so needs the
 * permissions lib that this service, and every worker that imports it, does
 * without.
 */
@Injectable()
export class NotificationsService {
  private readonly logger = new Logger(NotificationsService.name);

  constructor(private readonly db: DatabaseService) {}

  /**
   * Writes one notification. `client` is a caller's transaction, for a
   * notification that must commit or roll back with the caller's own reads
   * and writes, such as one written under a row lock.
   */
  async create<T extends NotificationType>(
    input: CreateNotificationInput<T>,
    client: Prisma.TransactionClient = this.db,
  ): Promise<void> {
    await client.notification.create({
      data: {
        userId: input.userId,
        type: input.type,
        // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- a payload interface has no index signature, so it isn't assignable to Prisma's InputJsonValue, and for a generic `T` it doesn't overlap it enough for one step (#1321)
        payload: input.payload as unknown as InputJsonValue,
      },
    });
  }

  /**
   * Writes a batch. `client` is a caller's transaction, as for {@link create},
   * such as one that records whom it has considered beside the batch (#1551).
   */
  async createMany<T extends NotificationType>(
    inputs: CreateNotificationInput<T>[],
    client: Prisma.TransactionClient = this.db,
  ): Promise<void> {
    this.logger.debug(`Creating ${inputs.length} notifications`);

    if (!inputs.length) {
      return;
    }

    await client.notification.createMany({
      data: inputs.map((i) => ({
        userId: i.userId,
        type: i.type,
        // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- a payload interface has no index signature, so it isn't assignable to Prisma's InputJsonValue, and for a generic `T` it doesn't overlap it enough for one step (#1321)
        payload: i.payload as unknown as InputJsonValue,
      })),
    });
  }
}
