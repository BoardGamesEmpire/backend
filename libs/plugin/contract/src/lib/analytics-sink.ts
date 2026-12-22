/**
 * What an analytics-sink plugin is written against (#49): the batch the server
 * hands it, and the object its factory returns.
 */

export type AnalyticsPropertyValue = boolean | number | string;

export interface AnalyticsEvent {
  /** The client's id for this event, the same if it is sent again. */
  readonly id: string;

  readonly name: string;

  /** When it happened: ISO 8601 with an offset. */
  readonly occurredAt: string;

  readonly properties: Readonly<Record<string, AnalyticsPropertyValue>>;
}

export interface AnalyticsBatch {
  /** The app's analytics id for one device. Never an account id. */
  readonly deviceId: string;

  readonly events: readonly AnalyticsEvent[];
  readonly schemaVersion: number;
}

/** What an analytics-sink plugin's factory returns. */
export interface AnalyticsSink {
  deliver(batch: AnalyticsBatch): Promise<void>;

  /** The privacy policy of whoever receives the data; null when that is the server's own operator. */
  readonly recipientPrivacyPolicyUrl: string | null;
}

/** An analytics sink as the server read it. */
export interface AnalyticsSinkReading {
  readonly recipientPrivacyPolicyUrl: string | null;
  readonly sink: Pick<AnalyticsSink, 'deliver'>;
}

/**
 * Reads what a plugin built as an analytics sink, or null when it isn't one: a
 * `deliver` function, and a `recipientPrivacyPolicyUrl` that is null or an
 * https address carrying no user name or password, since the address is shown
 * to users. The address is read once, so the one returned is the one checked:
 * a getter may answer differently the next time. It never throws: a member that
 * throws when read makes the answer null.
 */
export function readAnalyticsSink(value: unknown): AnalyticsSinkReading | null {
  try {
    if (!canDeliver(value) || !('recipientPrivacyPolicyUrl' in value)) {
      return null;
    }

    const url = value.recipientPrivacyPolicyUrl;

    return url === null || (typeof url === 'string' && isHttpsWithoutCredentials(url))
      ? { recipientPrivacyPolicyUrl: url, sink: value }
      : null;
  } catch {
    return null;
  }
}

/** Whether a value is an analytics sink, as `readAnalyticsSink` judges it. */
export function isAnalyticsSink(value: unknown): value is AnalyticsSink {
  return readAnalyticsSink(value) !== null;
}

function canDeliver(value: unknown): value is Pick<AnalyticsSink, 'deliver'> {
  return typeof value === 'object' && value !== null && 'deliver' in value && typeof value.deliver === 'function';
}

/** Throws on an address that can't be parsed; the caller answers false. */
function isHttpsWithoutCredentials(address: string): boolean {
  const { password, protocol, username } = new URL(address);

  return protocol === 'https:' && username === '' && password === '';
}
