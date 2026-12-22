import { analyticsSinkProductCheck } from './analytics-sink-product-check';

describe('analyticsSinkProductCheck (#49)', () => {
  it('adopts an analytics sink', () => {
    expect(analyticsSinkProductCheck({ deliver: async () => undefined, recipientPrivacyPolicyUrl: null })).toBeNull();
  });

  it('says what a refused product has to be', () => {
    expect(analyticsSinkProductCheck({ deliver: async () => undefined })).toBe(
      "an analytics-sink plugin's factory must return an object with a deliver function and a recipientPrivacyPolicyUrl that is an https address or null",
    );
  });
});
