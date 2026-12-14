import { useCallback, useEffect, useRef, useState } from 'react';
import { UseFormReturn } from 'react-hook-form';
import { readContracts, useBlux, useNetwork } from '@bluxcc/react';

import toast from 'src/components/CToast';
import CModalSuccess from 'src/components/CModalSuccess';
import CProcessModal from 'src/components/CProcessModal';
import DoubleButtonModal from 'src/components/DoubleButtonModal';
import SingleButtonModal from 'src/components/SingleButtonModal';
import explorersLink from 'src/constants/explorersLink';
import { FormValues } from 'src/containers/CreateLockup';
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
  const networkPassphrase = useNetwork();
  const { writeContract, isWriting, pendingTransaction } = useTrackedContract(networkPassphrase);
  const address = user?.address ?? '';
  const { contract: contractAddress } = passPhraseToNetworkDetail(networkPassphrase);
  const variant = capitalizeFirstLetter(operationType);
  const pendingCreation = pendingTransaction('create_lockup');
  const isPending = Boolean(pendingCreation || pendingTransaction('approve'));
  const preparing = useRef(false);
  const [progress, setProgress] = useState('');
  const [confirmation, setConfirmation] = useState<{
    values: FormValues;
    address: string;
    networkPassphrase: string;
  }>();
  const [streamDetails, setStreamDetails] = useState<{
    hash: string;
    id?: string;
    synced: boolean;
    networkPassphrase: string;
  }>();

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
        setStreamDetails({
          hash: result.hash,
          id: result.lockupId,
          synced: result.synced,
          networkPassphrase,
        });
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

  const closeSuccess = () => setStreamDetails(undefined);
  const resultNetwork =
    streamDetails && passPhraseToNetworkDetail(streamDetails.networkPassphrase).network;

  return (
    <>
      <CProcessModal
        title={pendingCreation?.confirmed ? 'Syncing the confirmed lockup with Fluxity' : progress}
        isOpen={Boolean(progress)}
        setIsOpen={() => setProgress('')}
      />
      {streamDetails && resultNetwork && (
        <CModalSuccess
          successLogoColor="green"
          title="Transaction confirmed on Stellar"
          message={
            streamDetails.synced
              ? undefined
              : 'Fluxity is still syncing this lockup. You can track its progress in the app.'
          }
          explorerLink={`${explorersLink(streamDetails.networkPassphrase)}/transactions/${streamDetails.hash}`}
          isOpen
          setIsOpen={closeSuccess}
          ButtonPart={
            streamDetails.id && streamDetails.synced ? (
              <DoubleButtonModal
                buttonText={`View ${variant} Details`}
                closeOnClick={closeSuccess}
                id={streamDetails.id}
                network={resultNetwork}
              />
            ) : (
              <SingleButtonModal buttonText="Close" buttonVariant="form" onClick={closeSuccess} />
            )
          }
        />
      )}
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
