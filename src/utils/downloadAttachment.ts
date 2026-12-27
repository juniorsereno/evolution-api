import axios, { AxiosRequestConfig, AxiosResponse } from 'axios';

import { publicHttpAgents } from './outboundAddress';

// Vartana resolves internally in Docker. Only its configured Active Storage entry point
// may use the internal route. Storage redirects always go through the public agents.
export function isStorageEntryPoint(url: URL): boolean {
  return (
    url.origin === process.env.CHATWOOT_STORAGE_ORIGIN &&
    !url.username &&
    !url.password &&
    /^\/rails\/active_storage\/blobs\/(?:redirect\/|proxy\/)?[\w-]+\/[^/]+$/.test(url.pathname)
  );
}

export async function downloadAttachment(
  source: string,
  responseType: 'stream' | 'arraybuffer',
  chatwoot = false,
  options: AxiosRequestConfig = {},
): Promise<AxiosResponse> {
  let current = new URL(source);
  const signal = AbortSignal.timeout(60_000);
  for (let hop = 0; hop <= 5; hop++) {
    if (!['https:', 'http:'].includes(current.protocol) || current.username || current.password) {
      throw new Error('Unsupported attachment URL');
    }
    const internal = chatwoot && hop === 0 && isStorageEntryPoint(current);
    const response = await axios.get(current.href, {
      ...options,
      ...(internal ? {} : publicHttpAgents()),
      signal,
      responseType,
      timeout: 60_000,
      proxy: false,
      maxRedirects: 0,
      validateStatus: (status) => status >= 200 && status < 400,
    });
    if (response.status < 300) return response;
    if (responseType === 'stream') response.data.destroy();
    if (![301, 302, 303, 307, 308].includes(response.status) || !response.headers.location) {
      throw new Error('Invalid attachment redirect');
    }
    current = new URL(response.headers.location, current);
  }
  throw new Error('Too many attachment redirects');
}
