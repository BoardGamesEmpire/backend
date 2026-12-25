import { lookup } from 'node:dns/promises';
import { DefaultDnsResolver } from './default-dns-resolver';
import { DnsResolutionError } from './dns-resolver.interface';

jest.mock('node:dns/promises', () => ({ lookup: jest.fn() }));

describe('DefaultDnsResolver', () => {
  const lookupMock = jest.mocked(lookup);
  const resolver = new DefaultDnsResolver();

  beforeEach(() => {
    lookupMock.mockReset();
  });

  // `URL.hostname` keeps the brackets of an IPv6 address, and a lookup of
  // `[fd00::1]` answers ENOTFOUND, so no such address could be reached (#1293).
  it.each([
    ['[fd00::1]', 'fd00::1', 6],
    ['fd00::1', 'fd00::1', 6],
    ['[::ffff:a00:1]', '::ffff:a00:1', 6],
    ['10.0.0.1', '10.0.0.1', 4],
  ])('answers the address %s as itself, without a lookup (#1293)', async (hostname, address, family) => {
    await expect(resolver.resolveAll(hostname)).resolves.toEqual([{ address, family }]);
    expect(lookupMock).not.toHaveBeenCalled();
  });

  it('looks a name up, and answers every address it has, in order', async () => {
    const addresses = [
      { address: '2001:db8::1', family: 6 },
      { address: '192.0.2.1', family: 4 },
    ];
    lookupMock.mockResolvedValue(addresses as never);

    await expect(resolver.resolveAll('example.com')).resolves.toEqual(addresses);
    expect(lookupMock).toHaveBeenCalledWith('example.com', { all: true, verbatim: true });
  });

  it('reports a failed lookup as a DnsResolutionError', async () => {
    lookupMock.mockRejectedValue(new Error('ENOTFOUND'));

    await expect(resolver.resolveAll('nx.example.com')).rejects.toBeInstanceOf(DnsResolutionError);
  });
});
