import { ProviderLinkingPolicy } from '@bge/database';
import { ApiProperty } from '@nestjs/swagger';
import { EmailAndPasswordStrategyDto } from './email-and-password-strategy.dto';
import { OidcStrategyDto } from './oidc-strategy.dto';

export type AuthStrategyDto = EmailAndPasswordStrategyDto | OidcStrategyDto;

/**
 * BGE server identity and authentication discovery document.
 *
 * Modeled after RFC 8414 (OAuth Authorization Server Metadata) and
 * OpenID Connect Discovery conventions. Fields follow those specs where
 * they directly apply; BGE-specific extensions are prefixed with `bge`.
 *
 * Served at `/.well-known/bge-identity` with snake_case keys via
 * SnakeCaseInterceptor. `issuer` is the absolute canonical base URL; every BGE
 * endpoint is a root-relative path the client resolves against its server URL.
 * External references (e.g. an OIDC provider's discovery URL) remain absolute.
 */
export class BgeDiscoveryDto {
  /**
   * Schema version of this discovery document. Clients parse known fields and
   * ignore unknown ones gracefully; bumped only on a breaking shape change.
   */
  @ApiProperty({ description: 'Schema version of this discovery document', example: 1 })
  wellKnownSchemaVersion!: number;

  /**
   * The server's canonical base URL. Equivalent to the `issuer` in RFC 8414.
   * Clients can use this to confirm they are talking to the expected server.
   */
  @ApiProperty({ description: 'Canonical base URL of this BGE server', example: 'https://api.example.com' })
  issuer!: string;

  @ApiProperty({
    description: 'Stable unique identifier for this BGE server instance',
    example: '550e8400-e29b-41d4-a716-446655440000',
  })
  bgeServerId!: string;

  /**
   * Human-readable server display name, shown in the client when a user is
   * choosing which server to add.
   */
  @ApiProperty({
    description: 'Human-readable server display name',
    example: 'Board Games Empire',
  })
  name!: string;

  /**
   * Minimum semver client version this server accepts. Clients older than this
   * refuse to proceed past server-add. Null means no minimum.
   */
  @ApiProperty({
    description: 'Minimum client version accepted (semver). Null = no minimum. (bge_ extension)',
    example: '0.1.0',
    nullable: true,
  })
  bgeMinClientVersion!: string | null;

  /**
   * Maximum semver client version this server accepts. Clients newer than this
   * refuse to proceed. Null means no maximum.
   */
  @ApiProperty({
    description: 'Maximum client version accepted (semver). Null = no maximum. (bge_ extension)',
    example: null,
    nullable: true,
  })
  bgeMaxClientVersion!: string | null;

  /**
   * Device authorization endpoint per RFC 8628
   */
  @ApiProperty({
    description:
      'Device authorization endpoint (RFC 8628 field name), as a root-relative path ' +
      'resolved against `issuer`. Always available.',
    example: '/api/auth/device',
  })
  deviceAuthorizationEndpoint!: string;

  /**
   * The BetterAuth base path (relative). Useful for SDK integration and
   * constructing any auth endpoint not listed explicitly in this document.
   */
  @ApiProperty({
    description: 'BetterAuth base path, relative (bge_ extension)',
    example: '/api/auth',
  })
  bgeAuthBasePath!: string;

  /**
   * Endpoint to retrieve the current user session, relative path.
   * GET — returns session data if authenticated, 401 if not.
   */
  @ApiProperty({
    description: 'Session retrieval endpoint, relative path (bge_ extension)',
    example: '/api/auth/get-session',
  })
  bgeSessionEndpoint!: string;

  /**
   * Endpoint to terminate the current session, relative path.
   * POST — invalidates the session cookie / bearer token.
   */
  @ApiProperty({
    description: 'Sign-out endpoint, relative path (bge_ extension)',
    example: '/api/auth/sign-out',
  })
  bgeSignOutEndpoint!: string;

  /**
   * Where signed-in server discovery is served (#78), relative path. It needs
   * a signed-in actor, and adds the core areas the server offers, such as
   * households and events, and the plugins running on it. It also gives a
   * registered user the server version, which this public document never
   * carries (#2018).
   */
  @ApiProperty({
    description:
      'Signed-in server discovery endpoint, relative path. Needs a signed-in user or an API key; ' +
      'lists the core areas this server offers and the plugins running on it, and gives a registered user the ' +
      'server version. (bge_ extension)',
    example: '/api/discovery/server',
  })
  bgeServerDiscoveryEndpoint!: string;

  /**
   * Where to read the server's privacy policy (#934), relative path. Anyone
   * can read it, signed in or not.
   */
  @ApiProperty({
    description:
      "Where to read the server's privacy policy, as a root-relative path. Anyone can read it, signed in or not.",
    example: '/api/privacy-policy',
  })
  bgePrivacyPolicyEndpoint!: string;

  /**
   * Passkey (WebAuthn) authentication is always available.
   * Clients should offer passkey registration/sign-in flows.
   */
  @ApiProperty({ description: 'Whether passkey (WebAuthn) authentication is supported', example: true })
  bgePasskeySupported!: boolean;

  /**
   * Two-factor authentication is always available.
   * After a successful primary sign-in, clients may be required to complete a 2FA step.
   */
  @ApiProperty({ description: 'Whether two-factor authentication is supported', example: true })
  bgeTwoFactorSupported!: boolean;

  /**
   * Anonymous authentication is available while the server's settings allow
   * registration, because an anonymous sign-in creates an account.
   * Clients may create anonymous sessions that can later be linked to a real account.
   */
  @ApiProperty({
    description: 'Whether anonymous authentication is supported. False while registration is closed.',
    example: true,
  })
  bgeAnonymousAuthSupported!: boolean;

  /**
   * The set of authentication strategies enabled on this server.
   * Each entry includes the endpoints clients need to initiate that strategy.
   * An empty array means no interactive authentication is available
   * (device flow or passkey only).
   */
  @ApiProperty({
    description: 'Enabled authentication strategies with their endpoints',
    type: 'array',
    items: {
      oneOf: [
        { $ref: '#/components/schemas/EmailAndPasswordStrategyDto' },
        { $ref: '#/components/schemas/OidcStrategyDto' },
      ],
    },
  })
  strategies!: AuthStrategyDto[];

  /**
   * Whether a sign-in provider's sign-in may link itself to the registered
   * user with the same email (#913). Server-wide.
   */
  @ApiProperty({
    enum: ProviderLinkingPolicy,
    enumName: 'ProviderLinkingPolicy',
    description:
      "Whether a sign-in provider's sign-in can link itself to the registered user with the same email " +
      '(AutomaticWhenVerified), or only a signed-in user links one (SignedIn). Server-wide.',
  })
  bgeProviderLinkingPolicy!: ProviderLinkingPolicy;
}
