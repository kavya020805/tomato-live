import { createHmac } from 'node:crypto';
import { isIPv4, isIPv6 } from 'node:net';

// Combine equivalent IPv4 spellings. One IPv6 customer controls a whole /64.
export function normalizeIp(value: string) {
  const address = value.split('%')[0]!;
  if (isIPv4(address)) return address;
  if (!isIPv6(address)) return;
  const [head = '', tail] = new URL(`http://[${address}]`).hostname
    .slice(1, -1)
    .split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const groups = [
    ...left,
    ...Array<string>(8 - left.length - right.length).fill('0'),
    ...right,
  ].map((group) => parseInt(group, 16));
  if (groups.slice(0, 5).every((group) => !group) && groups[5] === 0xffff)
    return groups
      .slice(6)
      .flatMap((group) => [group >> 8, group & 255])
      .join('.');
  return (
    groups
      .slice(0, 4)
      .map((group) => group.toString(16))
      .join(':') + '::/64'
  );
}

// An unkeyed digest of an IPv4 address can be reversed by trying them all.
export function createSubject(secret: Buffer) {
  const key = createHmac('sha256', secret)
    .update('rate-limit-subject-v1')
    .digest();
  return (kind: 'actor' | 'ip' | 'demo', value: string) =>
    createHmac('sha256', key)
      .update(kind + ':' + value)
      .digest()
      .subarray(0, 16);
}
