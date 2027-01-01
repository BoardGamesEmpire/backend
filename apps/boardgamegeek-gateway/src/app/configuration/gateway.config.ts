import { env } from '@bge/env';
import { registerAs } from '@nestjs/config';
import Joi from 'joi';

export interface GatewayConfig {
  host: string;
  port: number;
}

export default registerAs('gateway', () =>
  env.provideMany<GatewayConfig>([
    {
      keyTo: 'host',
      key: 'BOARDGAMEGEEK_GATEWAY_GRPC_HOST',
      defaultValue: '0.0.0.0',
    },
    {
      keyTo: 'port',
      key: 'BOARDGAMEGEEK_GATEWAY_GRPC_PORT',
      // In production every server has its own container, so each takes
      // gRPC's conventional port. In development they share a host, so each
      // has its own.
      defaultValue: 50053,
      defaultsFor: { production: 50051 },
      // As the schema reads it: parseInt would read `5e4` as 5.
      mutators: Number,
    },
  ]),
);

/**
 * The address is validated here and defaulted only by the config above. The
 * bootstrap reads it from that config, and a default here would be copied
 * into the environment first and win (#626). An empty value passes, since
 * `@bge/env` reads it as unset and the config defaults it.
 */
export const gatewayConfigValidationSchema = {
  // Takes IPv4 and IPv6 addresses too.
  BOARDGAMEGEEK_GATEWAY_GRPC_HOST: Joi.string()
    .hostname()
    .allow('')
    .description(
      'The address the BoardGameGeek DataGateway listens on. 0.0.0.0 accepts connections from other containers and machines.',
    )
    .meta({ group: 'game-data' }),
  BOARDGAMEGEEK_GATEWAY_GRPC_PORT: Joi.number()
    .port()
    .allow('')
    .description(
      'The port the BoardGameGeek DataGateway listens on. Give the same port when you add the DataGateway to the server.',
    )
    .meta({ group: 'game-data' }),
};
