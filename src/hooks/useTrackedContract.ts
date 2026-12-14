import { useBlux } from '@bluxcc/react';
import { useCallback, useEffect, useRef, useState } from 'react';

import {
  TRANSACTIONS_CHANGED,
  PendingTransaction,
  findPendingTransaction,
  getPendingTransactions,
  submitContractTransaction,
} from 'src/features/trackedContractTransactions';

export const usePendingTransactions = () => {
  const [transactions, setTransactions] = useState<PendingTransaction[]>([]);

  useEffect(() => {
    const refresh = () => setTransactions(getPendingTransactions());
    refresh();
    window.addEventListener(TRANSACTIONS_CHANGED, refresh);
    window.addEventListener('storage', refresh);
    return () => {
      window.removeEventListener(TRANSACTIONS_CHANGED, refresh);
      window.removeEventListener('storage', refresh);
    };
  }, []);

  return transactions;
};

type WriteRequest = Omit<
  Parameters<typeof submitContractTransaction>[0],
  'account' | 'networkPassphrase' | 'signTransaction'
>;

const useTrackedContract = (networkPassphrase: string) => {
  const { user, signTransaction } = useBlux();
  const account = user?.address ?? '';
  const transactions = usePendingTransactions();
  const writing = useRef(false);
  const [isWriting, setIsWriting] = useState(false);

  const writeContract = useCallback(
    async (request: WriteRequest) => {
      if (writing.current) return;
      writing.current = true;
      setIsWriting(true);
      try {
        return await submitContractTransaction({
          ...request,
          account,
          networkPassphrase,
          signTransaction,
        });
      } finally {
        writing.current = false;
        setIsWriting(false);
      }
    },
    [account, networkPassphrase, signTransaction],
  );

  return {
    writeContract,
    isWriting,
    pendingTransaction: (fn: WriteRequest['fn'], lockupId?: string) =>
      findPendingTransaction(transactions, { account, networkPassphrase, fn, lockupId }),
  };
};

export default useTrackedContract;
