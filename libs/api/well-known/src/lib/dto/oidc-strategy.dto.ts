import { ApiProperty } from '@nestjs/swagger';
import { AuthStrategyType } from '../constants';

export class OidcStrategyDto {
  @ApiProperty({ enum: [AuthStrategyType.Oidc], example: AuthStrategyType.Oidc })
  readonly type = AuthStrategyType.Oidc as const;

  /**
   * A first sign-in registers the user, so it is refused while registration
   * is closed. The strategy stays listed regardless: registered users still
   * sign in through it.
   */
  @ApiProperty({
    description:
      'Whether a first sign-in, which would register the user, is refused. True when the server setting allowUserRegistration is off; allowEmailRegistration has no effect on it. Registered users still sign in.',
  })
  signUpDisabled!: boolean;

  /**
   * The provider identifier a client sends as `provider` to BetterAuth's
   * social sign-in endpoint (#1016).
   */
  @ApiProperty({ description: 'Provider ID used to identify this sign-in provider', example: 'authentik' })
  providerId!: string;

  /**
   * The operator's label for this sign-in provider, shown on the sign-in
   * button. A proper noun, so it is not localized. Never carries the client
   * id or secret.
   */
  @ApiProperty({
    description: "The provider's name as the operator labels it. A proper noun, not localized.",
    example: 'Authentik',
  })
  displayName!: string;

  /**
   * The OIDC well-known discovery URL. Public endpoint — safe to expose.
   * Advanced clients may use this to inspect scopes, PKCE requirements, etc.
   */
  @ApiProperty({
    description: 'The OIDC well-known discovery URL (public endpoint)',
    example: 'https://auth.example.com/.well-known/openid-configuration',
  })
  discoveryUrl!: string;

  /**
   * The BetterAuth endpoint to initiate the OAuth2/OIDC redirect for this provider.
   * Clients POST here (with { provider, callbackURL }); BetterAuth handles the
   * redirect and code exchange via the genericOAuth plugin.
   */
  @ApiProperty({
    description: 'Relative endpoint to initiate the OAuth2 sign-in flow for this provider (POST)',
    example: '/api/auth/sign-in/social',
  })
  authorizationEndpoint!: string;

  /**
   * Where a native app starts an app sign-in through this provider (#1019):
   * it opens this in a browser, with the provider, its return address and its
   * PKCE challenge in the query.
   */
  @ApiProperty({
    description: 'Relative endpoint a native app opens in a browser to sign in through this provider (GET)',
    example: '/api/auth/app-sign-in/start',
  })
  appSignInEndpoint!: string;

  /**
   * Where a native app exchanges the code an app sign-in hands back, with its
   * PKCE verifier, for a session of its own (#1019).
   */
  @ApiProperty({
    description: 'Relative endpoint where a native app exchanges its sign-in code for a session (POST)',
    example: '/api/auth/app-sign-in/token',
  })
  appTokenEndpoint!: string;
}
