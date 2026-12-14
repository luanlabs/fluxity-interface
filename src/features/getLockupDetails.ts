import {
  Account,
  BASE_FEE,
  Contract,
  TransactionBuilder,
  contract,
  rpc,
  scValToNative,
  xdr,
} from '@stellar/stellar-sdk';

import { ExternalPages } from 'src/constants/externalPages';
import { Mainnet, Testnet } from 'src/constants/networks';
import { IResponseStream, IResponseStreamResult, ITokenStream } from 'src/models';
import { REQUEST_TIMEOUT } from 'src/utils/soroban/transactionReceipt';

type LockupDetails =
  | { status: 'found'; data: IResponseStream; source: 'stellar' | 'fluxity' }
  | { status: 'missing' | 'unavailable' };

type ChainLockup = Omit<
  IResponseStream,
  | 'id'
  | 'status'
  | 'amount'
  | 'withdrawn'
  | 'start_date'
  | 'cliff_date'
  | 'end_date'
  | 'cancellable_date'
  | 'token'
> & {
  amount: bigint;
  withdrawn: bigint;
  start_date: bigint;
  cliff_date: bigint;
  end_date: bigint;
  cancellable_date: bigint;
  token: string;
};

export const getLockupDetails = async (
  id: string,
  network: string,
  cachedToken?: ITokenStream,
): Promise<LockupDetails> => {
  const config =
    network === Mainnet.network ? Mainnet : network === Testnet.network ? Testnet : null;
  if (!config || !/^\d+$/.test(id) || BigInt(id) > BigInt('18446744073709551615')) {
    return { status: 'missing' };
  }

  let apiMissing = false;
  try {
    const response = await fetch(`${ExternalPages.FLUXITY_API}/${network}/lockup/${id}`, {
      cache: 'no-store',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT),
    });
    apiMissing = response.status === 404;
    if (response.ok) {
      const body: IResponseStreamResult = await response.json();
      if (body.status === 'success' && String(body.result?.id) === id && body.result.token) {
        return { status: 'found', source: 'fluxity', data: body.result };
      }
    }
  } catch {
    // Stellar can serve the details independently of the index.
  }

  if (!config.contract) return { status: apiMissing ? 'missing' : 'unavailable' };

  try {
    const server = new rpc.Server(config.sorobanRpcUrl, { timeout: REQUEST_TIMEOUT });
    const simulate = (address: string, method: string, ...args: xdr.ScVal[]) => {
      const transaction = new TransactionBuilder(new Account(contract.NULL_ACCOUNT, '0'), {
        fee: BASE_FEE,
        networkPassphrase: config.networkPassphrase,
      })
        .addOperation(new Contract(address).call(method, ...args))
        .setTimeout(30)
        .build();
      return server.simulateTransaction(transaction);
    };
    const result = await simulate(config.contract, 'get_lockup', xdr.ScVal.scvU64(BigInt(id)));
    // Error 24 is returned by Fluxity's get_lockup when the ID is absent.
    if (rpc.Api.isSimulationError(result)) {
      const missing = result.error.split('\n')[0] === 'HostError: Error(Contract, #24)';
      return { status: apiMissing && missing ? 'missing' : 'unavailable' };
    }
    if (!result.result) return { status: 'unavailable' };

    const lockup: ChainLockup = scValToNative(result.result.retval);
    let token = cachedToken;
    if (!token || token.address !== lockup.token) {
      const [name, symbol, decimals] = await Promise.all(
        ['name', 'symbol', 'decimals'].map(async (method) => {
          const metadata = await simulate(lockup.token, method);
          if (!rpc.Api.isSimulationSuccess(metadata) || !metadata.result) {
            throw new Error('Token metadata is temporarily unavailable.');
          }
          return scValToNative(metadata.result.retval);
        }),
      );
      token = { address: lockup.token, name, symbol, decimals, logo: '' };
    }

    const startDate = Number(lockup.start_date);
    const endDate = Number(lockup.end_date);
    const now = Math.floor(Date.now() / 1000);
    const status = lockup.is_cancelled
      ? 'cancelled'
      : now < startDate
        ? 'pending'
        : now < endDate
          ? 'ongoing'
          : 'completed';

    return {
      status: 'found',
      source: 'stellar',
      data: {
        ...lockup,
        id,
        token,
        amount: lockup.amount.toString(),
        withdrawn: lockup.withdrawn.toString(),
        start_date: startDate,
        end_date: endDate,
        cliff_date: Number(lockup.cliff_date),
        cancellable_date: Number(lockup.cancellable_date),
        status,
      },
    };
  } catch {
    return { status: 'unavailable' };
  }
};
