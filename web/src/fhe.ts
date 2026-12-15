import type { Hex } from "viem";
import { concat, toHex } from "viem";
import { CONTRACT, LOCAL, RPC_URL } from "./chain";

type PublicDecrypt = {
  clearValues: Record<string, bigint | boolean | string>;
  abiEncodedClearValues: Hex;
  decryptionProof: Hex;
};
type Eip712 = {
  domain: Record<string, unknown>;
  types: Record<string, readonly { name: string; type: string }[]>;
  primaryType: string;
  message: Record<string, unknown>;
};
type Instance = {
  publicDecrypt(handles: string[]): Promise<PublicDecrypt>;
  generateKeypair?(): { publicKey: string; privateKey: string };
  createEIP712?(publicKey: string, contracts: string[], start: number, days: number): Eip712;
  userDecrypt?(
    handles: { handle: string; contractAddress: string }[],
    privateKey: string,
    publicKey: string,
    signature: string,
    contracts: string[],
    user: string,
    start: number,
    days: number,
  ): Promise<Record<string, bigint | boolean | string>>;
};
/** Anything that can sign EIP-712 typed data: the session key or the wallet. */
export type TypedSigner = { address: string; signTypedData(data: Eip712): Promise<Hex> };

let instance: Promise<Instance> | undefined;

/** Dev only: the Hardhat FHEVM mock answers relayer calls over JSON-RPC. */
const localInstance: Instance = {
  async publicDecrypt(handles) {
    const r = await fetch(RPC_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "fhevm_relayer_v1_public_decrypt",
        params: [{ ciphertextHandles: handles, extraData: "0x00" }],
      }),
    }).then((x) => x.json());
    if (r.error) throw new Error(r.error.message);
    const fix = (h: string) => (h.startsWith("0x") ? h : `0x${h}`) as Hex;
    const abiEncodedClearValues = fix(r.result.decrypted_value);
    const sigs = (r.result.signatures as string[]).map(fix);
    const decryptionProof = concat([toHex(sigs.length, { size: 1 }), ...sigs, "0x00"]);
    return { clearValues: { [handles[0]]: BigInt(abiEncodedClearValues) }, abiEncodedClearValues, decryptionProof };
  },
};

/** Dev only: the mock exposes cleartexts directly. On Sepolia the real user-decryption flow below is used. */
async function localClearText(handle: Hex) {
  const r = await fetch(RPC_URL, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "fhevm_getClearText", params: [[handle]] }),
  }).then((x) => x.json());
  if (r.error) throw new Error(r.error.message);
  return BigInt(Array.isArray(r.result) ? r.result[0] : r.result) !== 0n;
}

/** Lazily load the Zama relayer SDK. */
function getInstance(): Promise<Instance> {
  if (LOCAL) return Promise.resolve(localInstance);
  instance ??= (async () => {
    const sdk = await import("@zama-fhe/relayer-sdk/web");
    await sdk.initSDK();
    return (await sdk.createInstance({ ...sdk.SepoliaConfig, network: RPC_URL })) as unknown as Instance;
  })().catch((e) => {
    instance = undefined;
    throw e;
  });
  return instance;
}

export const warmUp = () => getInstance().catch(() => undefined);

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Ask the Zama KMS (through the relayer) to publicly decrypt a handle. Right after a jump the coprocessor may
 * still be computing the ciphertext, so retry for a while before giving up.
 */
export async function publicDecrypt(handle: Hex, onAttempt?: (n: number) => void, timeoutMs = 180_000) {
  const fhe = await getInstance();
  const started = Date.now();
  let attempt = 0;
  let lastError: unknown;
  while (Date.now() - started < timeoutMs) {
    attempt++;
    onAttempt?.(attempt);
    try {
      const res = await fhe.publicDecrypt([handle]);
      const key = Object.keys(res.clearValues).find((k) => k.toLowerCase() === handle.toLowerCase());
      return { value: key ? res.clearValues[key] : Object.values(res.clearValues)[0], ...res };
    } catch (e) {
      lastError = e;
      await sleep(Math.min(2000 + attempt * 1000, 6000));
    }
  }
  throw lastError ?? new Error("Decryption timed out");
}

/**
 * Private decryption: the KMS re-encrypts the value to a throwaway keypair made in this browser, after checking
 * the signer was granted access onchain. Nobody else learns the value.
 */
/** `onAttempt(0)` fires when the signature is requested, then 1, 2, … for each decryption attempt. */
export async function userDecryptBool(handle: Hex, signer: TypedSigner, onAttempt?: (n: number) => void): Promise<boolean> {
  if (LOCAL) return localClearText(handle);
  const fhe = await getInstance();
  const kp = fhe.generateKeypair!();
  const start = Math.floor(Date.now() / 1000);
  const days = 1;
  const eip712 = fhe.createEIP712!(kp.publicKey, [CONTRACT], start, days);
  onAttempt?.(0); // 0 = asking for the signature
  const signature = await signer.signTypedData({
    domain: eip712.domain,
    types: { UserDecryptRequestVerification: eip712.types.UserDecryptRequestVerification },
    primaryType: "UserDecryptRequestVerification",
    message: eip712.message,
  });
  let lastError: unknown;
  for (let attempt = 1; attempt <= 12; attempt++) {
    onAttempt?.(attempt);
    try {
      const res = await fhe.userDecrypt!(
        [{ handle, contractAddress: CONTRACT }],
        kp.privateKey,
        kp.publicKey,
        signature.replace(/^0x/, ""),
        [CONTRACT],
        signer.address,
        start,
        days,
      );
      const key = Object.keys(res).find((k) => k.toLowerCase() === handle.toLowerCase());
      const v = key ? res[key] : Object.values(res)[0];
      return v === true || v === "true" || v === 1n;
    } catch (e) {
      lastError = e;
      await sleep(Math.min(2000 + attempt * 1000, 6000));
    }
  }
  throw lastError ?? new Error("Private decryption timed out");
}

// Handy for debugging the relayer from the browser console.
(window as unknown as Record<string, unknown>).__shatterFhe = { warmUp: getInstance, publicDecrypt };
