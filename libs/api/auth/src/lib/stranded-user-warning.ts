import { DatabaseService } from '@bge/database';
import { logFailure } from '@bge/logger';
import type { OnApplicationBootstrap } from '@nestjs/common';
import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { OidcProviderConfig } from './configuration/oidc-providers';
import type { AcceptedSignInMethods } from './working-sign-in-method';
import {
  PASSWORD_PROVIDER_ID,
  passwordSignInTakes,
  STORED_PASSWORD,
  workingSignInMethod,
} from './working-sign-in-method';

/**
 * Tells the operator, when the api starts, about sign-in providers that users
 * are still linked to and `OIDC_PROVIDERS` no longer lists, and how many of
 * those users have no working sign-in method left (#1020). It logs ids and
 * counts, never who the users are.
 *
 * Not in `authFactory`, which the better-auth CLI runs too, with no server.
 */
@Injectable()
export class StrandedUserWarning implements OnApplicationBootstrap {
  private readonly logger = new Logger(StrandedUserWarning.name);

  constructor(
    private readonly db: DatabaseService,
    private readonly config: ConfigService,
  ) {}

  /** Not awaited, so the count never holds up startup, and a failed one doesn't stop the api. */
  onApplicationBootstrap(): void {
    void this.warnOfStrandedUsers().catch((error: unknown) =>
      logFailure(this.logger, 'Could not check for users left without a sign-in method', error),
    );
  }

  async warnOfStrandedUsers(): Promise<void> {
    const providerIds = (this.config.get<readonly OidcProviderConfig[]>('auth.oidcProviders') ?? []).map(
      ({ id }) => id,
    );
    const accepted = { passwordSignIn: this.config.getOrThrow<boolean>('auth.useEmailPasswordAuth'), providerIds };

    const removed = await this.db.account.groupBy({
      by: ['providerId'],
      where: { providerId: { notIn: [PASSWORD_PROVIDER_ID, ...providerIds] } },
      orderBy: { providerId: 'asc' },
    });

    for (const { providerId } of removed) {
      const stranded = await this.countStranded(providerId, accepted);
      const line =
        `Users are linked to the sign-in provider ${JSON.stringify(providerId)}, which OIDC_PROVIDERS does not list. ` +
        `Of them, ${stranded} can't sign in with a password or a listed provider`;

      if (stranded > 0) {
        this.logger.warn(line);
      } else {
        this.logger.log(line);
      }
    }
  }

  /** How many users linked to `providerId` have no sign-in method that works. */
  private async countStranded(providerId: string, accepted: AcceptedSignInMethods): Promise<number> {
    const withNoMethod = await this.db.user.count({
      where: { accounts: { some: { providerId }, none: workingSignInMethod(accepted) } },
    });
    if (!accepted.passwordSignIn) {
      return withNoMethod;
    }

    // A password counts above, but some email addresses can't sign in with
    // one, which only better-auth's own check can tell.
    const listedProvider = workingSignInMethod({ ...accepted, passwordSignIn: false });
    const relyingOnPassword = await this.db.user.findMany({
      where: {
        AND: [{ accounts: { some: { providerId }, none: listedProvider } }, { accounts: { some: STORED_PASSWORD } }],
      },
      select: { email: true },
    });

    return withNoMethod + relyingOnPassword.filter(({ email }) => !passwordSignInTakes(email)).length;
  }
}
