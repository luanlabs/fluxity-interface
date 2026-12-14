import { useCallback, useEffect, useState } from 'react';

import BN from 'src/utils/BN';
import toast from 'src/components/CToast';
import CButton from 'src/components/CButton';
import formatUnits from 'src/utils/formatUnits';
import CPageCard from 'src/components/CPageCard';
import humanizeAmount from 'src/utils/humanizeAmount';
import explorersLink from 'src/constants/explorersLink';
import CSummaryField from 'src/components/CSummaryField';
import CModalSuccess from 'src/components/CModalSuccess';
import CProcessModal from 'src/components/CProcessModal';
import useTrackedContract from 'src/hooks/useTrackedContract';
import SingleButtonModal from 'src/components/SingleButtonModal';
import capitalizeFirstLetter from 'src/utils/capitalizeFirstLetter';
import calculateStreamAmounts from 'src/utils/calculateStreamAmount';
import calculateVestingAmounts from 'src/utils/calculateVestingAmount';
import { ITokenStream, CancelAmounts, OperationType } from 'src/models';
import passPhraseToNetworkDetail from 'src/utils/passPhraseToNetworkDetail';

interface SenderStatusCardProps {
  amount: string;
  startDate: number;
  endDate: number;
  cliffDate: number;
  rate: string;
  token: ITokenStream;
  isCancelled: boolean;
  withdrawn: string;
  isCancelable: boolean;
  id: string;
  setCancelAmount: (_: CancelAmounts) => void;
  cancelAmount: CancelAmounts;
  isStreamCancelled: boolean;
  setIsOpenCancelModal: (_: boolean) => void;
  isOpenCancelModal: boolean;
  operationType: OperationType;
  isVesting: boolean;
  networkPassphrase: string;
}

const SenderStatusCard = ({
  amount,
  startDate,
  endDate,
  cliffDate,
  rate,
  token,
  isCancelled,
  withdrawn,
  isCancelable,
  id,
  setCancelAmount,
  cancelAmount,
  isStreamCancelled,
  setIsOpenCancelModal,
  isOpenCancelModal,
  operationType,
  isVesting,
  networkPassphrase,
}: SenderStatusCardProps) => {
  const { writeContract, isWriting, pendingTransaction } = useTrackedContract(networkPassphrase);

  const [isApprovalOpen, setIsApprovalOpen] = useState(false);
  const [confirmation, setConfirmation] = useState<{
    hash: string;
    hasAmounts: boolean;
    synced: boolean;
  }>();

  const { contract: contractAddress } = passPhraseToNetworkDetail(networkPassphrase);
  const isPending = isWriting || Boolean(pendingTransaction('cancel_lockup', id));

  const handleCancelClick = useCallback(async () => {
    if (!isCancelable || isStreamCancelled || isPending) return;
    setIsApprovalOpen(true);
    try {
      const result = await writeContract({
        contractAddress,
        fn: 'cancel_lockup',
        args: [BigInt(id)],
        lockupId: id,
      });
      if (result?.status === 'failed') toast('error', 'Cancellation failed on Stellar.');
      if (result?.status === 'expired') toast('error', 'Cancellation expired before confirmation.');
      if (result?.status !== 'confirmed') return;

      const amounts = result.returnValue;
      const hasAmounts =
        Array.isArray(amounts) && typeof amounts[0] === 'bigint' && typeof amounts[1] === 'bigint';
      if (hasAmounts) {
        setCancelAmount({ senderAmount: amounts[0], receiverAmount: amounts[1] });
      }
      setConfirmation({ hash: result.hash, hasAmounts, synced: result.synced });
    } catch (error) {
      toast(
        'error',
        error instanceof Error ? error.message : 'Could not prepare or sign the cancellation.',
      );
    } finally {
      setIsApprovalOpen(false);
    }
  }, [
    contractAddress,
    id,
    isCancelable,
    isPending,
    isStreamCancelled,
    setCancelAmount,
    writeContract,
  ]);

  useEffect(() => {
    if (isOpenCancelModal) {
      setIsOpenCancelModal(false);
      void handleCancelClick();
    }
  }, [handleCancelClick, isOpenCancelModal, setIsOpenCancelModal]);

  const handleModalButton = () => {
    setConfirmation(undefined);
  };

  const senderAmount = humanizeAmount(
    isVesting
      ? calculateVestingAmounts(
          startDate,
          endDate,
          cliffDate,
          isCancelled,
          withdrawn,
          rate,
          amount,
        ).senderAmount.toString()
      : calculateStreamAmounts(
          startDate,
          endDate,
          cliffDate,
          isCancelled,
          withdrawn,
          amount,
        ).senderAmount.toString(),
  );

  const cancelledAmount = new BN(
    formatUnits(cancelAmount.senderAmount.toString(), Number(token.decimals)),
  ).toString();

  const SenderStatusCardTitle = (
    <div className="w-full flex justify-between items-center pb-4 pl-4 sm:hidden">
      <h1 className="text-2xl text-midnightBlue">Status</h1>
      <CButton
        variant="simple"
        color="outline"
        content={`Cancel ${capitalizeFirstLetter(operationType)}`}
        disabled={!isCancelable || isStreamCancelled || isPending}
        className={`w-[146px] !py-2 h-[40px] text-[14px] ${
          (!isCancelable || isStreamCancelled) &&
          '!text-softGray !border-softGray hover:!bg-transparent'
        }`}
        onClick={handleCancelClick}
      />
    </div>
  );

  const ModalButton = (
    <SingleButtonModal
      buttonText="Close"
      buttonVariant="form"
      logoColor="#fff"
      onClick={handleModalButton}
    />
  );

  return (
    <div className="w-full sm:pb-4">
      <CPageCard
        title={SenderStatusCardTitle}
        borderStatus="bordered"
        className="px-3 py-4 mb-4 sm:pb-1 sm:mb-0 sm:pt-3 w-full"
      >
        <div className="grid gap-2 text-midnightBlue">
          <CSummaryField
            hideDivider
            label="Remaining amount"
            value={isStreamCancelled ? '0' : senderAmount}
            fieldSize="large"
          />
        </div>

        <CProcessModal
          isOpen={isApprovalOpen}
          setIsOpen={setIsApprovalOpen}
          title={`Waiting for ${operationType} cancellation confirmation`}
        />

        {confirmation && (
          <CModalSuccess
            tooltipTitle="Cancel"
            tooltipDetails={`This is the amount refunded to your wallet after ${operationType} cancellation`}
            successLogoColor="green"
            title={`${capitalizeFirstLetter(operationType)} cancellation confirmed on Stellar`}
            message={
              confirmation.synced ? undefined : 'Fluxity is still syncing this cancellation.'
            }
            token={token.symbol}
            amountTitle="Amount"
            amount={
              confirmation.hasAmounts ? humanizeAmount(cancelledAmount).toString() : undefined
            }
            explorerLink={`${explorersLink(networkPassphrase)}/transactions/${confirmation.hash}`}
            isOpen
            setIsOpen={handleModalButton}
            ButtonPart={ModalButton}
          />
        )}
      </CPageCard>
    </div>
  );
};

export default SenderStatusCard;
