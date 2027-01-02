import * as proto from '@boardgamesempire/proto-gateway';
import { toStoredCrossReferences } from './cross-references';

const steam = (id: string): proto.CrossReference => ({ id, upstream: proto.Upstream.UPSTREAM_STEAM });

// Stored values are named outright: a comparison with the stored enum would
// pass while both sides were undefined (#927).
describe('toStoredCrossReferences (#927)', () => {
  it('stores the upstream and the id at it', () => {
    expect(toStoredCrossReferences([steam('620')])).toEqual([{ itemId: '620', upstream: 'Steam' }]);
  });

  // gRPC hands over an upstream this server's proto predates as a bare number.
  it.each([
    ['an unspecified upstream', { id: '620', upstream: proto.Upstream.UPSTREAM_UNSPECIFIED }],
    ['an upstream this server does not know', { id: '620', upstream: 99 as never }],
    ['a name this server does not know', { id: '620', upstream: 'UPSTREAM_GOG' as never }],
    ['a blank id', steam(' ')],
    // gRPC leaves an empty string out of the message, whatever the type says.
    ['no id', { upstream: proto.Upstream.UPSTREAM_STEAM } as never],
  ])('leaves out a cross-reference with %s', (_label, unusable) => {
    expect(toStoredCrossReferences([unusable, steam('400')])).toEqual([{ itemId: '400', upstream: 'Steam' }]);
  });

  it('keeps one of two that differ only by the space around the id', () => {
    expect(toStoredCrossReferences([steam(' 620 '), steam('620')])).toEqual([{ itemId: '620', upstream: 'Steam' }]);
  });

  it('keeps the same id at two upstreams, in the order sent', () => {
    const sent = [steam('620'), { id: '620', upstream: proto.Upstream.UPSTREAM_IGDB }, steam('400')];

    expect(toStoredCrossReferences(sent)).toEqual([
      { itemId: '620', upstream: 'Steam' },
      { itemId: '620', upstream: 'IGDB' },
      { itemId: '400', upstream: 'Steam' },
    ]);
  });

  // A plugin's answer never crosses gRPC, so a list it leaves out stays out.
  it('stores none when none were sent', () => {
    expect(toStoredCrossReferences(undefined)).toEqual([]);
  });
});
