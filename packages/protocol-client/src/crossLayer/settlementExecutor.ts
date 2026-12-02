/**
 * Settlement execution: the path from "the safe next step is X" to a transaction the user's own
 * wallet signs, and back to chain evidence.
 *
 * `swapLifecycle.nextAction` and `swapRecovery.assessSwap` say what MAY be done. This module DOES
 * it, through injected ports, and only the one action the user approved:
 *
 *   refreshSwap   reads both chains, applies every observation reducer, captures a revealed
 *                 witness into the durable cache, resolves an in-flight submission from chain
 *                 evidence, and attaches settlement evidence when this client's own claim is final.
 *   executeAction re-reads, re-assesses, and refuses unless the approved action is STILL the safe
 *                 one. It writes a `pending` marker before the wallet is asked, so a reload or a
 *                 second click resumes the same wallet request instead of creating another.
 *
 * WHICH RETRIES ARE SAFE. A claim or refund SPENDS an existing escrow or output; consensus lets
 * exactly one spend of it succeed, so after a fresh read shows it still unspent, asking again
 * cannot double anything. A FUNDING creates a new escrow; a blind retry could create a second
 * one. So an interrupted funding without a transaction id is never retried here — it must be
 * resolved from chain (`RESOLVE_UNKNOWN`) first.
 *
 * NO KEYS. Nothing here signs. L2 calls go to the wallet as instruction requests the user
 * approves in the wallet; L1 calls go to the local wallet companion, which asks the Minotari
 * wallet. The unrevealed secret moves only from custody into the claim request, at that moment.
 */

import { buildEscrowClaim, buildEscrowFund, buildEscrowRefund, type EscrowCall } from './escrowCalls.js';
import type { CrossLayerEscrowState } from './escrowSubstate.js';
import type { L1AtomicSwapTransport } from './l1Adapter.js';
import { CHAIN_TIMING, l1BlockSeconds, reconcileClocks } from './atomicSwap.js';
import { markSwapUnknown, type CrossLayerSwapRecord, type SwapAction } from './swapLifecycle.js';
import {
  applyL1Observation,
  applyL2EscrowObservation,
  assessSwap,
  confirmSettlement,
  fundingWindowCheck,
  receivesL2,
  timingNetworkFor,
  type L1Observation,
  type ObservedChainPosition,
  type SwapAssessment,
} from './swapRecovery.js';
import type { RevealedWitnessCache } from './witnessRecovery.js';

export type ExecutableAction = 'FUND_L1' | 'FUND_L2' | 'CLAIM_L2' | 'CLAIM_L1' | 'REFUND_L2' | 'REFUND_L1';

/** What a wallet answered to an L2 request. */
export type WalletSubmission =
  | { readonly status: 'SUBMITTED'; readonly transactionId: string; readonly requestId?: string }
  | { readonly status: 'AWAITING_APPROVAL'; readonly requestId: string }
  | { readonly status: 'DECLINED'; readonly reason: string }
  | { readonly status: 'UNKNOWN'; readonly reason: string; readonly requestId?: string };

/** The L2 signing boundary: the user's own wallet, through its approval UI. */
export interface L2WalletPort {
  submitEscrowCall(call: EscrowCall, context: { readonly swapId: string; readonly network: string }): Promise<WalletSubmission>;
  /**
   * Resumes an earlier request by id: never creates a new one, never broadcasts twice.
   *
   * `mayBroadcast: false` means: if the user has APPROVED it but it has not been submitted, do not
   * submit it now — report it as still awaiting. With a request-based wallet (the extension, the
   * web wallet) the dApp performs the submit after approval, so this is the last moment a claim
   * approved too late can be kept off the network.
   */
  resume(requestId: string, options?: { readonly mayBroadcast?: boolean }): Promise<WalletSubmission>;
}

/** Fresh L2 reads. Every method may throw on an outage; callers treat that as "not read". */
export interface L2ChainPort {
  currentEpoch(): Promise<number | undefined>;
  readEscrow(component: string): Promise<CrossLayerEscrowState>;
  /** The CrossLayerHtlc component a funding transaction created. */
  escrowCreatedBy(transactionId: string): Promise<string | undefined>;
  transactionStatus(transactionId: string): Promise<'COMMITTED' | 'REJECTED' | 'NOT_FOUND' | 'UNKNOWN'>;
  /**
   * The preimage argument of the transaction that claimed this escrow, if transaction history
   * still has it. A CANDIDATE only: retention is not guaranteed, so it is the last source tried.
   */
  claimArgumentOf?(escrowComponent: string): Promise<string | undefined>;
}

/** The L1 signing boundary: the local companion beside the user's Minotari wallet. */
export interface L1CompanionPort extends L1AtomicSwapTransport {
  tipHeight(): Promise<number>;
  observeOutput(outputHashHex: string): Promise<L1Observation>;
}

/** Durable home of an UNREVEALED secret (the companion's sealed store, or `sealSecret`). */
export interface SecretCustodyPort {
  store(swapId: string, hashLockHex: string, preimageHex: string): Promise<void>;
  load(swapId: string, hashLockHex: string): Promise<string | undefined>;
}

export interface SwapStorePort {
  save(record: CrossLayerSwapRecord): Promise<void>;
}

export interface ExecutorPorts {
  readonly l2Chain: L2ChainPort;
  readonly l2Wallet?: L2WalletPort;
  readonly l1?: L1CompanionPort;
  readonly custody?: SecretCustodyPort;
  readonly witnesses?: RevealedWitnessCache;
  readonly store: SwapStorePort;
  /** This client's L2 account component and its owner public key (read from chain). */
  readonly l2Account: string;
  readonly l2PublicKeyHex: string;
  readonly l1FeePerGramRaw: string;
  /**
   * Tari's own Pedersen check (`@chironbuilder/tari-l1-wasm`'s `openValue`), where the caller
   * has it. Without it a commitment opening cannot be checked and is refused, which is why a
   * browser — which has no such verifier — cannot prove an L1 amount by itself.
   */
  readonly verifyOpening?: import('./l1AmountVerification.js').OpeningVerifier;
  readonly now?: () => number;
  /**
   * Where there is no L1 port (a browser), an upward-biased L1 tip estimate derived from the
   * companion's last recorded read (`conservativeL1TipEstimate`). Never used for an L1 action.
   */
  readonly l1TipEstimate?: (record: CrossLayerSwapRecord) => number | undefined;
  /**
   * The L1 step runner (`executeL1Step` in l1Execution.ts). Injected rather than imported so
   * that a browser build, which has no L1 signer, never bundles the L1 claim path at all.
   */
  readonly l1Execute?: (step: L1StepContext) => Promise<ExecutionResult>;
}

export interface L1StepContext {
  readonly record: CrossLayerSwapRecord;
  readonly action: 'FUND_L1' | 'CLAIM_L1' | 'REFUND_L1';
  readonly fresh: RefreshResult;
  readonly ports: ExecutorPorts;
  readonly markPending: () => Promise<void>;
}

export interface RefreshResult {
  readonly record: CrossLayerSwapRecord;
  readonly position: ObservedChainPosition;
  readonly notes: readonly string[];
  readonly escrow?: CrossLayerEscrowState;
}

const L2_ACTIONS: readonly ExecutableAction[] = ['FUND_L2', 'CLAIM_L2', 'REFUND_L2'];

/**
 * How long a submitted L2 SPEND may be unknown to the network before it is treated as dropped and
 * may be sent again. Short against Esmeralda's ~40-minute epoch so a dropped claim can still be
 * retried inside the window it was checked against; long against indexer lag, so an ordinary
 * second click still resumes the first request.
 */
export const SPEND_RESUBMIT_AFTER_MS = 10 * 60 * 1000;
const SPENDS: readonly ExecutableAction[] = ['CLAIM_L2', 'REFUND_L2', 'CLAIM_L1', 'REFUND_L1'];

export async function attempt<T>(f: () => Promise<T>): Promise<{ ok: true; value: T } | { ok: false; error: string }> {
  try {
    return { ok: true, value: await f() };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
}

/**
 * Reads both chains and folds every observation into the record. Never submits anything.
 */
export async function refreshSwap(input: CrossLayerSwapRecord, ports: ExecutorPorts): Promise<RefreshResult> {
  const now = ports.now ?? Date.now;
  const notes: string[] = [];
  let record = input;

  const epoch = await attempt(() => ports.l2Chain.currentEpoch());
  const tip = ports.l1 === undefined ? undefined : await attempt(() => ports.l1!.tipHeight());
  const estimate = ports.l1 === undefined ? ports.l1TipEstimate?.(record) : undefined;
  // Each chain bounds the other: Ootle's epoch IS an L1 height. A fresh epoch read raises a stale
  // or extrapolated L1 tip, and a fresh L1 tip raises a lagging indexer's epoch. Both raises are
  // the cautious direction for funding and first disclosure; the indexer's own epoch is kept for
  // the one decision where caution points the other way (retrying a claim already disclosed).
  const clocks = reconcileClocks(timingNetworkFor(record.network), {
    ...(epoch.ok && epoch.value !== undefined ? { l2CurrentEpoch: epoch.value } : {}),
    ...(tip !== undefined && tip.ok ? { l1TipHeight: tip.value } : estimate !== undefined ? { l1TipHeight: estimate, l1TipIsEstimate: true } : {}),
  });
  notes.push(...clocks.notes);
  const position: ObservedChainPosition = {
    ...(clocks.l2CurrentEpoch === undefined ? {} : { l2CurrentEpoch: clocks.l2CurrentEpoch }),
    ...(clocks.l1TipHeight === undefined ? {} : { l1TipHeight: clocks.l1TipHeight }),
    ...(clocks.l2IndexerEpoch === undefined ? {} : { l2IndexerEpoch: clocks.l2IndexerEpoch }),
    ...(tip !== undefined && tip.ok ? { l1TipReading: tip.value } : {}),
  };
  if (tip !== undefined && tip.ok) record = { ...record, l1TipObservation: { height: tip.value, atUnixMs: now() } };
  if (!epoch.ok) notes.push(`L2 epoch not read: ${epoch.error}`);
  if (tip !== undefined && !tip.ok) notes.push(`L1 tip not read: ${tip.error}`);

  // Find the escrow a funding created, if the record does not know it yet.
  if (record.l2EscrowComponent === undefined && record.l2FundingTxId !== undefined) {
    const created = await attempt(() => ports.l2Chain.escrowCreatedBy(record.l2FundingTxId!));
    if (created.ok && created.value !== undefined) record = { ...record, l2EscrowComponent: created.value, updatedAtUnixMs: now() };
  }

  // L1 first: the L2 transitions depend on whether the L1 leg is confirmed.
  if (record.l1OutputHashHex !== undefined && ports.l1 !== undefined) {
    const obs = await attempt(() => ports.l1!.observeOutput(record.l1OutputHashHex!));
    if (obs.ok) {
      const applied = applyL1Observation(record, obs.value, now(), ports.verifyOpening);
      record = applied.record;
      if (applied.note !== '') notes.push(applied.note);
      // L1 settlement for the party that receives XTM.
      if (!receivesL2(record) && obs.value.kind === 'SPENT' && record.l1ClaimTxId !== undefined) {
        const settled = confirmSettlement(
          record,
          { kind: 'L1_OUTPUT_CLAIMED', outputHashHex: obs.value.outputHashHex, spentBy: obs.value.by, ...(obs.value.spendingTxId === undefined ? {} : { spendingTxId: obs.value.spendingTxId }), confirmations: obs.value.confirmations ?? 0 },
          now(),
        );
        record = settled.record;
        if (settled.note !== '') notes.push(settled.note);
      } else if (record.stage === 'SETTLED' && record.settlementEvidence?.kind === 'L1_OUTPUT_CLAIMED' && obs.value.kind !== 'SPENT') {
        const settled = confirmSettlement(record, { kind: 'L1_OUTPUT_CLAIMED', outputHashHex: record.l1OutputHashHex!, spentBy: 'UNSPENT', confirmations: 0 }, now());
        record = settled.record;
        notes.push(settled.note);
      }
    } else {
      notes.push(`L1 output not read (${obs.error}).`);
    }
  }

  let escrow: CrossLayerEscrowState | undefined;
  if (record.l2EscrowComponent !== undefined) {
    const read = await attempt(() => ports.l2Chain.readEscrow(record.l2EscrowComponent!));
    if (read.ok) {
      escrow = read.value;
      const applied = await applyL2EscrowObservation(record, escrow, now());
      record = applied.record;
      if (applied.note !== '') notes.push(applied.note);
      if (escrow.status === 'Claimed' && ports.witnesses !== undefined) await ports.witnesses.remember(escrow);
    } else {
      notes.push(`L2 escrow not read (${read.error}); nothing was concluded from its absence.`);
    }
  }

  // L2 settlement for the party that receives TARI: its own claim, committed, on this escrow.
  if (receivesL2(record) && record.l2ClaimTxId !== undefined && escrow !== undefined && record.stage !== 'SETTLED') {
    const status = await attempt(() => ports.l2Chain.transactionStatus(record.l2ClaimTxId!));
    if (status.ok) {
      const settled = confirmSettlement(
        record,
        { kind: 'L2_ESCROW_CLAIMED', escrowComponent: escrow.component, escrowStatus: escrow.status, escrowClaimantPublicKeyHex: escrow.claimantPublicKeyHex, claimTxId: record.l2ClaimTxId, claimTxStatus: status.value },
        now(),
      );
      record = settled.record;
      if (settled.note !== '') notes.push(settled.note);
    }
  }

  // Resolve an in-flight submission from chain evidence.
  if (record.pending !== undefined) {
    const resolved = await resolvePending(record, escrow, ports);
    if (resolved !== record) {
      record = resolved;
      notes.push('An earlier submission was resolved from chain state.');
    }
  }

  if (record !== input) await ports.store.save(record);
  return { record, position, notes, ...(escrow === undefined ? {} : { escrow }) };
}

/** Clears `pending` only when the chain shows what happened to it. */
async function resolvePending(record: CrossLayerSwapRecord, escrow: CrossLayerEscrowState | undefined, ports: ExecutorPorts): Promise<CrossLayerSwapRecord> {
  const p = record.pending!;
  const clear = (r: CrossLayerSwapRecord): CrossLayerSwapRecord => {
    const { pending: _p, ...rest } = r;
    void _p;
    return { ...rest, updatedAtUnixMs: (ports.now ?? Date.now)() } as CrossLayerSwapRecord;
  };
  // Once the escrow is settled EITHER way, no L2 spend of it is still in flight that matters: a
  // claim of a refunded escrow (or a refund of a claimed one) can only fail. Keeping the marker
  // would block the L1 funder's own refund behind a request that will never resolve.
  if ((p.action === 'CLAIM_L2' || p.action === 'REFUND_L2') && escrow !== undefined && escrow.status !== 'Funded') return clear(record);
  if (p.action === 'FUND_L2' && record.l2EscrowComponent !== undefined) return clear(record);
  if ((p.action === 'CLAIM_L1' || p.action === 'REFUND_L1') && (record.stage === 'L1_REFUNDED' || record.stage === 'SETTLED')) return clear(record);
  if (p.action === 'FUND_L1' && record.l1OutputHashHex !== undefined) return clear(record);
  // An L2 request the wallet reports as rejected or never submitted can be cleared.
  const txId = p.action === 'CLAIM_L2' ? record.l2ClaimTxId : p.action === 'REFUND_L2' ? record.refundTxId : p.action === 'FUND_L2' ? record.l2FundingTxId : undefined;
  if (txId !== undefined && L2_ACTIONS.includes(p.action)) {
    const status = await attempt(() => ports.l2Chain.transactionStatus(txId));
    if (status.ok && status.value === 'REJECTED') return clear(record);
    // A SPEND the network has never heard of, long after it was handed over, was dropped (an
    // expired validity window, a wallet that never broadcast). Re-sending a spend cannot double
    // anything — a second claim or refund of the same escrow is refused by the template — whereas
    // waiting on a dead request forever can let a deadline pass. A FUNDING is never cleared this
    // way: a second one would be a second escrow.
    const age = (ports.now ?? Date.now)() - p.startedAtUnixMs;
    if (status.ok && status.value === 'NOT_FOUND' && SPENDS.includes(p.action) && age > SPEND_RESUBMIT_AFTER_MS) return clear(record);
  }
  return record;
}

export type ExecutionResult =
  | { readonly executed: true; readonly action: ExecutableAction; readonly record: CrossLayerSwapRecord; readonly transactionId?: string; readonly awaitingApproval?: string; readonly review: readonly string[] }
  | { readonly executed: false; readonly record: CrossLayerSwapRecord; readonly reason: string; readonly assessment?: SwapAssessment; readonly needs?: 'L1_COMPANION' | 'L2_WALLET' | 'SECRET_CUSTODY' | 'CHAIN_READ' };

/**
 * Executes exactly the action the user approved, if — after a fresh read — it is still the safe
 * one. Anything else is refused with the reason.
 */
export async function executeAction(input: CrossLayerSwapRecord, approved: ExecutableAction, ports: ExecutorPorts): Promise<ExecutionResult> {
  const now = ports.now ?? Date.now;
  const fresh = await refreshSwap(input, ports);
  let record = fresh.record;
  const assessment = assessSwap(record, fresh.position);

  // A spend whose earlier submission is still in flight is RESUMED by request id, never re-created.
  if (record.pending !== undefined) {
    if (record.pending.action !== approved) {
      return { executed: false, record, assessment, reason: `A ${record.pending.action} submission is still in flight. It must be resolved before anything else is done.` };
    }
    if (L2_ACTIONS.includes(approved) && record.pending.requestId !== undefined && ports.l2Wallet !== undefined) {
      // A request approved LATE must not be broadcast into a position where it can only fail: a
      // claim after expiry discloses the secret for nothing; a funding after its window would
      // escrow against deadlines that no longer hold. A refund is always fine to broadcast.
      const mayBroadcast = approved === 'REFUND_L2' || assessment.action === approved;
      const resumed = await attempt(() => ports.l2Wallet!.resume(record.pending!.requestId!, { mayBroadcast }));
      if (!resumed.ok) return { executed: false, record, reason: `The wallet could not be asked about request ${record.pending.requestId}: ${resumed.error}. Nothing was resubmitted.` };
      if (!mayBroadcast && resumed.value.status === 'AWAITING_APPROVAL') {
        return {
          executed: false,
          record,
          assessment,
          reason: `Request ${record.pending.requestId} was not broadcast: ${approved} is no longer safe (${assessment.reason}). Decline it in your wallet.`,
        };
      }
      return finishL2(record, approved, resumed.value, [], ports);
    }
    if (!SPENDS.includes(approved)) {
      return { executed: false, record, assessment, needs: 'CHAIN_READ', reason: 'A funding submission was interrupted without a transaction id. Funding again could create a second escrow, so it is not retried: find the first one on chain.' };
    }
    // A spend without a request id: safe to ask again only because the fresh read shows the
    // escrow/output still unspent (otherwise refreshSwap would have cleared or advanced it).
  }

  if (assessment.action !== approved) {
    return {
      executed: false,
      record,
      assessment,
      ...(assessment.action === 'NEEDS_CHAIN_READ' ? { needs: 'CHAIN_READ' as const } : {}),
      reason: `${approved} is not the safe action now (it is ${assessment.action}): ${assessment.reason}`,
    };
  }

  const markPending = async (requestId?: string): Promise<void> => {
    // A claim is recorded as a DISCLOSURE before the wallet sees it: whatever happens next, the
    // secret has left this client, and every later decision must know that.
    const reveal =
      approved === 'CLAIM_L2'
        ? { revealAttempt: { firstAtUnixMs: record.revealAttempt?.firstAtUnixMs ?? now(), attempts: (record.revealAttempt?.attempts ?? 0) + 1, lastAtUnixMs: now() } }
        : {};
    record = { ...record, ...reveal, pending: { action: approved, startedAtUnixMs: now(), ...(requestId === undefined ? {} : { requestId }) }, updatedAtUnixMs: now() };
    await ports.store.save(record);
  };

  switch (approved) {
    case 'FUND_L2':
    case 'CLAIM_L2':
    case 'REFUND_L2': {
      if (ports.l2Wallet === undefined) return { executed: false, record, needs: 'L2_WALLET', reason: 'Connect your L2 wallet: every L2 step is signed there.' };
      const epoch = fresh.position.l2CurrentEpoch;
      if (epoch === undefined) return { executed: false, record, needs: 'CHAIN_READ', reason: 'The current L2 epoch could not be read, so the deadline cannot be checked.' };
      let call: EscrowCall;
      try {
        call = await buildL2Call(record, approved, epoch, fresh, ports);
      } catch (e) {
        return { executed: false, record, reason: (e as Error).message, ...(approved === 'CLAIM_L2' && ports.custody === undefined ? { needs: 'SECRET_CUSTODY' as const } : {}) };
      }
      await markPending();
      const submitted = await attempt(() => ports.l2Wallet!.submitEscrowCall(call, { swapId: record.swapId, network: record.network }));
      if (!submitted.ok) {
        if (SPENDS.includes(approved)) {
          // A spend is idempotent on chain, so ambiguity must not freeze it: the escrow's own
          // status (read on every refresh) says whether it happened, and a resend is harmless.
          // Freezing a CLAIM here would be the failure this protocol most needs to avoid: the
          // secret may be out, and the deadline keeps running.
          await ports.store.save(record);
          return { executed: false, record, reason: `The wallet call failed ambiguously (${submitted.error}). ${approved === 'CLAIM_L2' ? 'Your secret may have been sent: ' : ''}read the escrow and, if it is still unclaimed, ${approved === 'CLAIM_L2' ? 'claim again at once' : 'send it again'}. A second ${approved === 'CLAIM_L2' ? 'claim' : 'refund'} cannot pay twice.` };
        }
        // Ambiguous: the wallet may have broadcast it. Recorded as UNKNOWN; the next refresh decides.
        record = markSwapUnknown(record, `The ${approved} request`, now());
        await ports.store.save(record);
        return { executed: false, record, reason: `The wallet call failed ambiguously (${submitted.error}). Recorded as UNKNOWN; read the chain before trying again.` };
      }
      return finishL2(record, approved, submitted.value, call.review, ports);
    }
    case 'FUND_L1':
    case 'CLAIM_L1':
    case 'REFUND_L1':
      if (ports.l1 === undefined || ports.l1Execute === undefined) {
        return { executed: false, record, needs: 'L1_COMPANION', reason: 'This step is signed by your Minotari L1 wallet. No browser wallet can sign an L1 HTLC today; run it through the local L1 companion (tools/l1-companion).' };
      }
      return ports.l1Execute({ record, action: approved, fresh, ports, markPending });
  }
}

async function buildL2Call(record: CrossLayerSwapRecord, action: 'FUND_L2' | 'CLAIM_L2' | 'REFUND_L2', epoch: number, fresh: RefreshResult, ports: ExecutorPorts): Promise<EscrowCall> {
  if (action === 'FUND_L2') {
    if (record.l2TemplateAddress === undefined) throw new Error('No recorded CrossLayerHtlc template for this network; there is nothing trusted to fund.');
    if (record.l1OutputHashHex === undefined) throw new Error('The L1 output is not known; the L2 escrow must be bound to it.');
    // The amount must be PROVEN, by this client, recently, for this output and this figure.
    // Everything else — a maker's quote, a transaction id, a stage in an imported file — is a
    // claim, and this is the irreversible step that a false claim would steal from.
    const proof = record.l1AmountProof;
    if (proof === undefined) {
      throw new Error(
        'The L1 leg\'s amount has not been proven to this client. A Minotari amount is a commitment, so it must come from a minimum value promise or a verified commitment opening: run the L1 companion\'s `status` against this trade and import the record it writes.',
      );
    }
    if (proof.outputHashHex.toLowerCase() !== record.l1OutputHashHex.toLowerCase()) {
      throw new Error('The recorded amount proof is for a different L1 output than this trade\'s. Re-read the output before committing anything.');
    }
    if (proof.agreedMicro !== record.l1MicroAmount || BigInt(proof.atLeastMicro) < BigInt(record.l1MicroAmount)) {
      throw new Error(`The recorded proof establishes ${proof.atLeastMicro} µXTM against an agreed ${record.l1MicroAmount}. It does not cover this trade.`);
    }
    const proofAge = (ports.now ?? Date.now)() - proof.observedAtUnixMs;
    if (!Number.isFinite(proofAge) || proofAge < 0 || proofAge > L1_EVIDENCE_MAX_AGE_MS) {
      throw new Error(`The amount proof was taken ${Math.round(proofAge / 60000)} minutes ago. Re-read the L1 output with the companion: an output can be spent or reorganised away between a reading and a commitment.`);
    }
    const tip = fresh.position.l1TipHeight;
    if (tip === undefined) throw new Error('The L1 tip could not be read, so the deadlines cannot be re-checked before you commit. Connect the L1 companion.');
    // Where the tip is an EXTRAPOLATION rather than a reading (a browser, which cannot see
    // Minotari), it must be a recent one. The estimate is biased upward, but over a long gap the
    // uncertainty exceeds the margin it is being checked against.
    if (ports.l1 === undefined) {
      const obs = record.l1TipObservation;
      const tipAge = obs === undefined ? Number.POSITIVE_INFINITY : (ports.now ?? Date.now)() - obs.atUnixMs;
      if (!Number.isFinite(tipAge) || tipAge < 0 || tipAge > L1_TIP_FUNDING_MAX_AGE_MS) {
        throw new Error(
          `The L1 tip here is extrapolated from a reading ${Number.isFinite(tipAge) ? `${Math.round(tipAge / 60000)} minutes` : 'never'} taken, and committing a leg needs one from the last ${L1_TIP_FUNDING_MAX_AGE_MS / 60000} minutes. Run the L1 companion's \`status\` against this trade and import the record it writes, then fund.`,
        );
      }
    }
    const window = fundingWindowCheck(record, { l2CurrentEpoch: epoch, l1TipHeight: tip });
    if (!window.safe) throw new Error(window.reason);
    return buildEscrowFund({
      templateAddress: record.l2TemplateAddress,
      accountAddress: ports.l2Account,
      resourceAddress: record.l2ResourceAddress,
      amountRaw: record.l2RawAmount,
      hashLockHex: record.hashLockHex,
      claimantPublicKeyHex: record.counterpartyL2PublicKey,
      ownPublicKeyHex: ports.l2PublicKeyHex,
      expiresAtEpoch: record.l2ExpiresAtEpoch,
      counterpartyLeg: record.l1OutputHashHex,
      currentEpoch: epoch,
    });
  }
  const escrow = fresh.escrow;
  if (escrow === undefined) throw new Error('The L2 escrow could not be read just now; nothing is built against a remembered state.');
  if (action === 'REFUND_L2') return buildEscrowRefund({ escrow, accountAddress: ports.l2Account, ownPublicKeyHex: ports.l2PublicKeyHex, currentEpoch: epoch });
  if (ports.custody === undefined) throw new Error('No secret custody is connected, so the secret for this claim is not available. Your L1 output remains refundable at its height.');
  const secret = await ports.custody.load(record.swapId, record.hashLockHex);
  if (secret === undefined) throw new Error('Your secret for this trade is not in custody. Without it the L2 escrow cannot be claimed; both legs remain refundable at their deadlines.');
  return buildEscrowClaim(
    {
      escrow,
      accountAddress: ports.l2Account,
      ownPublicKeyHex: ports.l2PublicKeyHex,
      // First disclosure is checked against the RAISED epoch (the cautious figure); a retry of a
      // secret already out is checked against the indexer's own (keep trying while it can land).
      currentEpoch: record.revealAttempt === undefined ? epoch : (fresh.position.l2IndexerEpoch ?? epoch),
      expected: { hashLockHex: record.hashLockHex, amountRaw: record.l2RawAmount, resourceAddress: record.l2ResourceAddress },
      alreadyRevealed: record.revealAttempt !== undefined,
    },
    secret,
  );
}

async function finishL2(record: CrossLayerSwapRecord, action: ExecutableAction, outcome: WalletSubmission, review: readonly string[], ports: ExecutorPorts): Promise<ExecutionResult> {
  const now = ports.now ?? Date.now;
  let next = record;
  if (outcome.status === 'AWAITING_APPROVAL') {
    next = { ...record, pending: { action, startedAtUnixMs: record.pending?.startedAtUnixMs ?? now(), requestId: outcome.requestId }, updatedAtUnixMs: now() };
    await ports.store.save(next);
    return { executed: true, action, record: next, awaitingApproval: outcome.requestId, review };
  }
  if (outcome.status === 'DECLINED') {
    const { pending: _p, ...rest } = record;
    void _p;
    next = { ...rest, updatedAtUnixMs: now() } as CrossLayerSwapRecord;
    await ports.store.save(next);
    return { executed: false, record: next, reason: `You declined it in the wallet: ${outcome.reason}. Nothing was submitted.` };
  }
  if (outcome.status === 'UNKNOWN' && SPENDS.includes(action)) {
    // Not a funding: keep the stage, and drop a request id the wallet no longer recognises so the
    // next attempt can create a fresh request instead of resuming a dead one.
    const keep = outcome.requestId !== undefined && outcome.requestId !== record.pending?.requestId ? { requestId: outcome.requestId } : {};
    next = { ...record, pending: { action, startedAtUnixMs: record.pending?.startedAtUnixMs ?? now(), ...keep }, updatedAtUnixMs: now() } as CrossLayerSwapRecord;
    await ports.store.save(next);
    return { executed: false, record: next, reason: `${outcome.reason} The escrow's own status decides what happened; if it is still unclaimed, try again — a second ${action === 'CLAIM_L2' ? 'claim' : 'spend'} cannot pay twice.` };
  }
  if (outcome.status === 'UNKNOWN') {
    next = markSwapUnknown({ ...record, ...(outcome.requestId === undefined ? {} : { pending: { action, startedAtUnixMs: now(), requestId: outcome.requestId } }) } as CrossLayerSwapRecord, `The ${action} request`, now());
    await ports.store.save(next);
    return { executed: false, record: next, reason: `${outcome.reason} Recorded as UNKNOWN; the chain decides what happened.` };
  }
  // SUBMITTED: record the id; the stage advances only on chain evidence.
  const txId = outcome.transactionId;
  const fields: Partial<CrossLayerSwapRecord> =
    action === 'FUND_L2' ? { l2FundingTxId: txId, stage: 'L2_FUNDING_SUBMITTED' } : action === 'CLAIM_L2' ? { l2ClaimTxId: txId } : { refundTxId: txId };
  next = { ...record, ...fields, pending: { action, startedAtUnixMs: record.pending?.startedAtUnixMs ?? now(), ...(outcome.requestId === undefined ? {} : { requestId: outcome.requestId }) }, updatedAtUnixMs: now() } as CrossLayerSwapRecord;
  await ports.store.save(next);
  return { executed: true, action, record: next, transactionId: txId, review };
}

/** The exact operator command for an L1 step when no companion is connected to this page. */
export function companionCommandFor(action: 'FUND_L1' | 'CLAIM_L1' | 'REFUND_L1', record: CrossLayerSwapRecord): string {
  const verb = action === 'FUND_L1' ? 'fund' : action === 'CLAIM_L1' ? 'claim' : 'refund';
  const extra = action === 'FUND_L1' ? ' --l2-epoch <current L2 epoch>' : action === 'CLAIM_L1' ? ` --escrow-state escrow-${record.swapId}.json` : '';
  return `node tools/l1-companion/cli.mjs ${verb} --record shadowswap-${record.swapId}.json --wallet-grpc 127.0.0.1:18143 --base-node-grpc 127.0.0.1:18142 --network ${timingNetworkFor(record.network) ?? record.network}${extra} --yes`;
}

/** Re-export so the web and the companion name actions identically. */
export type { SwapAction };

/** How old a companion tip read may be before a browser stops relying on it. */
export const L1_TIP_OBSERVATION_MAX_AGE_MS = 30 * 60 * 1000;

/**
 * How old an L1 amount proof may be when the L2 leg is committed against it. The same bound as
 * a tip reading, and for the same reason: an output can be spent, replaced or reorganised away
 * between a reading and a commitment, and only a recent reading says anything about now.
 */
export const L1_EVIDENCE_MAX_AGE_MS = L1_TIP_OBSERVATION_MAX_AGE_MS;

/**
 * How much faster than its target rate the L1 chain is assumed capable of running.
 *
 * This factor is the whole reason the estimate is safe. Extrapolating at the TARGET rate would
 * be an under-estimate whenever difficulty lags and blocks come fast — and a tip estimate that
 * is too LOW is the dangerous direction: it makes the refund height look further away than it
 * is, so a deadline check that should fail can pass. Proof-of-work block intervals are
 * exponentially distributed and difficulty adjusts with a lag, so a sustained 2x is possible
 * over the minutes this estimate is allowed to cover.
 */
export const L1_TIP_SPEED_FACTOR = 2;

/**
 * An L1 tip estimate for a client with no L1 reader: the companion's last reading, plus every
 * block that could have been mined since at `L1_TIP_SPEED_FACTOR` times the target rate, plus a
 * margin. Over-estimating the tip only ever makes a deadline check stricter (less L1 time left),
 * so this can refuse a step that was in fact safe, and cannot permit one that was not.
 *
 * `undefined` with no reading, or past `L1_TIP_OBSERVATION_MAX_AGE_MS`: beyond that the
 * extrapolation is wider than the margins it would be checked against, so there is nothing
 * honest to say. Committing a leg additionally needs a much fresher reading
 * (`L1_TIP_FUNDING_MAX_AGE_MS`), because an estimate is never a substitute for looking.
 */
export function conservativeL1TipEstimate(record: CrossLayerSwapRecord, nowMs: number, marginBlocks = 2): number | undefined {
  const obs = record.l1TipObservation;
  const network = timingNetworkFor(record.network);
  if (obs === undefined || network === undefined) return undefined;
  const age = nowMs - obs.atUnixMs;
  if (!Number.isFinite(age) || age < 0 || age > L1_TIP_OBSERVATION_MAX_AGE_MS) return undefined;
  if (!Number.isSafeInteger(obs.height) || obs.height <= 0) return undefined;
  const block = l1BlockSeconds(CHAIN_TIMING[network]);
  return obs.height + Math.ceil((age / 1000 / block) * L1_TIP_SPEED_FACTOR) + marginBlocks;
}

/**
 * How old the L1 tip reading may be at the moment a leg is COMMITTED.
 *
 * Deliberately far tighter than the display bound. Funding the L2 escrow is the irreversible
 * step whose safety depends on how much L1 time is left, and an extrapolation over half an hour
 * spans ~120 Esmeralda blocks even before the speed factor — wider than the margins it is being
 * checked against. So the committing step requires a reading taken minutes ago, not an estimate
 * stretched across the window it is meant to measure.
 */
export const L1_TIP_FUNDING_MAX_AGE_MS = 5 * 60 * 1000;
