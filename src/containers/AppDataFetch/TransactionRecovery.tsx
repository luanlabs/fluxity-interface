import { useEffect } from 'react';
import Link from 'next/link';

import toast from 'src/components/CToast';
import explorersLink from 'src/constants/explorersLink';
import { resumePendingTransactions } from 'src/features/trackedContractTransactions';
import { usePendingTransactions } from 'src/hooks/useTrackedContract';
import passPhraseToNetworkDetail from 'src/utils/passPhraseToNetworkDetail';

const actionLabels = {
  approve: 'Token approval',
  create_lockup: 'Lockup creation',
  withdraw_lockup: 'Lockup withdrawal',
  cancel_lockup: 'Lockup cancellation',
};

const TransactionRecovery = ({ account }: { account: string }) => {
  const transactions = usePendingTransactions().filter(
    (transaction) => transaction.account === account,
  );

  useEffect(() => {
    const resume = () => {
      void resumePendingTransactions((transaction, result) => {
        if (transaction.account !== account) return;
        const action = actionLabels[transaction.fn];
        if (result.status === 'confirmed') toast('success', `${action} completed.`);
        if (result.status === 'failed') toast('error', `${action} failed on Stellar.`);
        if (result.status === 'expired') toast('error', `${action} expired before confirmation.`);
      });
    };

    resume();
    const timer = window.setInterval(resume, 4_000);
    window.addEventListener('online', resume);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('online', resume);
    };
  }, [account]);

  if (!transactions.length) return null;

  return (
    <aside
      aria-live="polite"
      aria-label="Pending transactions"
      className="fixed bottom-20 right-4 z-20 max-h-[35vh] w-80 max-w-[calc(100%-2rem)] space-y-2 overflow-auto"
    >
      {transactions.map((transaction) => {
        const { network } = passPhraseToNetworkDetail(transaction.networkPassphrase);
        const explorer = explorersLink(transaction.networkPassphrase);
        return (
          <div
            key={transaction.hash}
            className="rounded-xl border border-lightGray bg-white p-3 text-sm text-midnightBlue shadow-lg"
          >
            <p className="font-medium">
              {actionLabels[transaction.fn]} on {network}
            </p>
            <p>
              {transaction.confirmed
                ? transaction.lockupId
                  ? 'Confirmed on Stellar. Syncing with Fluxity.'
                  : 'Confirmed on Stellar. Retrieving the lockup ID.'
                : 'Waiting for Stellar confirmation.'}
            </p>
            <div className="flex flex-wrap gap-x-3">
              {transaction.fn === 'create_lockup' &&
                transaction.confirmed &&
                transaction.lockupId && (
                  <Link className="underline" href={`/${network}/lockup/${transaction.lockupId}`}>
                    View lockup
                  </Link>
                )}
              <a
                className="underline"
                href={`${explorer}/transactions/${transaction.hash}`}
                target="_blank"
                rel="noreferrer"
              >
                View transaction
              </a>
            </div>
          </div>
        );
      })}
    </aside>
  );
};

export default TransactionRecovery;
