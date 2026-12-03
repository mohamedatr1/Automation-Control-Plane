import { describe, expect, it } from 'vitest';
import {
  isPrivateOrReservedAddress,
  validateUrlSyntax,
} from '../../src/server/lib/egress';
import { AppError } from '../../src/server/lib/errors';

describe('private and reserved address detection', () => {
  it.each([
    '127.0.0.1',
    '10.1.2.3',
    '172.16.0.1',
    '172.31.255.254',
    '192.168.1.1',
    '169.254.169.254',
    '0.0.0.0',
    '100.64.0.1',
    '192.0.2.10',
    '198.18.0.1',
    '224.0.0.1',
    '::1',
    'fc00::1',
    'fd12:3456::1',
    'fe80::1',
    '2001:db8::1',
    '::ffff:127.0.0.1',
    '::ffff:7f00:1',
    '::ffff:a9fe:a9fe',
    '64:ff9b::7f00:1',
    '2002:7f00:1::',
    '2001:0::1',
  ])('blocks %s', (ip) => {
    expect(isPrivateOrReservedAddress(ip)).toBe(true);
  });

  it('blocks IPv4-mapped addresses after WHATWG URL normalization', () => {
    const url = new URL('http://[::ffff:127.0.0.1]:5678/api');
    expect(url.hostname).toBe('[::ffff:7f00:1]');
    expect(isPrivateOrReservedAddress(url.hostname)).toBe(true);
  });

  it.each(['8.8.8.8', '1.1.1.1', '93.184.216.34', '2606:4700:4700::1111'])(
    'allows public address %s',
    (ip) => {
      expect(isPrivateOrReservedAddress(ip)).toBe(false);
    },
  );

  it('fails closed for malformed addresses', () => {
    expect(isPrivateOrReservedAddress('not-an-ip')).toBe(true);
  });
});

describe('URL policy', () => {
  const basePolicy = {
    allowInsecureHttp: false,
    allowPrivateNetwork: false,
    allowlist: [] as string[],
  };

  it('rejects plaintext HTTP unless explicitly allowed', () => {
    expect(() => validateUrlSyntax('http://example.com', basePolicy)).toThrow(AppError);
    expect(() =>
      validateUrlSyntax('http://example.com', { ...basePolicy, allowInsecureHttp: true }),
    ).not.toThrow();
  });

  it('rejects embedded credentials and non-HTTP schemes', () => {
    expect(() => validateUrlSyntax('https://user:pass@example.com', basePolicy)).toThrow(/credentials/);
    expect(() => validateUrlSyntax('file:///etc/passwd', basePolicy)).toThrow(/http or https/);
    expect(() => validateUrlSyntax('javascript:alert(1)', basePolicy)).toThrow(/http or https/);
  });

  it('enforces the egress allowlist', () => {
    expect(() =>
      validateUrlSyntax('https://evil.example.com', {
        ...basePolicy,
        allowlist: ['n8n.example.com'],
      }),
    ).toThrow(/not in EGRESS_ALLOWLIST/);
    expect(() =>
      validateUrlSyntax('https://n8n.example.com', {
        ...basePolicy,
        allowlist: ['n8n.example.com'],
      }),
    ).not.toThrow();
  });

  it('does not treat lookalike domains as allowlisted', () => {
    expect(() =>
      validateUrlSyntax('https://n8n.example.com.evil.test', {
        ...basePolicy,
        allowlist: ['n8n.example.com'],
      }),
    ).toThrow(/not in EGRESS_ALLOWLIST/);
  });
});
