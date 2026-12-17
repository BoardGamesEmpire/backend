/**
 * An external ID the driver refuses to parse. No game can have it, so a fetch
 * answers it NOT_FOUND, a healthy answer, instead of ERROR. As ERROR it would
 * count as a failed call, and a client importing bad IDs would push a healthy
 * DataGateway toward auto-disable (#970).
 */
export class InvalidExternalIdError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidExternalIdError';
  }
}
