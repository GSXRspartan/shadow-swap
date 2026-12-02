/**
 * Driving a submarine swap: the two commercial directions, the chain ports a party acts through, and the step runner
 * that persists each intent before acting on it.
 *
 * Both directions run the same protocol; only who plays which role changes:
 *   XTM → TARI (a user buys TARI): the user is the xtmSeller, the liquidity provider the tariSeller.
 *   TARI → XTM (a user buys XTM):  the user is the tariSeller, the liquidity provider the xtmSeller.
 *
 * Which role must stay online is a property of the profile, measured by the model's offline sweeps:
 *   sha256-stock-htlc: the tariSeller must be online from the reveal until the L1 refund height (to claim the XTM);
 *                      the xtmSeller has no deadline after revealing.
 *   rfc0310-ptlc:      the xtmSeller must be online from the swap (t published on L1) until the escrow refund epoch;
 *                      the tariSeller has no deadline after swapping.
 * A liquidity provider is always online, so each direction prefers the profile that puts the obligation on it.
 */

import { type SubmarineSwapRecord, recordAcknowledged, recordIntent } from './journal.js';
import {
  type SettlementProfile,
  type SubmarineAction,
  type SubmarineObservation,
  type SwapRole,
  decideSubmarineActions,
} from './protocol.js';
import type { SubmarineTiming } from './timing.js';

export type SubmarineDirection = 'XTM_TO_TARI' | 'TARI_TO_XTM';

export function userRole(direction: SubmarineDirection): SwapRole {
  return direction === 'XTM_TO_TARI' ? 'xtmSeller' : 'tariSeller';
}

export function providerRole(direction: SubmarineDirection): SwapRole {
  return direction === 'XTM_TO_TARI' ? 'tariSeller' : 'xtmSeller';
}

/** The role that must remain online through a window to avoid losing funds. */
export function livenessBearer(profile: SettlementProfile): SwapRole {
  return profile === 'sha256-stock-htlc' ? 'tariSeller' : 'xtmSeller';
}

/** The profile that leaves the liveness obligation with the always-online liquidity provider. */
export function preferredProfile(direction: SubmarineDirection): SettlementProfile {
  return livenessBearer('sha256-stock-htlc') === providerRole(direction) ? 'sha256-stock-htlc' : 'rfc0310-ptlc';
}

/** What a party can do on L1. Implemented by the L1 companion / browser extension (Minotari wallet gRPC). */
export interface SubmarineL1Port {
  fund(record: SubmarineSwapRecord): Promise<void>;
  /** sha: claim the stock HTLC with the preimage. ptlc: broadcast the swap (pre-image + t). */
  claim(record: SubmarineSwapRecord): Promise<void>;
  refund(record: SubmarineSwapRecord): Promise<void>;
}

/** What a party can do on Ootle. Implemented by a wallet that builds stealth condition-tree outputs and spends. */
export interface SubmarineL2Port {
  fundEscrow(record: SubmarineSwapRecord): Promise<void>;
  claimEscrow(record: SubmarineSwapRecord): Promise<void>;
  refundEscrow(record: SubmarineSwapRecord): Promise<void>;
}

/** Off-chain messages to the counterparty, bound to the transcript hash. */
export interface SubmarineMessagePort {
  /** rfc0310-ptlc, xtmSeller: send the claim transaction the claimant built, for the tariSeller to verify and pre-sign. */
  requestPresignature(record: SubmarineSwapRecord): Promise<void>;
  sendPresignature(record: SubmarineSwapRecord): Promise<void>;
  releasePreimage(record: SubmarineSwapRecord): Promise<void>;
}

/** Durable storage for the record. `save` must not return until the record is durable. */
export interface SubmarineRecordStore {
  save(record: SubmarineSwapRecord): Promise<void>;
}

export interface SubmarinePorts {
  readonly l1: SubmarineL1Port;
  readonly l2: SubmarineL2Port;
  readonly messages: SubmarineMessagePort;
  readonly store: SubmarineRecordStore;
}

function perform(action: SubmarineAction, record: SubmarineSwapRecord, ports: SubmarinePorts): Promise<void> {
  switch (action) {
    case 'FUND_L1':
      return ports.l1.fund(record);
    case 'FUND_L2':
      return ports.l2.fundEscrow(record);
    case 'REQUEST_PRESIG':
      return ports.messages.requestPresignature(record);
    case 'SEND_PRESIG':
      return ports.messages.sendPresignature(record);
    case 'RELEASE_PREIMAGE':
      return ports.messages.releasePreimage(record);
    case 'BROADCAST_L1_CLAIM':
      return ports.l1.claim(record);
    case 'BROADCAST_L2_CLAIM':
      return ports.l2.claimEscrow(record);
    case 'BROADCAST_L1_REFUND':
      return ports.l1.refund(record);
    case 'BROADCAST_L2_REFUND':
      return ports.l2.refundEscrow(record);
  }
}

export interface SubmarineStepInput {
  readonly record: SubmarineSwapRecord;
  readonly observation: SubmarineObservation;
  readonly timing: SubmarineTiming;
  readonly now: () => string;
}

/**
 * One step: decide, and for each action persist the intent, act, and persist the acknowledgement. Returns the record
 * as persisted. A failure in an action leaves only the intent recorded; the next step re-derives and retries it
 * (actions are idempotent), and the intent alone never relaxes a deadline gate.
 */
export async function runSubmarineStep(input: SubmarineStepInput, ports: SubmarinePorts): Promise<SubmarineSwapRecord> {
  const { observation, timing } = input;
  let record = input.record;
  const actions = decideSubmarineActions({
    profile: record.profile,
    role: record.role,
    timing,
    journal: record.journal,
    observation,
    fundL1By: record.terms.fundL1By,
  });
  for (const action of actions) {
    record = recordIntent(record, action, input.now());
    await ports.store.save(record);
    await perform(action, record, ports);
    record = recordAcknowledged(record, action, input.now());
    await ports.store.save(record);
  }
  return record;
}
