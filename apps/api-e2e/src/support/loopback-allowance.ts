import type { Actors, SessionActor } from '@bge/testing-e2e';
import { pollUntil } from '@bge/testing-e2e/poll';
import request from 'supertest';
import { ARTIFACTS_PATH } from '../plugin/plugin-artifact-fixtures';
import type { TestDatabase } from './test-db';

const POLICY_PATH = '/api/safe-http-policy';

/**
 * Lets the api reach a fake server in the test process for one spec's run.
 *
 * The outbound HTTP policy keeps loopback blocked for the whole suite, so
 * `plugin-artifacts.spec.ts` can prove a loopback link is refused. A spec that
 * runs its own plugin registry allows `127.0.0.1/32` through the policy route,
 * as an owner would (which also publishes the change to the api's running
 * policy), and puts the policy back when it is done. The suite runs one worker,
 * so nothing else sees the allowance.
 */
export interface LoopbackAllowance {
  /** Allows loopback, and waits until the api's running policy does. */
  allow(): Promise<void>;

  /** Puts the policy back as it was read, and waits until loopback is refused again. */
  restore(): Promise<void>;
}

/**
 * Reads the policy as it stands, which is what `restore` puts back, so call it
 * before anything changes. `probeOrigin` is a server the spec has listening on
 * loopback.
 */
export async function readLoopbackAllowance({
  actors,
  baseUrl,
  db,
  probeOrigin,
}: {
  actors: Actors;
  baseUrl: string;
  db: TestDatabase;
  probeOrigin: string;
}): Promise<LoopbackAllowance> {
  const { id, allowedCidrs } = await db.client.safeHttpPolicy.findFirstOrThrow({
    select: { allowedCidrs: true, id: true },
  });

  const patchPolicy = (owner: SessionActor, cidrs: string[]) =>
    request(baseUrl).patch(`${POLICY_PATH}/${id}`).set(owner.headers).send({ allowedCidrs: cidrs });

  /**
   * Waits until the api's running policy treats loopback as `expected`. The
   * policy route answers once the change is published, and the api's snapshot
   * catches up when the publication reaches it, so neither the answer nor the
   * stored row proves what the next request meets (#1097). The probe is a link
   * to the fake server: refused by the policy, or a download that fails before
   * placement. Neither writes anything, and a browse would record a fetch that
   * a spec may expect not to find. Any other answer says nothing about the
   * policy, so the wait goes on, and names the last one if it runs out (#1101).
   */
  const awaitLoopback = (admin: SessionActor, expected: 'allowed' | 'refused') => {
    let last = 'none';

    return pollUntil(
      async () => {
        const probe = await request(baseUrl)
          .post(ARTIFACTS_PATH)
          .set(admin.headers)
          .send({ url: `${probeOrigin}/policy-probe.tgz`, sha256: 'a'.repeat(64) });
        const { code, reason } = probe.body;
        last = `${probe.status} ${code} ${reason}`;

        const answered =
          expected === 'refused'
            ? code === 'PLUGIN_ARTIFACT_LINK_REFUSED' && reason === 'blocked-by-policy'
            : code === 'PLUGIN_ARTIFACT_DOWNLOAD_FAILED' && reason === 'upstream-status';

        return answered ? true : undefined;
      },
      { description: () => `the api's running policy to have loopback ${expected} (last answer: ${last})` },
    );
  };

  return {
    allow: async () => {
      await patchPolicy(await actors.owner(), [...allowedCidrs, '127.0.0.1/32']).expect(200);
      await awaitLoopback(await actors.admin(), 'allowed');
    },
    restore: async () => {
      await patchPolicy(await actors.owner(), allowedCidrs).expect(200);

      // Loopback must be refused again for every spec after this one: the
      // table says what was stored, and the probe that the api applies it.
      const restored = await db.client.safeHttpPolicy.findUniqueOrThrow({ where: { id } });
      expect(restored.allowedCidrs).toEqual(allowedCidrs);
      await awaitLoopback(await actors.admin(), 'refused');
    },
  };
}
