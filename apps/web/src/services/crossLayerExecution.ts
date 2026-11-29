/**
 * Browser ports for the cross-layer settlement executor (`settlementExecutor.ts`).
 *
 *   L2 wallet  the connected `window.tari` wallet, through its durable transaction-request flow:
 *              the exact instruction list is created as a request the user approves IN THE
 *              WALLET, and is resumed by its request id after a reload, so a request is never
 *              created twice and a submitted one is never broadcast twice. Native TARI (a Stealth
 *              resource) is funded through `withdrawStealthAndExecute`, the same path swaps use.
 *   L2 chain   fresh reads through the wallet's raw substate reader, decoded fail-closed by
 *              `decodeCrossLayerEscrow`.
 *   custody    a sealed secret the L1 companion exported, opened with the user's passphrase at
 *              the moment of the claim and held in memory only for that call.
 *
 * There is deliberately no L1 port here: no browser wallet can sign a Minotari HTLC
 * (docs/L1_BROWSER_WALLET_ANALYSIS.md). L1 steps go to the local companion.
 */
import {
  decodeCrossLayerEscrow,
  openSealedSecret,
  type EscrowCall,
  type L2ChainPort,
  type L2WalletPort,
  type SealedSecret,
  type SecretCustodyPort,
  type WalletSubmission,
} from '@tari-ootle/protocol-client';
import { buildSignableInstructions } from '../lib/instructions.js';
import { buildStealthWithdrawOperation, stealthInputFor } from './stealthWithdraw.js';
import {
  TariProviderError,
  createTransactionRequest,
  fetchCreatedComponents,
  fetchTransactionResult,
  instructionsOperation,
  mapTransactionStatus,
  resumeTransactionRequest,
  type TariProvider,
} from './tariWindow.js';
import type { TariTransactionRequestOperation } from './tariDappTypes.js';

export interface WalletView {
  readonly balances: ReadonlyArray<{ resourceAddress: string; resourceType: string }>;
  readonly walletCapabilities?: object;
}

/** The exact operation the wallet will be asked to approve for an escrow call. */
export function escrowOperation(call: EscrowCall, wallet: WalletView, account: string, network: string, swapId: string): TariTransactionRequestOperation {
  const stealth = call.action === 'FUND_L2' ? stealthInputFor(call.instructions, wallet) : undefined;
  if (stealth !== undefined) return buildStealthWithdrawOperation(call.instructions, account).operation;
  return instructionsOperation(buildSignableInstructions({ instructions: call.instructions, network, operationId: swapId }));
}

export function createWebL2WalletPort(provider: TariProvider, wallet: WalletView, account: string): L2WalletPort {
  const resume = async (requestId: string, options?: { readonly mayBroadcast?: boolean }): Promise<WalletSubmission> => {
    try {
      const r = await resumeTransactionRequest(provider, requestId, {
        onRequestId: () => undefined,
        onSubmitted: () => undefined,
        ...(options?.mayBroadcast === false ? { mayBroadcast: () => false } : {}),
      });
      if ('pendingRequestId' in r) return { status: 'AWAITING_APPROVAL', requestId };
      return { status: 'SUBMITTED', transactionId: r.transactionId, requestId };
    } catch (e) {
      if (e instanceof TariProviderError && e.code === 'REJECTED') return { status: 'DECLINED', reason: e.message };
      if (e instanceof TariProviderError && e.code === 'WALLET_FAILED') return { status: 'DECLINED', reason: e.message };
      return { status: 'UNKNOWN', reason: (e as Error).message, requestId };
    }
  };
  return {
    async submitEscrowCall(call, context) {
      const operation = escrowOperation(call, wallet, account, context.network, context.swapId);
      const requestId = await createTransactionRequest(provider, operation);
      return resume(requestId);
    },
    resume,
  };
}

export function createWebL2ChainPort(options: {
  readonly provider: TariProvider;
  readonly readRaw: (substateId: string) => Promise<unknown>;
  readonly currentEpoch: () => number | undefined;
  readonly templateHex: string | undefined;
}): L2ChainPort {
  return {
    async currentEpoch() {
      return options.currentEpoch();
    },
    async readEscrow(component) {
      return decodeCrossLayerEscrow({ read: options.readRaw }, component);
    },
    async escrowCreatedBy(transactionId) {
      if (options.templateHex === undefined) return undefined;
      const created = await fetchCreatedComponents(options.provider, transactionId, options.templateHex);
      return created?.[0];
    },
    async transactionStatus(transactionId) {
      return mapTransactionStatus(await fetchTransactionResult(options.provider, transactionId));
    },
  };
}

/**
 * Custody for one claim, backed by the sealed secret the L1 companion exported. The plaintext is
 * produced only inside `load`, returned straight to the claim builder, and never stored.
 */
export function sealedSecretCustody(sealed: SealedSecret, passphrase: string): SecretCustodyPort {
  return {
    async store() {
      throw new Error('The browser never stores a secret; the L1 companion holds it.');
    },
    async load(swapId, hashLockHex) {
      if (sealed.binding.swapId !== swapId) return undefined;
      return openSealedSecret(sealed, passphrase, { ...sealed.binding, hashLockHex });
    },
  };
}

/** Parses an exported sealed-secret file, refusing anything that is not exactly that shape. */
export function parseSealedSecret(text: string): SealedSecret {
  const v = JSON.parse(text) as Partial<SealedSecret>;
  if (v.v !== 1 || v.kdf !== 'PBKDF2-SHA256' || v.cipher !== 'AES-256-GCM' || typeof v.ciphertextB64 !== 'string' || typeof v.hashLockHex !== 'string' || typeof v.binding !== 'object' || v.binding === null) {
    throw new Error('This is not a Shadow Swap sealed-secret file.');
  }
  for (const k of Object.keys(v)) {
    if (/pre.?image|plain/i.test(k)) throw new Error('This file carries a field a sealed secret must never have.');
  }
  return v as SealedSecret;
}

/**
 * Reads an escrow exactly as the fail-closed decoder would, and returns every substate it
 * touched (the component and its vault), so the companion can decode the same CURRENT state
 * offline. Public chain data only.
 */
export async function captureEscrowState(readRaw: (id: string) => Promise<unknown>, component: string): Promise<{ component: string; substates: Record<string, unknown> }> {
  const substates: Record<string, unknown> = {};
  await decodeCrossLayerEscrow(
    {
      read: async (id) => {
        const value = await readRaw(id);
        substates[id] = value;
        return value;
      },
    },
    component,
  );
  return { component, substates };
}
