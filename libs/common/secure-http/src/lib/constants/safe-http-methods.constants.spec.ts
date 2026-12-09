import { isSafeHttpMethod } from './safe-http-methods.constants';

describe('isSafeHttpMethod (#197)', () => {
  it.each(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'])('accepts %s', (method) => {
    expect(isSafeHttpMethod(method)).toBe(true);
  });

  it.each([['TRACE'], ['CONNECT'], ['get'], ['toString'], ['__proto__'], [undefined], [42]])(
    'refuses %p, which the service does not send',
    (method) => {
      expect(isSafeHttpMethod(method)).toBe(false);
    },
  );
});
