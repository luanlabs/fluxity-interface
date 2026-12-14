import { ExternalPages } from 'src/constants/externalPages';
import { IResponseStreamResult } from 'src/models';
import { REQUEST_TIMEOUT } from 'src/utils/soroban/transactionReceipt';

const informCreateLockupAPI = async (id: string, network: string, retry = false) => {
  const url = `${ExternalPages.FLUXITY_API}/${network}/lockup`;
  const isSaved = async () => {
    try {
      const response = await fetch(`${url}/${id}`, {
        cache: 'no-store',
        signal: AbortSignal.timeout(REQUEST_TIMEOUT),
      });
      if (response.ok) {
        const data: IResponseStreamResult = await response.json();
        return data.status === 'success' && String(data.result?.id) === id;
      }
    } catch {
      // Leave verification open if the API cannot be reached yet.
    }
    return false;
  };

  if (retry && (await isSaved())) return;

  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT),
    });
    if (response.status === 204) return;
    if (response.ok && response.status !== 202) {
      const data = await response.json();
      if (data?.status === 'success') return;
    }
  } catch {
    // The API may have stored the lockup before the response was lost.
  }

  if (await isSaved()) return;
  throw new Error('Fluxity has not saved the lockup yet.');
};

export default informCreateLockupAPI;
