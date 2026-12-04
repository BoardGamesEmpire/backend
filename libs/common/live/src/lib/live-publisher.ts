/** Injection token of the {@link LivePublisher}, which the api provides and owners of live topic types publish through (#1533). */
export const LIVE_PUBLISHER = Symbol('LIVE_PUBLISHER');

/** Sends one frame to everyone following a live topic (#1533). */
export interface LivePublisher {
  publish<Data>(topic: string, frame: string, data: Data): void;
}
