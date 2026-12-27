import { AuthType } from '@bge/database';
import { hashGatewayConfig } from './hash-config';

describe('hashGatewayConfig', () => {
  const base = { connectionUrl: 'gateway.example', connectionPort: 50051, authType: AuthType.Bearer };

  it('answers a fixed-length digest that holds nothing of the credentials (#1963)', () => {
    const hash = hashGatewayConfig({ ...base, authParameters: { token: 'sekret' } });

    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(hash).not.toContain('sekret');
  });

  it('differs when only the credentials differ, and matches for equal configs (#1963)', () => {
    const one = hashGatewayConfig({ ...base, authParameters: { token: 'a' } });

    expect(hashGatewayConfig({ ...base, authParameters: { token: 'b' } })).not.toBe(one);
    expect(hashGatewayConfig({ ...base, authParameters: { token: 'a' } })).toBe(one);
  });

  // Run together with nothing between them, both pairs would read `gateway12`.
  it('keeps the fields apart, so the end of one cannot pass for the start of the next (#1963)', () => {
    const left = hashGatewayConfig({ ...base, connectionUrl: 'gateway1', connectionPort: 2 });

    expect(hashGatewayConfig({ ...base, connectionUrl: 'gateway', connectionPort: 12 })).not.toBe(left);
  });

  it('treats missing and null auth parameters alike (#1963)', () => {
    expect(hashGatewayConfig({ ...base, authParameters: null })).toBe(hashGatewayConfig(base));
  });

  it("hashes a plugin DataGateway's row, which has no connection fields, to a value no remote row has (#1083)", () => {
    const pluginRow = { connectionUrl: null, connectionPort: null, authType: null, authParameters: null };
    const remoteRow = { connectionUrl: 'gateway.example', connectionPort: 50051, authType: AuthType.None };

    expect(hashGatewayConfig(pluginRow)).not.toBe(hashGatewayConfig(remoteRow));
  });
});
