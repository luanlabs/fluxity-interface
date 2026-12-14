import fetch from 'src/utils/request';
import { ExternalPages } from 'src/constants/externalPages';
import { REQUEST_TIMEOUT } from 'src/utils/soroban/transactionReceipt';

const informWithdrawAPI = async (id: string, network: string) => {
  await fetch(`${ExternalPages.FLUXITY_API}/${network}/lockup`, {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      id,
    }),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT),
  });
};

export default informWithdrawAPI;
