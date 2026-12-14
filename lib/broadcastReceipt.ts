import { pubkeyToAddress } from "@cosmjs/amino";
import { sha256 } from "@cosmjs/crypto";
import { fromBech32, fromHex, toBase64, toHex } from "@cosmjs/encoding";
import { decodePubkey } from "@cosmjs/proto-signing";
import { connectComet } from "@cosmjs/tendermint-rpc";
import { AuthInfo, TxRaw } from "cosmjs-types/cosmos/tx/v1beta1/tx";
import { DbTransaction } from "../types";
import { approvedTransaction } from "./transactionIntegrity";

export const transactionId = (bytes: Uint8Array) => toHex(sha256(bytes)).toUpperCase();

// A stored or locally computed hash is a lookup hint, never proof of execution.
export async function findReceipt(
  nodeAddress: string,
  tx: DbTransaction,
  multisigAddress: string,
  hash: string,
) {
  if (!/^[0-9a-f]{64}$/i.test(hash)) throw new Error("Invalid transaction hash");
  const client = await connectComet(nodeAddress);
  try {
    const { nodeInfo, syncInfo } = await client.status();
    if (nodeInfo.network !== tx.chainId) throw new Error("Wrong chain");

    // Some Lava providers reject the unbounded tx_search used by StargateClient.getTx.
    const included = await client.tx({ hash: fromHex(hash), prove: false }).catch(async () => {
      const start = Math.max(1, syncInfo.latestBlockHeight - 49999);
      const { txs } = await client.txSearch({
        query: `tx.hash='${hash}' AND tx.height>=${start} AND tx.height<=${syncInfo.latestBlockHeight}`,
        per_page: 1,
      });
      return txs[0];
    });
    if (!included) return null;

    const raw = TxRaw.decode(included.tx);
    const { signerInfos, fee } = AuthInfo.decode(raw.authInfoBytes);
    const signer = signerInfos[0];
    if (
      transactionId(included.tx) !== hash.toUpperCase() ||
      toBase64(raw.bodyBytes) !== toBase64(approvedTransaction(tx, multisigAddress).body) ||
      signerInfos.length !== 1 ||
      !signer.publicKey ||
      pubkeyToAddress(decodePubkey(signer.publicKey), fromBech32(multisigAddress).prefix) !==
        multisigAddress ||
      signer.sequence.toString() !== tx.sequence.toString() ||
      fee?.gasLimit.toString() !== tx.fee.gas ||
      fee.amount.length !== tx.fee.amount.length ||
      fee.amount.some(
        (coin, i) =>
          coin.denom !== tx.fee.amount[i].denom || coin.amount !== tx.fee.amount[i].amount,
      )
    ) {
      throw new Error("Transaction hash does not match this proposal");
    }
    return { code: included.result.code, log: included.result.log };
  } finally {
    client.disconnect();
  }
}
