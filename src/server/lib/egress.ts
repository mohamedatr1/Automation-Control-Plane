import dns from 'node:dns';
import net from 'node:net';
import { Agent } from 'undici';
import type { AppConfig } from '../config.js';
import { AppError } from './errors.js';

export interface UrlPolicy {
  allowInsecureHttp: boolean;
  allowPrivateNetwork: boolean;
  allowlist: string[];
}

function ipv4ToInt(ip: string): number {
  return ip.split('.').reduce((acc, part) => (acc << 8) + Number(part), 0) >>> 0;
}

const BLOCKED_V4: Array<[string, number]> = [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
];

const BLOCKED_V6 = new net.BlockList();
// IPv6 transition/prefix ranges that can encode arbitrary IPv4 destinations.
// Blocking all of them when private-network access is disabled is deliberate:
// public IPv4-mapped URLs are not a supported provider target.
BLOCKED_V6.addSubnet('::', 128, 'ipv6');
BLOCKED_V6.addAddress('::1', 'ipv6');
BLOCKED_V6.addSubnet('::ffff:0:0', 96, 'ipv6'); // IPv4-mapped
BLOCKED_V6.addSubnet('64:ff9b::', 96, 'ipv6'); // NAT64
BLOCKED_V6.addSubnet('2001::', 32, 'ipv6'); // Teredo
BLOCKED_V6.addSubnet('2001:db8::', 32, 'ipv6'); // documentation
BLOCKED_V6.addSubnet('2002::', 16, 'ipv6'); // 6to4
BLOCKED_V6.addSubnet('fc00::', 7, 'ipv6'); // unique local
BLOCKED_V6.addSubnet('fe80::', 10, 'ipv6'); // link local
BLOCKED_V6.addSubnet('ff00::', 8, 'ipv6'); // multicast

export function isPrivateOrReservedAddress(ip: string): boolean {
  const bare = ip.replace(/^\[|\]$/g, '');
  const family = net.isIP(bare);
  if (family === 4) {
    const value = ipv4ToInt(bare);
    return BLOCKED_V4.some(([base, bits]) => {
      const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
      return (value & mask) === (ipv4ToInt(base) & mask);
    });
  }
  if (family === 6) {
    return BLOCKED_V6.check(bare, 'ipv6');
  }
  return true;
}

export function validateUrlSyntax(
  raw: string,
  policy: UrlPolicy,
  label = 'URL',
): { url: URL; hostname: string } {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new AppError('VALIDATION_FAILED', `${label} is not a valid URL`, 422);
  }
  if (url.username || url.password) {
    throw new AppError('VALIDATION_FAILED', `${label} must not embed credentials`, 422);
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new AppError('VALIDATION_FAILED', `${label} must use http or https`, 422);
  }
  if (url.protocol === 'http:' && !policy.allowInsecureHttp) {
    throw new AppError(
      'VALIDATION_FAILED',
      `${label} must use https. Set ALLOW_INSECURE_HTTP=true only for local development.`,
      422,
    );
  }
  if (url.port && !/^\d+$/.test(url.port)) {
    throw new AppError('VALIDATION_FAILED', `${label} has an invalid port`, 422);
  }
  if (policy.allowlist.length > 0) {
    const host = url.hostname.toLowerCase();
    const permitted = policy.allowlist.some(
      (entry) =>
        host === entry.toLowerCase() ||
        host.endsWith(`.${entry.replace(/^\*\./, '').toLowerCase()}`),
    );
    if (!permitted) {
      throw new AppError(
        'EGRESS_BLOCKED',
        `${label} host "${host}" is not in EGRESS_ALLOWLIST`,
        400,
      );
    }
  }
  return { url, hostname: url.hostname };
}

export async function resolveAndValidateHost(
  hostname: string,
  allowPrivateNetwork: boolean,
): Promise<Array<{ address: string; family: number }>> {
  // A literal IP needs no DNS resolution.
  const bareHost = hostname.replace(/^\[|\]$/g, '');
  const literalFamily = net.isIP(bareHost);
  if (literalFamily) {
    if (!allowPrivateNetwork && isPrivateOrReservedAddress(bareHost)) {
      throw new AppError(
        'EGRESS_BLOCKED',
        `Destination address ${bareHost} is private or reserved. Set ALLOW_PRIVATE_NETWORK=true only when connecting to a trusted internal n8n instance.`,
        400,
      );
    }
    return [{ address: bareHost, family: literalFamily }];
  }
  let addresses: dns.LookupAddress[];
  try {
    addresses = await dns.promises.lookup(hostname, { all: true, verbatim: true });
  } catch (err) {
    throw new AppError(
      'EGRESS_BLOCKED',
      `Could not resolve host "${hostname}"`,
      400,
      { cause: err },
    );
  }
  if (addresses.length === 0) {
    throw new AppError('EGRESS_BLOCKED', `Host "${hostname}" resolved to no addresses`, 400);
  }
  if (!allowPrivateNetwork) {
    const bad = addresses.find((a) => isPrivateOrReservedAddress(a.address));
    if (bad) {
      throw new AppError(
        'EGRESS_BLOCKED',
        `Host "${hostname}" resolves to a private or reserved address (${bad.address}). Private network access is disabled.`,
        400,
      );
    }
  }
  return addresses;
}

export interface EgressOptions {
  allowPrivateNetwork: boolean;
  allowSelfSignedTls: boolean;
  connectTimeoutMs: number;
}

const agentCache = new Map<string, Agent>();

/**
 * undici Agent whose DNS lookup validates the address that will actually be
 * connected to. This closes the resolve-then-connect (DNS rebinding) gap that
 * a separate pre-flight lookup leaves open.
 */
export function guardedAgent(options: EgressOptions): Agent {
  const cacheKey = `${options.allowPrivateNetwork}:${options.allowSelfSignedTls}:${options.connectTimeoutMs}`;
  const cached = agentCache.get(cacheKey);
  if (cached) return cached;
  const agent = new Agent({
    connectTimeout: options.connectTimeoutMs,
    connect: {
      rejectUnauthorized: !options.allowSelfSignedTls,
      // Custom lookup: validate every resolved address, then hand one back.
      // Typed loosely because undici's LookupFunction mimics net.ConnectOpts.
      lookup: ((
        hostname: string,
        lookupOptions: dns.LookupOptions,
        callback: (err: NodeJS.ErrnoException | null, address: string, family: number) => void,
      ) => {
        dns.lookup(hostname, { all: true, verbatim: true }, (err, addresses) => {
          if (err) return callback(err, '', 4);
          const viable = addresses.filter(
            (a) => options.allowPrivateNetwork || !isPrivateOrReservedAddress(a.address),
          );
          if (viable.length === 0) {
            return callback(
              new Error(`Blocked connection to private/reserved address for ${hostname}`),
              '',
              4,
            );
          }
          const wanted =
            lookupOptions.family === 6
              ? viable.find((a) => a.family === 6)
              : viable.find((a) => a.family === 4) ?? viable[0];
          if (!wanted) return callback(new Error('No viable address'), '', 4);
          // Node passes `all: true` through some connect paths and expects an
          // address array in that case. Returning a single address causes
          // ERR_INVALID_IP_ADDRESS on DNS-named hosts such as localhost.
          if (lookupOptions.all === true) {
            return (callback as unknown as (err: NodeJS.ErrnoException | null, addresses: dns.LookupAddress[]) => void)(
              null,
              viable,
            );
          }
          callback(null, wanted.address, wanted.family);
        });
      }) as never,
    },
  });
  agentCache.set(cacheKey, agent);
  return agent;
}

export function policyFromConfig(config: AppConfig): UrlPolicy {
  return {
    allowInsecureHttp: config.allowInsecureHttp,
    allowPrivateNetwork: config.allowPrivateNetwork,
    allowlist: config.egressAllowlist,
  };
}

export async function closeEgressAgents(): Promise<void> {
  const agents = [...agentCache.values()];
  agentCache.clear();
  await Promise.allSettled(agents.map((a) => a.close()));
}
