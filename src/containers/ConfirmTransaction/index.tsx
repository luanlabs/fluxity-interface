import { useCallback, useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { UseFormReturn } from 'react-hook-form';
import { readContracts, useBlux, useNetwork } from '@bluxcc/react';

import toast from 'src/components/CToast';
import CModalSuccess from 'src/components/CModalSuccess';
import CProcessModal from 'src/components/CProcessModal';
import SingleButtonModal from 'src/components/SingleButtonModal';
import { FormValues } from 'src/containers/CreateLockup';
import {
  TRANSACTIONS_CHANGED,
  findPendingTransaction,
  getPendingTransactions,
} from 'src/features/trackedContractTransactions';
import useTrackedContract from 'src/hooks/useTrackedContract';
import { OperationType } from 'src/models';
import { calculateTotalAmount } from 'src/utils/calculateTotalAmount';
import capitalizeFirstLetter from 'src/utils/capitalizeFirstLetter';
import toDecimals from 'src/utils/createLockup/toDecimals';
import humanizeAmount from 'src/utils/humanizeAmount';
import passPhraseToNetworkDetail from 'src/utils/passPhraseToNetworkDetail';
import createStreamValues from 'src/utils/soroban/createStreamValues';

interface ConfirmTransactions {
  isConfirmClicked: boolean;
  setIsConfirmClicked: (_: boolean) => void;
  form: UseFormReturn<FormValues>;
  resetFields: () => void;
  operationType: OperationType;
}

const ConfirmTransaction = ({
  isConfirmClicked,
  setIsConfirmClicked,
  form,
  resetFields,
  operationType,
}: ConfirmTransactions) => {
  const { user } = useBlux();
  const router = useRouter();
  const networkPassphrase = useNetwork();
  const { writeContract, isWriting, pendingTransaction } = useTrackedContract(networkPassphrase);
  const address = user?.address ?? '';
  const { contract: contractAddress, network } = passPhraseToNetworkDetail(networkPassphrase);
  const variant = capitalizeFirstLetter(operationType);
  const pendingCreation = pendingTransaction('create_lockup');
  const isPending = Boolean(pendingCreation || pendingTransaction('approve'));
  const preparing = useRef(false);
  const mounted = useRef(false);
  const redirectedHash = useRef<string>();
  const [progress, setProgress] = useState('');
  const [confirmation, setConfirmation] = useState<{
    values: FormValues;
    address: string;
    networkPassphrase: string;
  }>();
  const openLockup = useCallback(
    (hash: string, id: string) => {
      if (!mounted.current || redirectedHash.current === hash) return;
      const key = `fluxity:opened-lockup:${network}:${address}`;
      try {
        if (window.sessionStorage.getItem(key) === hash) return;
        window.sessionStorage.setItem(key, hash);
      } catch {
        // The in-memory guard still protects this page from duplicate redirects.
      }
      redirectedHash.current = hash;
      router.replace(`/${network}/lockup/${id}`);
    },
    [address, network, router],
  );

  useEffect(() => {
    mounted.current = true;
    const openConfirmedCreation = () => {
      const transaction = findPendingTransaction(getPendingTransactions(), {
        account: address,
        networkPassphrase,
        fn: 'create_lockup',
      });
      if (transaction?.confirmed && transaction.lockupId) {
        openLockup(transaction.hash, transaction.lockupId);
      }
    };

    window.addEventListener(TRANSACTIONS_CHANGED, openConfirmedCreation);
    window.addEventListener('storage', openConfirmedCreation);
    openConfirmedCreation();
    return () => {
      mounted.current = false;
      window.removeEventListener(TRANSACTIONS_CHANGED, openConfirmedCreation);
      window.removeEventListener('storage', openConfirmedCreation);
    };
  }, [address, networkPassphrase, openLockup]);

  const checkAllowance = useCallback(async () => {
    if (preparing.current || isWriting || isPending) return;
    if (!address) {
      toast('error', 'Connect your wallet to create a lockup.');
      return;
    }
    if (!contractAddress) {
      toast('error', 'The Fluxity contract is not configured for this network.');
      return;
    }

    preparing.current = true;
    setProgress('Checking token allowance');
    try {
      const values = form.getValues();
      const token = values.token.value.address;
      const amount = toDecimals(calculateTotalAmount(values));
      const allowance = await readContracts<readonly [string | bigint]>(
        [{ address: token, fn: 'allowance', args: [address, contractAddress] }],
        { network: networkPassphrase },
      );

      if (allowance.values[0] == null) throw new Error('Could not determine the token allowance.');
      if (amount > BigInt(allowance.values[0])) {
        setProgress('Waiting for token approval');
        const latestLedger = allowance.raws[0]?.latestLedger;
        if (!latestLedger) throw new Error('Could not determine the current Stellar ledger.');
        const result = await writeContract({
          contractAddress: token,
          fn: 'approve',
          args: [address, contractAddress, amount, latestLedger + 1000],
        });

        if (result?.status === 'failed') toast('error', 'Token approval failed on Stellar.');
        if (result?.status === 'expired')
          toast('error', 'Token approval expired before confirmation.');
        if (result?.status !== 'confirmed') return;
      }
      setConfirmation({ values, address, networkPassphrase });
    } catch (error) {
      toast(
        'error',
        error instanceof Error ? error.message : 'Could not check or approve token access.',
      );
    } finally {
      setProgress('');
      preparing.current = false;
    }
  }, [address, contractAddress, form, isPending, isWriting, networkPassphrase, writeContract]);

  useEffect(() => {
    if (isConfirmClicked) {
      setIsConfirmClicked(false);
      void checkAllowance();
    }
  }, [checkAllowance, isConfirmClicked, setIsConfirmClicked]);

  const createLockup = async () => {
    if (!confirmation || preparing.current || isWriting || isPending) return;
    setConfirmation(undefined);
    if (confirmation.address !== address || confirmation.networkPassphrase !== networkPassphrase) {
      toast('error', 'Your wallet or network changed. Review the transaction again.');
      return;
    }

    preparing.current = true;
    setProgress(`Waiting for ${variant.toLowerCase()} confirmation`);
    try {
      const result = await writeContract({
        contractAddress,
        fn: 'create_lockup',
        args: [createStreamValues(confirmation.values, address, operationType)],
      });

      if (result?.status === 'confirmed') {
        resetFields();
        if (result.lockupId) openLockup(result.hash, result.lockupId);
      }
      if (result?.status === 'pending') resetFields();
      if (result?.status === 'failed') toast('error', `${variant} creation failed on Stellar.`);
      if (result?.status === 'expired')
        toast('error', `${variant} creation expired before confirmation.`);
    } catch (error) {
      toast(
        'error',
        error instanceof Error
          ? error.message
          : `Could not prepare or sign the ${operationType} transaction.`,
      );
    } finally {
      setProgress('');
      preparing.current = false;
    }
  };

  return (
    <>
      <CProcessModal
        title={pendingCreation?.confirmed ? 'Syncing the confirmed lockup with Fluxity' : progress}
        isOpen={Boolean(progress)}
        setIsOpen={() => setProgress('')}
      />
      {confirmation && (
        <CModalSuccess
          successLogoColor="black"
          title="You can now complete your transaction."
          from={confirmation.address}
          to={confirmation.values.address}
          amount={humanizeAmount(calculateTotalAmount(confirmation.values).toString()).toString()}
          amountTitle="Total Amount"
          isOpen
          setIsOpen={() => setConfirmation(undefined)}
          ButtonPart={
            <SingleButtonModal
              buttonText={`Create ${variant}`}
              buttonVariant="form"
              logoColor="#fff"
              onClick={createLockup}
            />
          }
        />
      )}
    </>
  );
};

export default ConfirmTransaction;
