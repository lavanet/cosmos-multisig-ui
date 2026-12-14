import { findReceipt, transactionId } from "../../../../lib/broadcastReceipt";
import { approvedTransaction, verifiedSignatures } from "../../../../lib/transactionIntegrity";
import { hasExec } from "../../../../lib/authz/messages";
import { preflightExec } from "../../../../lib/authz/preflight";
import { validateCancelUnbondingMessages } from "../../../../lib/cancelUnbonding";
import { isChainInfoFilled } from "@/context/ChainsContext/helpers";
import { toastError, toastSuccess } from "@/lib/utils";
import { MultisigThresholdPubkey } from "@cosmjs/amino";
import { fromBase64 } from "@cosmjs/encoding";
import {
  Account,
  BroadcastTxError,
  StargateClient,
  makeMultisignedTxBytes,
} from "@cosmjs/stargate";
import { assert } from "@cosmjs/utils";
import { GetServerSideProps } from "next";
import { useRouter } from "next/router";
import { useEffect, useState, useRef, useMemo } from "react";
import { toast } from "sonner";
import CompletedTransaction from "../../../../components/dataViews/CompletedTransaction";
import ThresholdInfo from "../../../../components/dataViews/ThresholdInfo";
import TransactionInfo from "../../../../components/dataViews/TransactionInfo";
import TransactionSigning from "../../../../components/forms/TransactionSigning";
import Button from "../../../../components/inputs/Button";
import Page from "../../../../components/layout/Page";
import StackableContainer from "../../../../components/layout/StackableContainer";
import { useChains } from "../../../../context/ChainsContext";
import { findTransactionByID } from "../../../../lib/graphqlHelpers";
import { getMultisigAccount } from "../../../../lib/multisigHelpers";
import { requestJson } from "../../../../lib/request";
import { dbTxFromJson } from "../../../../lib/txMsgHelpers";
import { DbSignature, DbTransaction } from "../../../../types";

interface Props {
  props: {
    transactionJSON: string;
    transactionID: string;
    txHash: string | null;
    signatures: DbSignature[];
  };
}

export const getServerSideProps: GetServerSideProps = async (context): Promise<Props> => {
  // get transaction info
  const transactionID = context.params?.transactionID?.toString();
  assert(transactionID, "Transaction ID missing");
  let transactionJSON;
  let txHash;
  let signatures;
  try {
    console.log("Function `findTransactionByID` invoked", transactionID);
    const getRes = await findTransactionByID(transactionID);
    console.log("success", getRes.data);
    txHash = getRes.data.getTransaction.txHash;
    transactionJSON = getRes.data.getTransaction.dataJSON;
    signatures = getRes.data.getTransaction.signatures;
  } catch (err: unknown) {
    console.log(err);
  }
  return {
    props: {
      transactionJSON,
      txHash,
      transactionID,
      signatures,
    },
  };
};

type BroadcastAttempt = { hash: string; accepted: boolean };

// Keep only the public ID and acknowledgement in this tab, never signed bytes.
function rememberAttempt(key: string, attempt: BroadcastAttempt | null) {
  try {
    if (attempt) sessionStorage.setItem(key, JSON.stringify(attempt));
    else sessionStorage.removeItem(key);
  } catch {
    // Storage can be disabled. Keep tracking the transaction in memory.
  }
}

function readAttempt(key: string): BroadcastAttempt | null {
  try {
    const value = JSON.parse(sessionStorage.getItem(key) || "null");
    if (
      typeof value?.hash === "string" &&
      /^[A-F0-9]{64}$/.test(value.hash) &&
      typeof value.accepted === "boolean"
    ) {
      return value;
    }
  } catch {
    // Ignore unavailable storage and malformed entries.
  }
  return null;
}

function signedBytes(
  tx: DbTransaction,
  pubkey: MultisigThresholdPubkey,
  address: string,
  verified: DbSignature[],
) {
  return makeMultisignedTxBytes(
    pubkey,
    tx.sequence,
    tx.fee,
    approvedTransaction(tx, address).body,
    new Map(verified.map((s) => [s.address, fromBase64(s.signature)])),
  );
}

const TransactionPage = ({
  transactionJSON,
  transactionID,
  signatures,
  txHash,
}: Props["props"]) => {
  const { chain } = useChains();
  const [currentSignatures, setCurrentSignatures] = useState(signatures);
  const [validSignatures, setValidSignatures] = useState<DbSignature[]>([]);
  const [integrityError, setIntegrityError] = useState("");
  const [receipt, setReceipt] = useState<{ hash: string; code: number; log?: string }>();
  const [isBroadcasting, setIsBroadcasting] = useState(false);
  const [attempt, setAttempt] = useState<BroadcastAttempt | null>(null);
  const submittedHash = attempt?.hash;
  const [saveWarning, setSaveWarning] = useState("");
  const [hashNotice, setHashNotice] = useState("");
  const broadcasting = useRef(false);
  const [accountOnChain, setAccountOnChain] = useState<Account | null>(null);
  const [pubkey, setPubkey] = useState<MultisigThresholdPubkey>();
  const txInfo = useMemo(() => dbTxFromJson(transactionJSON), [transactionJSON]);
  const router = useRouter();
  const multisigAddress = router.query.address?.toString();

  const attemptKey = `broadcast:${txInfo?.chainId}:${multisigAddress}:${transactionID}`;

  useEffect(() => {
    setAttempt(readAttempt(attemptKey));
  }, [attemptKey]);

  const addSignature = (signature: DbSignature) => {
    setCurrentSignatures((prevState: DbSignature[]) => [...prevState, signature]);
  };

  useEffect(() => {
    (async function fetchMultisig() {
      try {
        if (!multisigAddress || !isChainInfoFilled(chain) || !chain.nodeAddress) {
          return;
        }

        const client = await StargateClient.connect(chain.nodeAddress);
        const result = await (async () => {
          try {
            return await getMultisigAccount(multisigAddress, chain.addressPrefix, client);
          } finally {
            client.disconnect();
          }
        })();

        setPubkey(result[0]);
        setAccountOnChain(result[1]);
      } catch (e) {
        console.error("Failed to find multisig address:", e);
        toastError({
          description: "Failed to find multisig address",
          fullError: e instanceof Error ? e : undefined,
        });
      }
    })();
  }, [chain, multisigAddress]);

  useEffect(() => {
    let active = true;
    setValidSignatures([]);
    setIntegrityError("");
    const tx = dbTxFromJson(transactionJSON);
    if (!pubkey || !tx || !multisigAddress || !chain.addressPrefix) return;
    if (tx.chainId !== chain.chainId) {
      setIntegrityError("Transaction belongs to a different chain");
      return;
    }
    verifiedSignatures(tx, pubkey, chain.addressPrefix, currentSignatures, multisigAddress)
      .then((valid) => {
        if (active) setValidSignatures(valid);
      })
      .catch((error) => {
        if (active) setIntegrityError(error.message);
      });
    return () => {
      active = false;
    };
  }, [
    transactionJSON,
    pubkey,
    currentSignatures,
    multisigAddress,
    chain.addressPrefix,
    chain.chainId,
  ]);

  // Rebuild the ID for older broadcasts whose confirmation timed out before it was saved.
  // An advanced sequence alone does not mean this proposal was included.
  const savedHash = txHash?.toUpperCase();
  const candidateHash = useMemo(() => {
    if (
      !pubkey ||
      !txInfo ||
      !multisigAddress ||
      submittedHash ||
      !accountOnChain ||
      validSignatures.length < Number(pubkey.value.threshold) ||
      (!savedHash && accountOnChain.sequence <= txInfo.sequence)
    ) {
      return "";
    }
    return transactionId(signedBytes(txInfo, pubkey, multisigAddress, validSignatures));
  }, [txInfo, pubkey, multisigAddress, validSignatures, accountOnChain, submittedHash, savedHash]);

  const lookupHash = submittedHash || savedHash || candidateHash;
  const unknownSubmission = attempt?.accepted === false;
  const pendingHash = submittedHash || (savedHash === candidateHash ? candidateHash : "");

  useEffect(() => {
    if (
      !lookupHash ||
      !chain.nodeAddress ||
      !multisigAddress ||
      !txInfo ||
      txInfo.chainId !== chain.chainId
    ) {
      return;
    }
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    let attempts = 0;
    const checkReceipt = async () => {
      try {
        const result = await findReceipt(chain.nodeAddress, txInfo, multisigAddress, lookupHash);
        if (!active) return;
        if (result) {
          setReceipt({ hash: lookupHash, ...result });
          setHashNotice("");
          return;
        }
      } catch (error) {
        if (!active) return;
        if (!pendingHash) {
          setHashNotice(
            error instanceof Error ? error.message : "Could not check transaction status.",
          );
          return;
        }
      }
      if (pendingHash && ++attempts < 20) {
        timer = setTimeout(checkReceipt, 3000);
      } else if (pendingHash || savedHash) {
        setHashNotice("Confirmation unavailable. Refresh to check again.");
      }
    };
    void checkReceipt();
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [
    lookupHash,
    pendingHash,
    savedHash,
    txInfo,
    chain.nodeAddress,
    chain.chainId,
    multisigAddress,
  ]);

  const broadcastTx = async () => {
    if (broadcasting.current || pendingHash || receipt) return;
    broadcasting.current = true;
    const loadingToastId = toast.loading("Broadcasting transaction");

    try {
      setIsBroadcasting(true);

      assert(accountOnChain, "Account on chain value missing.");
      assert(
        typeof accountOnChain.accountNumber === "number",
        "Account on chain is missing an accountNumber",
      );
      assert(pubkey, "Pubkey not found on chain or in database");
      assert(txInfo, "Transaction not found in database");
      assert(multisigAddress, "Multisig address missing");
      assert(txInfo.chainId === chain.chainId, "Transaction belongs to a different chain");
      const verified = await verifiedSignatures(
        txInfo,
        pubkey,
        chain.addressPrefix,
        currentSignatures,
        multisigAddress,
      );
      assert(
        verified.length >= Number(pubkey.value.threshold),
        "Not enough valid member signatures",
      );
      const signedTxBytes = signedBytes(txInfo, pubkey, multisigAddress, verified);

      await validateCancelUnbondingMessages(chain.nodeAddress, txInfo.msgs, multisigAddress);
      if (hasExec(txInfo.msgs)) {
        const used = await preflightExec(
          chain.nodeAddress,
          chain.addressPrefix,
          txInfo,
          pubkey,
          signedTxBytes,
        );
        if (used > Number(txInfo.fee.gas)) {
          throw new Error("Gas limit is no longer sufficient. Create a new proposal.");
        }
      }
      const broadcaster = await StargateClient.connect(chain.nodeAddress);
      const hash = transactionId(signedTxBytes);
      try {
        const account = await broadcaster.getAccount(multisigAddress);
        assert(
          account?.sequence === txInfo.sequence && account.accountNumber === txInfo.accountNumber,
          "Multisig sequence changed. Create a new proposal.",
        );
        assert((await broadcaster.getChainId()) === txInfo.chainId, "Wrong chain");

        // A refresh may interrupt the response even after the node received the request.
        const unknown = { hash, accepted: false };
        rememberAttempt(attemptKey, unknown);
        // Start receipt checks on a slow reply, but still handle the eventual node response.
        const timeout = setTimeout(() => {
          toast.dismiss(loadingToastId);
          setHashNotice("");
          setAttempt(unknown);
        }, 15000);
        try {
          const accepted = await broadcaster.broadcastTxSync(signedTxBytes);
          assert(accepted === hash, "Node returned an unexpected transaction ID");
        } catch (error) {
          if (error instanceof BroadcastTxError) {
            rememberAttempt(attemptKey, null);
            setAttempt(null);
            setHashNotice("");
            throw error;
          }
          // No definitive rejection. Look up the exact bytes without submitting them again.
          setHashNotice("");
          setAttempt(unknown);
          return;
        } finally {
          clearTimeout(timeout);
        }
      } finally {
        broadcaster.disconnect();
      }
      const accepted = { hash, accepted: true };
      rememberAttempt(attemptKey, accepted);
      setHashNotice("");
      setAttempt(accepted);
      toastSuccess("Transaction broadcasted with hash", hash);
      void requestJson(`/api/transaction/${transactionID}`, {
        body: { txHash: hash },
        keepalive: true,
      }).catch(() => {
        setSaveWarning(
          "Broadcast accepted. Could not save the transaction ID. Copy it before leaving.",
        );
      });
    } catch (e) {
      console.error("Failed to broadcast tx:", e);
      toastError({
        description: "Failed to broadcast tx",
        fullError: e instanceof Error ? e : undefined,
      });
    } finally {
      broadcasting.current = false;
      setIsBroadcasting(false);
      toast.dismiss(loadingToastId);
    }
  };

  const isThresholdMet = pubkey
    ? validSignatures.length >= Number(pubkey.value.threshold) && !integrityError
    : false;

  return (
    <Page
      goBack={
        chain.registryName
          ? {
              pathname: `/${chain.registryName}/${multisigAddress}`,
              title: "multisig",
            }
          : undefined
      }
    >
      <StackableContainer base>
        <StackableContainer>
          <h1>
            {receipt
              ? receipt.code === 0
                ? "Completed Transaction"
                : "Failed Transaction"
              : unknownSubmission
              ? "Submission status unknown"
              : pendingHash
              ? "Broadcasted Transaction"
              : "In Progress Transaction"}
          </h1>
        </StackableContainer>
        {hashNotice && <p role="status">{hashNotice}</p>}
        {saveWarning && <p role="alert">{saveWarning}</p>}
        {integrityError && <p role="alert">{integrityError}</p>}
        {currentSignatures.length > validSignatures.length && (
          <p>Only valid, distinct member signatures count toward approval.</p>
        )}
        {receipt || pendingHash ? (
          <CompletedTransaction
            transactionHash={receipt?.hash || pendingHash}
            unknownSubmission={unknownSubmission}
            code={receipt?.code}
            log={receipt?.log}
          />
        ) : (
          <StackableContainer lessPadding lessMargin>
            {txInfo && (
              <p>
                Nonce (sequence) <strong>{txInfo.sequence}</strong>
              </p>
            )}
            {pubkey ? <ThresholdInfo signatures={validSignatures} pubkey={pubkey} /> : null}
            {isThresholdMet ? (
              <>
                <Button
                  label={isBroadcasting ? "Broadcasting..." : "Broadcast Transaction"}
                  onClick={broadcastTx}
                  primary
                  disabled={isBroadcasting}
                />
              </>
            ) : null}
            {pubkey && txInfo && !integrityError ? (
              <TransactionSigning
                tx={txInfo}
                transactionID={transactionID}
                pubkey={pubkey}
                signatures={validSignatures}
                addSignature={addSignature}
              />
            ) : null}
          </StackableContainer>
        )}
        {txInfo ? <TransactionInfo tx={txInfo} /> : null}
      </StackableContainer>
    </Page>
  );
};

export default function TransactionRoute(props: Props["props"]) {
  const { query } = useRouter();
  return <TransactionPage key={`${query.address}/${props.transactionID}`} {...props} />;
}
