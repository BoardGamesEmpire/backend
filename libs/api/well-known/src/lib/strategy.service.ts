import { DatabaseService } from '@bge/database';
import { isMailConfigured, MAIL_READINESS_SELECT } from '@bge/mail';
import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import assert from 'node:assert';
import type { BgeIdentityConfig } from './configuration/bge-identity.config';
import {
  AUTH_BASE_PATH,
  authPath,
  PRIVACY_POLICY_PATH,
  SERVER_DISCOVERY_PATH,
  WELL_KNOWN_SCHEMA_VERSION,
} from './constants';
import { AuthStrategyDto, BgeDiscoveryDto } from './dto/bge-discovery.dto';
import { EmailAndPasswordStrategyDto } from './dto/email-and-password-strategy.dto';
import { OidcStrategyDto } from './dto/oidc-strategy.dto';

/**
 * What discovery lists of a sign-in provider (#912): a slice of the auth lib's
 * provider config, declared here so this lib imports nothing from that one.
 * The client id and secret are not part of it, so they are never in reach.
 */
interface ListedSignInProvider {
  readonly discoveryUrl: string;
  readonly displayName: string;
  readonly id: string;
}

/** The two switches that decide what discovery says about registering. */
interface RegistrationSettings {
  /** The settings switch for registering with an email and a password, `allowEmailRegistration` (#2083). */
  readonly emailAllowed: boolean;

  /** The settings switch for every way to register, `allowUserRegistration` (#585). */
  readonly open: boolean;
}

/** The two settings that decide what discovery says about password resets (#654). */
interface PasswordResetSettings {
  /** The settings switch, `allowPasswordResets`. */
  readonly allowed: boolean;

  /** Whether the server can send the reset email. */
  readonly mailConfigured: boolean;
}

@Injectable()
export class StrategyService {
  constructor(
    private readonly configService: ConfigService,
    private readonly db: DatabaseService,
  ) {}

  async getDiscovery(): Promise<BgeDiscoveryDto> {
    const issuer = this.configService.getOrThrow<string>('auth.url');

    const dto = new BgeDiscoveryDto();

    // The singleton row, which the auth gates read too: the registration
    // switches advertised below are then the ones they enforce (#585).
    const settings = await this.db.systemSetting.findUnique({
      where: { singleton: true },
      select: {
        identifier: true,
        name: true,
        allowUserRegistration: true,
        allowEmailRegistration: true,
        providerLinkingPolicy: true,
        allowPasswordResets: true,
        ...MAIL_READINESS_SELECT,
      },
    });
    assert(settings, 'System settings not found in database');

    dto.wellKnownSchemaVersion = WELL_KNOWN_SCHEMA_VERSION;
    dto.bgeServerId = settings.identifier;
    dto.name = settings.name;

    // client version compatibility bounds (empty config = no bound)
    const identity = this.configService.get<BgeIdentityConfig>('bgeIdentity');
    dto.bgeMinClientVersion = identity?.minClientVersion || null;
    dto.bgeMaxClientVersion = identity?.maxClientVersion || null;

    // RFC 8414-style field *names* — the values are BGE-specific, not RFC-compliant:
    // `issuer` is the absolute canonical base URL, while every BGE endpoint below is
    // a root-relative path clients resolve against it (or their configured server URL).
    dto.issuer = issuer;
    dto.deviceAuthorizationEndpoint = authPath('/device');

    // infrastructure endpoints (relative paths)
    dto.bgeAuthBasePath = AUTH_BASE_PATH;
    dto.bgeSessionEndpoint = authPath('/get-session');
    dto.bgeSignOutEndpoint = authPath('/sign-out');

    // Where a signed-in client learns the rest (#78). The same constant a
    // controller test pins the route to; an e2e test follows the pointer.
    dto.bgeServerDiscoveryEndpoint = SERVER_DISCOVERY_PATH;

    // Where anyone, signed in or not, reads the privacy policy (#934). An e2e
    // test follows the pointer to the route.
    dto.bgePrivacyPolicyEndpoint = PRIVACY_POLICY_PATH;

    // capability flags — always-on plugins (see auth-factory.ts)
    dto.bgePasskeySupported = true;
    dto.bgeTwoFactorSupported = true;

    // An anonymous sign-in creates an account, so it is refused while
    // registration is closed (#585).
    dto.bgeAnonymousAuthSupported = settings.allowUserRegistration;

    dto.strategies = this.buildStrategies(
      { open: settings.allowUserRegistration, emailAllowed: settings.allowEmailRegistration },
      { allowed: settings.allowPasswordResets, mailConfigured: isMailConfigured(settings) },
    );

    // The same column the auth gate reads, so what is advertised is what is enforced (#913).
    dto.bgeProviderLinkingPolicy = settings.providerLinkingPolicy;

    return dto;
  }

  private buildStrategies(registration: RegistrationSettings, resets: PasswordResetSettings): AuthStrategyDto[] {
    const strategies: AuthStrategyDto[] = [];

    if (this.configService.get<boolean>('auth.useEmailPasswordAuth')) {
      strategies.push(this.buildEmailAndPasswordStrategy(registration, resets));
    }

    // One per sign-in provider, in the operator's list order (#912). The config
    // refuses a partial provider at startup, so none is half-listed here.
    const providers = this.configService.get<readonly ListedSignInProvider[]>('auth.oidcProviders') ?? [];

    for (const provider of providers) {
      strategies.push(this.buildOidcStrategy(provider, registration.open));
    }

    return strategies;
  }

  private buildEmailAndPasswordStrategy(
    registration: RegistrationSettings,
    resets: PasswordResetSettings,
  ): EmailAndPasswordStrategyDto {
    const signUpDisabled = !registration.open || !registration.emailAllowed;

    const dto = new EmailAndPasswordStrategyDto();
    dto.signUpDisabled = signUpDisabled;
    dto.signInEndpoint = authPath('/sign-in/email');

    if (!signUpDisabled) {
      dto.signUpEndpoint = authPath('/sign-up/email');
    }

    // Asking for a reset needs both the switch and a way to send the email (#654).
    dto.passwordResetAvailable = resets.allowed && resets.mailConfigured;

    if (dto.passwordResetAvailable) {
      dto.requestPasswordResetEndpoint = authPath('/request-password-reset');
    }

    // Finishing a reset needs only the switch: a link mailed before mail was
    // switched off still works, so a client must be able to find where (#654).
    if (resets.allowed) {
      dto.resetPasswordEndpoint = authPath('/reset-password');
    }

    return dto;
  }

  private buildOidcStrategy(provider: ListedSignInProvider, registrationOpen: boolean): OidcStrategyDto {
    const dto = new OidcStrategyDto();
    // Listed either way, since existing accounts sign in through it; only a
    // first sign-in, which creates the account, is refused (#585).
    dto.signUpDisabled = !registrationOpen;
    dto.providerId = provider.id;
    // The operator's label: a proper noun, so it is never localized (#912).
    dto.displayName = provider.displayName;
    // discoveryUrl points at the sign-in provider, so it stays an absolute URL.
    dto.discoveryUrl = provider.discoveryUrl;
    dto.authorizationEndpoint = authPath('/sign-in/social');
    // App sign-in's routes (#1019), written out as the line above is: this
    // lib imports nothing from the auth lib.
    dto.appSignInEndpoint = authPath('/app-sign-in/start');
    dto.appTokenEndpoint = authPath('/app-sign-in/token');
    return dto;
  }
}
