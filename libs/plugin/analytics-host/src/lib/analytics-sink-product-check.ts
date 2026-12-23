import type { PluginProductCheck } from '@bge/plugin';
import { isAnalyticsSink } from '@boardgamesempire/plugin-contract';

/** The api's check that an analytics-sink plugin's factory built a sink it can deliver to (#49). */
export const analyticsSinkProductCheck: PluginProductCheck = (product) =>
  isAnalyticsSink(product)
    ? null
    : "an analytics-sink plugin's factory must return an object with a deliver function and a recipientPrivacyPolicyUrl that is an https address or null";
