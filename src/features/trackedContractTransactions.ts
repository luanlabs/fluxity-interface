import {
  BASE_FEE,
  Contract,
  Transaction,
  TransactionBuilder,
  contract,
  rpc,
} from '@stellar/stellar-sdk';
import { Buffer } from 'buffer';

import informCancelAPI from 'src/features/informCancelAPI';
import informCreateLockupAPI from 'src/features/informCreateLockupAPI';
import informWithdrawAPI from 'src/features/informWithdrawAPI';
import passPhraseToNetworkDetail from 'src/utils/passPhraseToNetworkDetail';
import timeout from 'src/utils/timeout';
import {
  REQUEST_TIMEOUT,
  TRANSACTION_CHECK_INTERVAL,
  TRANSACTION_CONFIRMATION_DELAY,
  TransactionLookup,
  readLockupId,
  readTransactionReceipt,
} from 'src/utils/soroban/transactionReceipt';

type ContractFunction = 'approve' | 'create_lockup' | 'withdraw_lockup' | 'cancel_lockup';

interface TransactionScope {
  account: string;
  networkPassphrase: string;
  fn: ContractFunction;
  lockupId?: string;
}

export interface PendingTransaction extends TransactionScope, TransactionLookup {
  checkAfter: number;
  confirmed?: boolean;
}

interface ContractWrite extends TransactionScope {
  contractAddress: string;
  args: unknown[];
  signTransaction: (xdr: string, options: { network: string }) => Promise<unknown>;
}

export type TrackedResult =
  | { status: 'pending' | 'failed' | 'expired'; hash: string }
  | {
      status: 'confirmed';
      hash: string;
      lockupId?: string;
      returnValue?: unknown;
      synced: boolean;
    };

const STORAGE_PREFIX = 'fluxity:transaction:';
export const TRANSACTIONS_CHANGED = 'fluxity:transactions-changed';
const foreground = new Set<string>();
const retryAfter = new Map<string, number>();

const storageKey = ({ networkPassphrase, hash }: PendingTransaction) =>
  `${STORAGE_PREFIX}${passPhraseToNetworkDetail(networkPassphrase).network}:${hash}`;

const readPending = (key: string): PendingTransaction | undefined => {
  try {
    const value = window.localStorage.getItem(key);
    return value ? JSON.parse(value) : undefined;
  } catch {
    return undefined;
  }
};

export const getPendingTransactions = (): PendingTransaction[] => {
  try {
    return Object.keys(window.localStorage).flatMap((key) => {
      if (!key.startsWith(STORAGE_PREFIX)) return [];
      const transaction = readPending(key);
      return transaction && /^[a-f0-9]{64}$/.test(transaction.hash) ? [transaction] : [];
    });
  } catch {
    return [];
  }
};

export const findPendingTransaction = (
  transactions: PendingTransaction[],
  scope: TransactionScope,
) =>
  transactions.find(
    (transaction) =>
      transaction.account === scope.account &&
      transaction.networkPassphrase === scope.networkPassphrase &&
      transaction.fn === scope.fn &&
      (scope.lockupId === undefined || transaction.lockupId === scope.lockupId),
  );

const savePending = (transaction: PendingTransaction) => {
  window.localStorage.setItem(storageKey(transaction), JSON.stringify(transaction));
  window.dispatchEvent(new Event(TRANSACTIONS_CHANGED));
};

const removePending = (transaction: PendingTransaction) => {
  window.localStorage.removeItem(storageKey(transaction));
  window.dispatchEvent(new Event(TRANSACTIONS_CHANGED));
};

const withLock = async <T>(name: string, work: () => Promise<T>): Promise<T> =>
  navigator.locks ? navigator.locks.request(name, work) : work();

const transactionServer = (networkPassphrase: string) =>
  new rpc.Server(passPhraseToNetworkDetail(networkPassphrase).sorobanRPC, {
    timeout: REQUEST_TIMEOUT,
  });

const broadcast = async (server: rpc.Server, transaction: Transaction) => {
  // A retry sends the same signed envelope and therefore has the same hash.
  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (attempt > 0) await timeout(2_000);
    if (Date.now() >= Number(transaction.timeBounds?.maxTime) * 1000) return;
    try {
      const response = await server.sendTransaction(transaction);
      if (response.status !== 'TRY_AGAIN_LATER') return;
    } catch {
      // The node may have accepted the transaction before losing the response.
    }
  }
};

const checkTransaction = async (
  transaction: PendingTransaction,
  background = false,
): Promise<TrackedResult | undefined> =>
  withLock(storageKey(transaction), async () => {
    const stored = readPending(storageKey(transaction));
    if (!stored && background) return;

    const pending = stored ?? transaction;
    const { network, horizonRPC } = passPhraseToNetworkDetail(pending.networkPassphrase);
    const { hash, fn } = pending;
    if (Date.now() < pending.checkAfter) return { status: 'pending', hash };

    const receipt =
      pending.confirmed && pending.lockupId
        ? { status: 'confirmed' as const, returnValue: undefined }
        : await readTransactionReceipt(
            transactionServer(pending.networkPassphrase),
            horizonRPC,
            pending,
            fn !== 'approve',
          );

    if (receipt.status !== 'confirmed' && pending.confirmed) {
      return { status: 'confirmed', hash, synced: false };
    }
    if (receipt.status !== 'confirmed') {
      if (receipt.status !== 'pending') removePending(pending);
      return { status: receipt.status, hash };
    }

    const lockupId = pending.lockupId ?? readLockupId(receipt.returnValue);
    if (fn === 'approve') {
      removePending(pending);
      return {
        status: 'confirmed',
        hash,
        lockupId,
        returnValue: receipt.returnValue,
        synced: true,
      };
    }

    const confirmed = { ...pending, confirmed: true, lockupId };
    let synced = false;
    if (!stored || !pending.confirmed || pending.lockupId !== lockupId) {
      try {
        savePending(confirmed);
      } catch {
        // Try the API even if the browser refuses the tracking record update.
      }
    }
    try {
      if (lockupId !== undefined) {
        if (fn === 'create_lockup') {
          await informCreateLockupAPI(lockupId, network, !stored || pending.confirmed);
        }
        if (fn === 'withdraw_lockup') await informWithdrawAPI(lockupId, network);
        if (fn === 'cancel_lockup') await informCancelAPI(lockupId, network);
        synced = true;
        removePending(confirmed);
      }
    } catch {
      // Keep the confirmed transaction and lockup ID for the next API attempt.
    }
    return { status: 'confirmed', hash, lockupId, returnValue: receipt.returnValue, synced };
  });

export const submitContractTransaction = async (write: ContractWrite): Promise<TrackedResult> => {
  const { account, networkPassphrase, fn, lockupId, contractAddress, args, signTransaction } =
    write;
  const scope = { account, networkPassphrase, fn, lockupId };
  if (!account || !contractAddress)
    throw new Error('Connect a wallet and select a configured network.');

  const submission = await withLock(`fluxity:wallet:${networkPassphrase}:${account}`, async () => {
    const existing = findPendingTransaction(getPendingTransactions(), scope);
    if (existing) return { existing };

    const server = transactionServer(networkPassphrase);
    const [source, { spec }] = await Promise.all([
      server.getAccount(account),
      contract.Client.from({
        contractId: contractAddress,
        networkPassphrase,
        rpcUrl: server.serverURL.href,
        server,
      }),
    ]);
    const inputs = spec.getFunc(fn).inputs;
    if (args.length !== inputs.length) throw new Error('Unexpected number of contract arguments.');

    const invocation = new Contract(contractAddress).call(
      fn,
      ...inputs.map((input, index) => spec.nativeToScVal(args[index], input.type)),
    );
    const unsigned = new TransactionBuilder(source, { fee: BASE_FEE, networkPassphrase })
      .addOperation(invocation)
      .setTimeout(180)
      .build();
    const simulation = await server.simulateTransaction(unsigned);
    const prepared = rpc.assembleTransaction(unsigned, simulation).build();

    const signedXdr = await signTransaction(prepared.toXDR(), { network: networkPassphrase });
    if (typeof signedXdr !== 'string')
      throw new Error('The wallet did not return a signed transaction.');
    const signed = TransactionBuilder.fromXDR(signedXdr, networkPassphrase);
    const hash = Buffer.from(prepared.hash()).toString('hex');
    if (
      !(signed instanceof Transaction) ||
      Buffer.from(signed.hash()).toString('hex') !== hash ||
      !signed.signatures.length
    ) {
      throw new Error('The wallet did not sign the transaction as prepared.');
    }
    const expiresAt = Number(signed.timeBounds?.maxTime);
    if (Date.now() >= expiresAt * 1000)
      throw new Error('The transaction expired before submission.');

    const transaction: PendingTransaction = {
      ...scope,
      hash,
      preparedLedger: simulation.latestLedger,
      expiresAt,
      // If the page closes during broadcast, allow time for the request to settle.
      checkAfter: Date.now() + 2 * REQUEST_TIMEOUT + 2_000 + TRANSACTION_CONFIRMATION_DELAY,
    };
    try {
      savePending(transaction);
    } catch {
      throw new Error(
        'Enable browser storage so Fluxity can track the transaction before sending it.',
      );
    }
    foreground.add(storageKey(transaction));
    await broadcast(server, signed);
    transaction.checkAfter = Date.now() + TRANSACTION_CONFIRMATION_DELAY;
    try {
      savePending(transaction);
    } catch {
      // The original tracking record still contains the hash.
    }
    return { transaction };
  });

  if (submission.existing) return { status: 'pending', hash: submission.existing.hash };
  const { transaction } = submission;
  try {
    await timeout(TRANSACTION_CONFIRMATION_DELAY);
    const deadline = Date.now() + 45_000;
    do {
      const result = await checkTransaction(transaction);
      if (result && result.status !== 'pending') return result;
      await timeout(TRANSACTION_CHECK_INTERVAL);
    } while (Date.now() < deadline);
  } catch {
    // The background worker will continue checking the saved hash.
  } finally {
    foreground.delete(storageKey(transaction));
  }
  return { status: 'pending', hash: transaction.hash };
};

export const resumePendingTransactions = async (
  onResolved: (transaction: PendingTransaction, result: TrackedResult) => void,
) => {
  await Promise.all(
    getPendingTransactions().map(async (transaction) => {
      const key = storageKey(transaction);
      if (
        foreground.has(key) ||
        Date.now() < Math.max(transaction.checkAfter, retryAfter.get(key) ?? 0)
      ) {
        return;
      }

      foreground.add(key);
      try {
        const result = await checkTransaction(transaction, true);
        if (
          result &&
          (result.status === 'failed' ||
            result.status === 'expired' ||
            (result.status === 'confirmed' && result.synced))
        ) {
          retryAfter.delete(key);
          onResolved(transaction, result);
        } else if (result) {
          retryAfter.set(
            key,
            Date.now() + (result.status === 'pending' ? TRANSACTION_CHECK_INTERVAL : 15_000),
          );
        }
      } catch {
        retryAfter.set(key, Date.now() + 15_000);
      } finally {
        foreground.delete(key);
      }
    }),
  );
};
