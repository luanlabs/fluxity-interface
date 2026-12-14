import { rpc, scValToNative, xdr } from '@stellar/stellar-sdk';

export const TRANSACTION_CONFIRMATION_DELAY = 10_000;
export const TRANSACTION_CHECK_INTERVAL = 4_000;
export const REQUEST_TIMEOUT = 8_000;

export interface TransactionLookup {
  hash: string;
  preparedLedger: number;
  expiresAt: number;
}

export type TransactionReceipt =
  { status: 'pending' | 'failed' | 'expired' } | { status: 'confirmed'; returnValue?: unknown };

export const readTransactionReceipt = async (
  server: Pick<rpc.Server, 'getTransaction'>,
  horizonUrl: string,
  transaction: TransactionLookup,
  expectsReturnValue: boolean,
): Promise<TransactionReceipt> => {
  let result: rpc.Api.GetTransactionResponse | undefined;
  try {
    result = await server.getTransaction(transaction.hash);
  } catch {
    // Horizon can still find the receipt if the RPC node is unavailable or pruned it.
  }

  if (result?.status === rpc.Api.GetTransactionStatus.FAILED) {
    return { status: 'failed' };
  }
  if (result?.status === rpc.Api.GetTransactionStatus.SUCCESS) {
    if (!expectsReturnValue) return { status: 'confirmed' };
    if (result.returnValue) {
      try {
        const returnValue = scValToNative(result.returnValue);
        if (returnValue != null) return { status: 'confirmed', returnValue };
      } catch {
        // Try the Horizon copy of the metadata.
      }
    }
  }

  try {
    const response = await fetch(
      `${horizonUrl.replace(/\/$/, '')}/transactions/${transaction.hash}`,
      { signal: AbortSignal.timeout(REQUEST_TIMEOUT), cache: 'no-store' },
    );
    if (response.ok) {
      const receipt = await response.json();
      if (receipt.hash === transaction.hash && receipt.successful === false) {
        return { status: 'failed' };
      }
      if (receipt.hash === transaction.hash && receipt.successful === true) {
        if (expectsReturnValue && receipt.result_meta_xdr) {
          try {
            const meta = xdr.TransactionMeta.fromXdr(receipt.result_meta_xdr, 'base64');
            if (meta.type === 'v3' || meta.type === 'v4') {
              const value = meta.value.sorobanMeta?.returnValue;
              return { status: 'confirmed', returnValue: value && scValToNative(value) };
            }
          } catch {
            // A missing or unreadable return value does not change an on-chain success.
          }
        }
        return { status: 'confirmed' };
      }
    }
  } catch {
    // A lookup failure leaves the transaction unresolved.
  }

  if (result?.status === rpc.Api.GetTransactionStatus.SUCCESS) {
    return { status: 'confirmed' };
  }
  if (
    result?.status === rpc.Api.GetTransactionStatus.NOT_FOUND &&
    result.oldestLedger <= transaction.preparedLedger &&
    Number(result.latestLedgerCloseTime) > transaction.expiresAt
  ) {
    return { status: 'expired' };
  }
  return { status: 'pending' };
};

export const readLockupId = (value: unknown): string | undefined => {
  if (typeof value === 'bigint' || (typeof value === 'number' && Number.isSafeInteger(value))) {
    value = value.toString();
  }
  return typeof value === 'string' && /^\d+$/.test(value) ? value : undefined;
};
