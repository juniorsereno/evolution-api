import { type LookupAddress } from 'node:dns';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';

import { BadRequestException } from '@exceptions';

import { allowsInternalNetwork, bareHost, InternalAddressError, isInternalAddress } from './outboundAddress';

export async function resolvePublicHost(host: string): Promise<string> {
  const target = bareHost(host?.trim() ?? '');
  if (allowsInternalNetwork()) return target;

  if (isIP(target)) {
    if (isInternalAddress(target)) throw new BadRequestException(new InternalAddressError(target).message);
    return target;
  }

  let addresses: LookupAddress[];
  try {
    addresses = await lookup(target, { all: true, verbatim: true });
  } catch {
    throw new BadRequestException(`The host "${target}" could not be resolved`);
  }

  if (addresses.length === 0 || addresses.some(({ address }) => isInternalAddress(address))) {
    throw new BadRequestException(new InternalAddressError(target).message);
  }

  return (addresses.find(({ family }) => family === 4) ?? addresses[0]).address;
}

export async function assertPublicUrl(value: string): Promise<void> {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new BadRequestException('The url is not valid');
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new BadRequestException('Only http and https urls are accepted');
  }

  await resolvePublicHost(url.hostname);
}

export async function assertPublicMediaUrl(media: unknown): Promise<void> {
  if (typeof media === 'string' && /^https?:\/\//i.test(media.trim())) await assertPublicUrl(media.trim());
}
