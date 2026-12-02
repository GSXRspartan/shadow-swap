/**
 * CrossLayerHtlc transaction preparation: the exact instructions a wallet is asked to sign for the
 * L2 leg's fund, claim and refund.
 *
 * WHY THE TEMPLATE ESCROW AND NOT THE WALLET-NATIVE SCRIPT-PATH HTLC.
 *
 * Wallets also offer `htlcFund` / `htlcClaim` / `htlcRefund` request kinds, which lock a stealth
 * output under script conditions. Their own integration guide states the two properties that
 * make them unsuitable as the settlement escrow of a cross-layer trade:
 *
 *   1. "`htlcClaim`/`htlcRefund` need the full `conditions` tree the funder produced. Only its root
 *      is committed on-chain, so it cannot be recovered from the chain", and the funder's refund
 *      additionally needs the `outputMask` and amount retained from funding time. Lose that
 *      browser storage and the refund path is gone — exactly the trap this protocol must not set.
 *   2. The preimage is revealed only inside the claiming transaction's body. A counterparty who
 *      must learn it then depends on transaction-history retention, which no indexer guarantees.
 *
 * The CrossLayerHtlc component holds every term in CURRENT state (amount, hash lock, claimant,
 * funder, deadline, status) and, on claim, stores the preimage in that state too
 * (`revealed_preimage`; engine-tested by h01, h11, h12). Refund needs nothing but the component
 * address and the funder's own key. So it is the escrow this module prepares calls for.
 *
 * The output is the same symbolic intent-instruction shape the web app's
 * `buildSignableInstructions` consumes, so nothing here can encode or sign anything itself.
 */

import type { CrossLayerEscrowState } from './escrowSubstate.js';
import { CLAIM_L2_SAFETY_EPOCHS } from './swapLifecycle.js';
import { bytesToHex, hexToBytes, sha256 } from '../crosschain/secret.js';

export class EscrowCallRefusal extends Error {}

/** One symbolic instruction. Mirrors `IntentInstructionLike` in apps/web/src/lib/instructions.ts. */
export interface EscrowIntentInstruction {
  readonly kind: 'withdraw_fungible' | 'call_function' | 'call_method' | 'deposit_all';
  readonly accountAddress?: string;
  readonly componentAddress?: string;
  readonly templateAddress?: string;
  readonly method?: string;
  readonly resourceAddress?: string;
  readonly amount?: string;
  readonly args?: readonly (string | number | boolean | null | { readonly kind: 'workspace_bucket'; readonly name: string })[];
  readonly argTypes?: readonly ('Bucket' | 'Hash32' | 'PublicKey' | 'u64' | 'String' | 'Bytes')[];
  readonly output?: { readonly kind: 'workspace_bucket'; readonly name: string };
  readonly bucket?: { readonly kind: 'workspace_bucket'; readonly name: string };
}

export interface EscrowCall {
  readonly action: 'FUND_L2' | 'CLAIM_L2' | 'REFUND_L2';
  readonly instructions: readonly EscrowIntentInstruction[];
  /** Plain statements for the review screen, in the order a careful reader needs them. */
  readonly review: readonly string[];
  /** True only for a claim: approving it publishes the secret. */
  readonly revealsSecret: boolean;
  /** The asset and raw amount moved, for the wallet's own balance-change preview. */
  readonly resourceAddress: string;
  readonly amountRaw: string;
}

const HEX64 = /^[0-9a-f]{64}$/;
const bucket = (name: string) => ({ kind: 'workspace_bucket' as const, name });

function requireComponent(value: string, field: string): string {
  if (!/^component_[0-9a-f]{64}$/.test(value)) throw new EscrowCallRefusal(`${field} must be a component_<64 hex> address`);
  return value;
}

function requireResource(value: string, field: string): string {
  if (!/^resource_[0-9a-f]{64}$/.test(value)) throw new EscrowCallRefusal(`${field} must be a resource_<64 hex> address`);
  return value;
}

function requireHex64(value: string, field: string): string {
  const v = value.toLowerCase();
  if (!HEX64.test(v)) throw new EscrowCallRefusal(`${field} must be 64 hex characters`);
  return v;
}

function requirePositiveRaw(value: string, field: string): string {
  if (!/^[1-9]\d*$/.test(value)) throw new EscrowCallRefusal(`${field} must be a positive raw integer string`);
  return value;
}

function requireEpoch(value: number, field: string): number {
  if (!Number.isSafeInteger(value) || value < 0) throw new EscrowCallRefusal(`${field} must be a non-negative integer epoch from a live read`);
  return value;
}

/** Normalises `template_<hex>` or `<hex>` to the bare hash `call_function` expects. */
export function normaliseTemplateAddress(value: string): string {
  const bare = value.startsWith('template_') ? value.slice('template_'.length) : value;
  return requireHex64(bare, 'templateAddress');
}

export interface EscrowFundInput {
  readonly templateAddress: string;
  readonly accountAddress: string;
  readonly resourceAddress: string;
  readonly amountRaw: string;
  readonly hashLockHex: string;
  /** The counterparty's L2 public key: the only key that may claim. */
  readonly claimantPublicKeyHex: string;
  /** This client's own L2 public key: the template refuses funder == claimant, and so does this. */
  readonly ownPublicKeyHex: string;
  readonly expiresAtEpoch: number;
  /** The other chain's leg (for an L1 output, its 64-hex output hash). Recorded, not interpreted. */
  readonly counterpartyLeg: string;
  readonly currentEpoch: number;
}

export function buildEscrowFund(input: EscrowFundInput): EscrowCall {
  const template = normaliseTemplateAddress(input.templateAddress);
  const account = requireComponent(input.accountAddress, 'accountAddress');
  const resource = requireResource(input.resourceAddress, 'resourceAddress');
  const amount = requirePositiveRaw(input.amountRaw, 'amountRaw');
  const hash = requireHex64(input.hashLockHex, 'hashLockHex');
  const claimant = requireHex64(input.claimantPublicKeyHex, 'claimantPublicKeyHex');
  const own = requireHex64(input.ownPublicKeyHex, 'ownPublicKeyHex');
  if (claimant === own) throw new EscrowCallRefusal('The claimant must be your counterparty, not you: an escrow you could claim yourself protects no one.');
  const epoch = requireEpoch(input.currentEpoch, 'currentEpoch');
  const expires = requireEpoch(input.expiresAtEpoch, 'expiresAtEpoch');
  // The claimant needs at least one whole epoch beyond the safety margin to claim at all.
  if (expires <= epoch + CLAIM_L2_SAFETY_EPOCHS + 1) {
    throw new EscrowCallRefusal(
      `The L2 deadline (epoch ${expires}) leaves your counterparty no safe epoch to claim in from epoch ${epoch}. Funding it would create an escrow that can only be refunded.`,
    );
  }
  const leg = input.counterpartyLeg;
  if (leg.length === 0 || leg.length > 128) throw new EscrowCallRefusal('counterpartyLeg must name the other chain\'s leg in 1..128 characters');
  return {
    action: 'FUND_L2',
    resourceAddress: resource,
    amountRaw: amount,
    revealsSecret: false,
    instructions: [
      { kind: 'withdraw_fungible', accountAddress: account, resourceAddress: resource, amount, output: bucket('escrow_in') },
      {
        kind: 'call_function',
        templateAddress: template,
        method: 'fund',
        args: [bucket('escrow_in'), hash, claimant, String(expires), leg],
        argTypes: ['Bucket', 'Hash32', 'PublicKey', 'u64', 'String'],
      },
    ],
    review: [
      `Escrow ${amount} (raw) of ${resource} in a new CrossLayerHtlc component.`,
      `Only the key ${claimant} can claim it, and only by revealing the preimage of ${hash}, before epoch ${expires}.`,
      `From epoch ${expires} only you can recover it. Nothing else — no operator, no Shadow Swap key — can move it.`,
    ],
  };
}

export interface EscrowClaimInput {
  /** A FRESH read of the escrow (`decodeCrossLayerEscrow`), never the record's memory of it. */
  readonly escrow: CrossLayerEscrowState;
  readonly accountAddress: string;
  readonly ownPublicKeyHex: string;
  readonly currentEpoch: number;
  /** The terms this trade agreed, checked against the escrow before anything is revealed. */
  readonly expected: { readonly hashLockHex: string; readonly amountRaw: string; readonly resourceAddress: string };
  /** The secret already left this device in an earlier claim (`record.revealAttempt`): retry without the pre-disclosure margin. */
  readonly alreadyRevealed?: boolean;
}

/**
 * Prepares the claim that reveals the secret. Every check that could make the claim FAIL is
 * done here, before the wallet is asked, because a failed claim still broadcasts the preimage.
 *
 * The secret is a SEPARATE argument, never a field of the input: an input object can be logged,
 * stored or serialised by a caller, and the secret must not travel with it.
 */
export async function buildEscrowClaim(input: EscrowClaimInput, secretHex: string): Promise<EscrowCall> {
  const { escrow } = input;
  const account = requireComponent(input.accountAddress, 'accountAddress');
  const own = requireHex64(input.ownPublicKeyHex, 'ownPublicKeyHex');
  const epoch = requireEpoch(input.currentEpoch, 'currentEpoch');
  const preimage = secretHex.toLowerCase();
  if (!/^[0-9a-f]+$/.test(preimage) || preimage.length % 2 !== 0 || preimage.length < 2 || preimage.length > 128) {
    throw new EscrowCallRefusal('The preimage must be 1..64 bytes of hex; nothing was revealed.');
  }
  const digest = bytesToHex(await sha256(hexToBytes(preimage)));
  if (digest !== escrow.hashLockHex.toLowerCase() || digest !== input.expected.hashLockHex.toLowerCase()) {
    throw new EscrowCallRefusal('The secret does not open this escrow\'s hash lock (or the escrow is not the one this trade agreed). Nothing was revealed.');
  }
  if (escrow.status !== 'Funded') throw new EscrowCallRefusal(`The escrow is ${escrow.status}, so there is nothing to claim. Nothing was revealed.`);
  if (escrow.claimantPublicKeyHex.toLowerCase() !== own) {
    throw new EscrowCallRefusal('This escrow names a different claimant; a claim from your key would be refused after revealing the secret. Nothing was revealed.');
  }
  if (escrow.resourceAddress !== input.expected.resourceAddress || BigInt(escrow.amountRaw) < BigInt(input.expected.amountRaw) || escrow.balanceRaw !== escrow.amountRaw) {
    throw new EscrowCallRefusal('The escrow does not hold the agreed asset and amount. Nothing was revealed.');
  }
  if (input.alreadyRevealed === true) {
    // The secret already left this device in an earlier claim. The margin protected a secret that
    // is no longer secret; withholding a retry now would only guarantee the loss. Consensus is
    // the judge of the deadline, so only an escrow that is unambiguously expired is refused.
    if (epoch >= escrow.expiresAtEpoch) {
      throw new EscrowCallRefusal(`The escrow expired at epoch ${escrow.expiresAtEpoch} (it is epoch ${epoch}); a claim can no longer commit. Recover your L1 output at its refund height.`);
    }
  } else if (epoch + CLAIM_L2_SAFETY_EPOCHS >= escrow.expiresAtEpoch) {
    throw new EscrowCallRefusal(
      `The escrow expires at epoch ${escrow.expiresAtEpoch} and it is epoch ${epoch}: too close to claim without risking a failed claim that discloses your secret. Nothing was revealed.`,
    );
  }
  return {
    action: 'CLAIM_L2',
    resourceAddress: escrow.resourceAddress,
    amountRaw: escrow.amountRaw,
    revealsSecret: true,
    instructions: [
      { kind: 'call_method', componentAddress: requireComponent(escrow.component, 'escrow.component'), method: 'claim', args: [preimage], argTypes: ['Bytes'], output: bucket('claimed') },
      { kind: 'deposit_all', accountAddress: account, bucket: bucket('claimed') },
    ],
    review: [
      `Claim ${escrow.amountRaw} (raw) of ${escrow.resourceAddress} from escrow ${escrow.component} into your account.`,
      'Approving this PUBLISHES your secret. That is the trade: your counterparty uses it to take the L1 side.',
      `Checked before asking you: the secret opens the hash lock, you are the named claimant, and ${escrow.expiresAtEpoch - epoch} epoch(s) remain.`,
    ],
  };
}

export interface EscrowRefundInput {
  readonly escrow: CrossLayerEscrowState;
  readonly accountAddress: string;
  readonly ownPublicKeyHex: string;
  readonly currentEpoch: number;
}

export function buildEscrowRefund(input: EscrowRefundInput): EscrowCall {
  const { escrow } = input;
  const account = requireComponent(input.accountAddress, 'accountAddress');
  const own = requireHex64(input.ownPublicKeyHex, 'ownPublicKeyHex');
  const epoch = requireEpoch(input.currentEpoch, 'currentEpoch');
  if (escrow.status !== 'Funded') throw new EscrowCallRefusal(`The escrow is ${escrow.status}; there is nothing left to refund.`);
  if (escrow.funderPublicKeyHex.toLowerCase() !== own) throw new EscrowCallRefusal('Only the funder can refund this escrow, and that is not your key.');
  if (epoch < escrow.expiresAtEpoch) {
    throw new EscrowCallRefusal(`The escrow refunds from epoch ${escrow.expiresAtEpoch}; it is epoch ${epoch}. Until then it is the claimant's to take.`);
  }
  return {
    action: 'REFUND_L2',
    resourceAddress: escrow.resourceAddress,
    amountRaw: escrow.balanceRaw,
    revealsSecret: false,
    instructions: [
      { kind: 'call_method', componentAddress: requireComponent(escrow.component, 'escrow.component'), method: 'refund', args: [], argTypes: [], output: bucket('refunded') },
      { kind: 'deposit_all', accountAddress: account, bucket: bucket('refunded') },
    ],
    review: [
      `Recover ${escrow.balanceRaw} (raw) of ${escrow.resourceAddress} from escrow ${escrow.component} into your account.`,
      `The escrow expired at epoch ${escrow.expiresAtEpoch} unclaimed; only you, its funder, can do this.`,
    ],
  };
}
