import { fireEvent, render, screen } from "@testing-library/react";
import { StargateClient } from "@cosmjs/stargate";
import TransactionPage from "../pages/[chainName]/[address]/transaction/[transactionID]";
import { findReceipt } from "./broadcastReceipt";
import { requestJson } from "./request";
import { getMultisigAccount } from "./multisigHelpers";

jest.mock("next/router", () => ({ useRouter: () => ({ query: { address: "multisig" } }) }));
jest.mock("../context/ChainsContext", () => {
  const chain = {
    nodeAddress: "rpc",
    chainId: "lava-test",
    addressPrefix: "lava@",
    explorerLinks: { tx: "https://explorer.test/tx/${txHash}" },
  };
  return { useChains: () => ({ chain }) };
});
jest.mock("../context/ChainsContext/helpers", () => ({ isChainInfoFilled: () => true }));
jest.mock("../components/forms/TransactionSigning", () => () => null);
jest.mock("../components/dataViews/TransactionInfo", () => () => null);
jest.mock("./utils", () => ({ toastSuccess: jest.fn(), toastError: jest.fn() }));
jest.mock("./cancelUnbonding", () => ({ validateCancelUnbondingMessages: jest.fn() }));
jest.mock("./authz/preflight", () => ({}));
jest.mock("./authz/messages", () => ({ hasExec: () => false }));
jest.mock("./txMsgHelpers", () => ({ dbTxFromJson: JSON.parse }));
jest.mock("./transactionIntegrity", () => ({
  approvedTransaction: () => ({ body: Uint8Array.of(1) }),
  verifiedSignatures: async () => [{ address: "member", signature: "AQ==" }],
}));
jest.mock("./multisigHelpers", () => ({ getMultisigAccount: jest.fn() }));
jest.mock("@cosmjs/stargate", () => ({
  StargateClient: { connect: jest.fn() },
  makeMultisignedTxBytes: () => Uint8Array.of(1, 2, 3),
}));
jest.mock("./request", () => ({ requestJson: jest.fn() }));
jest.mock("./broadcastReceipt", () => ({
  transactionId: () => "AB".repeat(32),
  findReceipt: jest.fn(),
}));

const hash = "AB".repeat(32);
const broadcastTxSync = jest.fn().mockResolvedValue(hash);

function mount(walletSequence: number, savedHash = "") {
  jest.clearAllMocks();
  (getMultisigAccount as jest.Mock).mockResolvedValue([
    { value: { threshold: "1" } },
    { accountNumber: 1, sequence: walletSequence },
  ]);
  (StargateClient.connect as jest.Mock).mockResolvedValue({
    getAccount: async () => ({ accountNumber: 1, sequence: 0 }),
    getChainId: async () => "lava-test",
    broadcastTxSync,
    disconnect: jest.fn(),
  });
  (requestJson as jest.Mock).mockResolvedValue({ txHash: hash });
  const tx = { chainId: "lava-test", accountNumber: 1, sequence: 0, msgs: [] };
  render(
    <TransactionPage
      transactionID="0x1"
      transactionJSON={JSON.stringify(tx)}
      txHash={savedHash}
      signatures={[]}
    />,
  );
}

it("shows nonce zero and preserves the accepted hash before confirmation", async () => {
  let confirm!: (result: { code: number }) => void;
  (findReceipt as jest.Mock).mockReturnValue(new Promise((resolve) => (confirm = resolve)));
  mount(0);
  const button = await screen.findByRole("button", { name: "Broadcast Transaction" });
  expect(screen.getByText("Nonce (sequence)").textContent).toBe("Nonce (sequence) 0");
  fireEvent.click(button);

  await screen.findByText("Broadcasted Transaction");
  expect(screen.getByText(hash)).toBeTruthy();
  expect(requestJson).toHaveBeenCalledWith("/api/transaction/0x1", {
    body: { txHash: hash },
    keepalive: true,
  });
  expect(screen.getByRole("link", { name: "View in Explorer" }).getAttribute("href")).toBe(
    `https://explorer.test/tx/${hash}`,
  );
  expect(screen.queryByText("Completed Transaction")).toBeNull();
  expect(screen.queryByRole("button", { name: "Broadcast Transaction" })).toBeNull();
  confirm({ code: 0 });
  await screen.findByText("Completed Transaction");
  expect(broadcastTxSync).toHaveBeenCalledTimes(1);
});

it("recovers a missing hash from a verified receipt without resubmitting", async () => {
  (findReceipt as jest.Mock).mockResolvedValue({ code: 0 });
  mount(1);
  await screen.findByText("Completed Transaction");
  expect(findReceipt).toHaveBeenCalledWith(
    "rpc",
    expect.objectContaining({ sequence: 0 }),
    "multisig",
    hash,
  );
  expect(screen.getByText(hash)).toBeTruthy();
  expect(broadcastTxSync).not.toHaveBeenCalled();
});

it("keeps a saved broadcast visible on reload and distinguishes a failed execution", async () => {
  let finish!: (result: { code: number }) => void;
  (findReceipt as jest.Mock).mockReturnValue(new Promise((resolve) => (finish = resolve)));
  mount(0, hash);
  await screen.findByText("Broadcasted Transaction");
  expect(screen.getByText(hash)).toBeTruthy();
  finish({ code: 5 });
  await screen.findByText("Failed Transaction");
  expect(screen.getByText(hash)).toBeTruthy();
  expect(screen.queryByText("Completed Transaction")).toBeNull();
  expect(broadcastTxSync).not.toHaveBeenCalled();
  expect(requestJson).not.toHaveBeenCalled();
});

it("does not report a broadcast from a sequence change alone", async () => {
  (findReceipt as jest.Mock).mockResolvedValue(null);
  mount(1);
  await screen.findByRole("button", { name: "Broadcast Transaction" });
  expect(findReceipt).toHaveBeenCalled();
  expect(screen.getByText("In Progress Transaction")).toBeTruthy();
  expect(screen.queryByText(hash)).toBeNull();
  expect(broadcastTxSync).not.toHaveBeenCalled();
});
