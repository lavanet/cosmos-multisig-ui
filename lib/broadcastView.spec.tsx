import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { BroadcastTxError, StargateClient } from "@cosmjs/stargate";
import TransactionPage from "../pages/[chainName]/[address]/transaction/[transactionID]";
import { findReceipt } from "./broadcastReceipt";
import { toastError } from "./utils";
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
  BroadcastTxError: class extends Error {},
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

beforeEach(() => {
  window.sessionStorage.clear();
  jest.clearAllMocks();
});

function mount(walletSequence: number, savedHash = "") {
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
  return render(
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

it("checks the exact ID after a lost broadcast response without reporting failure or resubmitting", async () => {
  broadcastTxSync.mockRejectedValueOnce(new Error("Connection reset"));
  let confirm!: (result: { code: number }) => void;
  (findReceipt as jest.Mock).mockReturnValue(new Promise((resolve) => (confirm = resolve)));
  mount(0);
  fireEvent.click(await screen.findByRole("button", { name: "Broadcast Transaction" }));

  await screen.findByText("Submission status unknown");
  expect(screen.getByText(hash)).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Broadcast Transaction" })).toBeNull();
  expect(toastError).not.toHaveBeenCalled();
  expect(requestJson).not.toHaveBeenCalled();
  expect(findReceipt).toHaveBeenCalledWith("rpc", expect.anything(), "multisig", hash);
  confirm({ code: 0 });
  await screen.findByText("Completed Transaction");
  expect(broadcastTxSync).toHaveBeenCalledTimes(1);
});

it("retains the accepted ID on reload when saving fails before the sequence advances", async () => {
  (findReceipt as jest.Mock).mockResolvedValue(null);
  (requestJson as jest.Mock).mockRejectedValueOnce(new Error("Failed to save"));
  const view = mount(0);
  fireEvent.click(await screen.findByRole("button", { name: "Broadcast Transaction" }));
  await screen.findByText("Broadcasted Transaction");
  expect(requestJson).toHaveBeenCalled();
  view.unmount();

  (findReceipt as jest.Mock).mockClear();
  mount(0);
  await screen.findByText("Broadcasted Transaction");
  expect(screen.getByText(hash)).toBeTruthy();
  expect(findReceipt).toHaveBeenCalledWith("rpc", expect.anything(), "multisig", hash);
  expect(screen.queryByRole("button", { name: "Broadcast Transaction" })).toBeNull();
  expect(broadcastTxSync).toHaveBeenCalledTimes(1);
});

it("checks the ID as unacknowledged when reloading before the RPC responds", async () => {
  (findReceipt as jest.Mock).mockResolvedValue(null);
  let interrupt!: (error: Error) => void;
  broadcastTxSync.mockReturnValueOnce(new Promise((_, reject) => (interrupt = reject)));
  const view = mount(0);
  fireEvent.click(await screen.findByRole("button", { name: "Broadcast Transaction" }));
  await waitFor(() => expect(broadcastTxSync).toHaveBeenCalled());
  view.unmount();
  interrupt(new Error("Request interrupted by reload"));

  mount(0);
  await screen.findByText("Submission status unknown");
  expect(screen.getByText(hash)).toBeTruthy();
  expect(findReceipt).toHaveBeenCalledWith("rpc", expect.anything(), "multisig", hash);
  expect(requestJson).not.toHaveBeenCalled();
  expect(broadcastTxSync).toHaveBeenCalledTimes(1);
});

it("allows retry after an explicit node rejection without saving or polling the ID", async () => {
  broadcastTxSync.mockRejectedValueOnce(new BroadcastTxError(5, "sdk", "Insufficient funds"));
  const errorLog = jest.spyOn(console, "error").mockImplementation(() => {});
  try {
    mount(0);
    fireEvent.click(await screen.findByRole("button", { name: "Broadcast Transaction" }));
    await waitFor(() => expect(toastError).toHaveBeenCalled());
    expect(
      screen.getByRole("button", { name: "Broadcast Transaction" }).hasAttribute("disabled"),
    ).toBe(false);
    expect(screen.queryByText(hash)).toBeNull();
    expect(findReceipt).not.toHaveBeenCalled();
    expect(requestJson).not.toHaveBeenCalled();
  } finally {
    errorLog.mockRestore();
  }
});

it("clears an uncertain submission if the node explicitly rejects it after the timeout", async () => {
  let reject!: (error: Error) => void;
  broadcastTxSync.mockReturnValueOnce(new Promise((_, fail) => (reject = fail)));
  (findReceipt as jest.Mock).mockResolvedValue(null);
  const view = mount(0);
  const button = await screen.findByRole("button", { name: "Broadcast Transaction" });
  const errorLog = jest.spyOn(console, "error").mockImplementation(() => {});
  jest.useFakeTimers();
  try {
    fireEvent.click(button);
    await act(async () => jest.advanceTimersByTimeAsync(15001));
    expect(screen.getByText("Submission status unknown")).toBeTruthy();
    await act(async () => reject(new BroadcastTxError(5, "sdk", "Insufficient funds")));
    expect(
      screen.getByRole("button", { name: "Broadcast Transaction" }).hasAttribute("disabled"),
    ).toBe(false);
    expect(requestJson).not.toHaveBeenCalled();
  } finally {
    jest.useRealTimers();
    errorLog.mockRestore();
  }
  view.unmount();
  mount(0);
  await screen.findByRole("button", { name: "Broadcast Transaction" });
  expect(screen.queryByText(hash)).toBeNull();
  expect(broadcastTxSync).toHaveBeenCalledTimes(1);
});
