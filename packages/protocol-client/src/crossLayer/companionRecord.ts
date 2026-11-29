/**
 * Merging what the L1 companion saw back into the browser's own record.
 *
 * THE RULE: AN IMPORTED FILE MAY REPORT L1, AND NOTHING ELSE.
 *
 * A browser cannot read Minotari, so the companion's record is the only way L1 facts reach it.
 * That makes the import a trust boundary, and a file is the easiest thing in this protocol for
 * someone to hand you. If an import could REPLACE the record, a file could set the stage to
 * `L1_FUNDED`, name any amount, and carry a proof for a figure nobody agreed — and the next
 * click would fund a real L2 escrow against it.
 *
 * So an import is a MERGE onto a trade the browser already has, and it may only move the L1
 * side forward:
 *
 *   * The terms must match EXACTLY. Every field that defines what is being traded — the hash
 *     lock, both amounts, the resource, the deadlines, the counterparty, the account — is
 *     compared against the record the browser built from the chain-verified invitation. One
 *     difference and the whole import is refused; nothing is partially applied.
 *   * Only L1 observations are taken (the output, its refund height, this client's own L1
 *     transaction ids, the tip reading, the amount proof, L1 warnings).
 *   * The amount proof must be for THIS output and THIS agreed figure, or it is dropped. A
 *     proof is evidence about one reading, so `settlementExecutor` additionally refuses one
 *     that is older than `L1_EVIDENCE_MAX_AGE_MS` at the moment of funding.
 *   * The stage may only advance, and only through L1 stages. `SETTLED` is accepted only with
 *     settlement evidence naming this client's own recorded L1 claim.
 *
 * What an import therefore cannot do: start a trade, change its price, change who the
 * counterparty is, move the L2 side, or make an unproven amount look proven.
 */

import type { CrossLayerSwapRecord, SwapStage } from './swapLifecycle.js';

export type CompanionMerge =
  | { readonly ok: true; readonly record: CrossLayerSwapRecord; readonly adopted: readonly string[] }
  | { readonly ok: false; readonly reason: string };

/**
 * What is being traded, with whom, for how much. None of this may be filled in or changed by a
 * file: it comes from the invitation this app verified, and an import that disagrees is refused.
 */
const TERMS = [
  'swapId',
  'direction',
  'network',
  'role',
  'l2Account',
  'counterpartyL2PublicKey',
  'counterpartyL1Address',
  'l2ResourceAddress',
  'l2RawAmount',
  'l1MicroAmount',
  'l2ExpiresAtEpoch',
] as const;

/**
 * Facts whose authoritative source IS the L1 output, which only the companion can read. The hash
 * lock is literally in the output's script, so a companion reading may supply it when the
 * browser has none yet — but never change one the browser already holds, because that one came
 * from a verified invitation and every later L1 reading is checked against it
 * (`applyL1Observation` refuses an output whose lock differs).
 */
const CHAIN_DERIVED = ['hashLockHex'] as const;

/** Stages an import may put the record into, in order. Anything else is ignored. */
const L1_PROGRESS: readonly SwapStage[] = ['QUOTED', 'L1_FUNDING_SUBMITTED', 'L1_FUNDED', 'BOTH_FUNDED', 'PREIMAGE_REVEALED', 'SETTLED', 'L1_REFUNDED'];

function rank(stage: SwapStage): number {
  return L1_PROGRESS.indexOf(stage);
}

export function mergeCompanionRecord(existing: CrossLayerSwapRecord | undefined, imported: CrossLayerSwapRecord): CompanionMerge {
  if (existing === undefined) {
    return {
      ok: false,
      reason:
        'There is no trade here to merge this into. A record file cannot start a trade: the terms have to come from an invitation this app verified against chain, so import only onto a trade you already have.',
    };
  }
  for (const field of TERMS) {
    if (existing[field] !== imported[field]) {
      return {
        ok: false,
        reason: `That file disagrees with this trade about ${field} (it says ${String(imported[field])}, this trade is ${String(existing[field])}). Nothing was imported.`,
      };
    }
  }

  const adopted: string[] = [];
  let next: CrossLayerSwapRecord = { ...existing };

  for (const field of CHAIN_DERIVED) {
    const mine = existing[field];
    const theirs = imported[field];
    if (typeof theirs !== 'string' || theirs === '') continue;
    if (typeof mine === 'string' && mine !== '') {
      if (mine.toLowerCase() !== theirs.toLowerCase()) {
        return { ok: false, reason: `That file disagrees with this trade about ${field}. Nothing was imported.` };
      }
      continue;
    }
    next = { ...next, [field]: theirs };
    adopted.push(`${field}, as the L1 output's own script carries it`);
  }

  const output = imported.l1OutputHashHex;
  if (output !== undefined && /^[0-9a-f]{64}$/i.test(output)) {
    if (existing.l1OutputHashHex !== undefined && existing.l1OutputHashHex.toLowerCase() !== output.toLowerCase()) {
      return { ok: false, reason: 'That file names a different L1 output than this trade is already bound to. Nothing was imported.' };
    }
    if (existing.l1OutputHashHex === undefined) adopted.push('the L1 output');
    next = { ...next, l1OutputHashHex: output.toLowerCase() };
  }
  for (const field of ['l1FundingTxId', 'l1ClaimTxId', 'refundTxId'] as const) {
    const value = imported[field];
    if (typeof value === 'string' && value !== '' && existing[field] === undefined) {
      next = { ...next, [field]: value };
      adopted.push(field);
    }
  }
  // The refund height the OUTPUT carries is what consensus enforces, so a companion reading may
  // correct the record's estimate — but only downward-or-equal is a surprise worth keeping, and
  // either way the window is re-checked at funding time.
  if (Number.isSafeInteger(imported.l1RefundHeight) && imported.l1RefundHeight > 0 && imported.l1RefundHeight !== existing.l1RefundHeight && next.l1OutputHashHex !== undefined) {
    next = { ...next, l1RefundHeight: imported.l1RefundHeight };
    adopted.push(`the output's own refund height (${imported.l1RefundHeight})`);
  }
  const tip = imported.l1TipObservation;
  if (tip !== undefined && Number.isSafeInteger(tip.height) && tip.height > 0 && Number.isFinite(tip.atUnixMs)) {
    if (existing.l1TipObservation === undefined || tip.atUnixMs > existing.l1TipObservation.atUnixMs) {
      next = { ...next, l1TipObservation: { height: tip.height, atUnixMs: tip.atUnixMs } };
      adopted.push(`an L1 tip reading (${tip.height})`);
    }
  }

  // The amount proof: only for this output and this agreed figure, or it is not carried at all.
  const proof = imported.l1AmountProof;
  if (proof !== undefined) {
    const sameOutput = next.l1OutputHashHex !== undefined && proof.outputHashHex?.toLowerCase() === next.l1OutputHashHex;
    const sameFigure = proof.agreedMicro === existing.l1MicroAmount;
    let covers = false;
    try {
      covers = BigInt(proof.atLeastMicro) >= BigInt(existing.l1MicroAmount);
    } catch {
      covers = false;
    }
    const known = proof.basis === 'MINIMUM_VALUE_PROMISE' || proof.basis === 'COMMITMENT_OPENING';
    if (sameOutput && sameFigure && covers && known && Number.isFinite(proof.observedAtUnixMs)) {
      next = { ...next, l1AmountProof: proof };
      adopted.push(`a ${proof.basis === 'MINIMUM_VALUE_PROMISE' ? 'minimum-value-promise' : 'commitment-opening'} proof of at least ${proof.atLeastMicro} µXTM`);
    } else {
      return {
        ok: false,
        reason: `That file carries an amount proof that is not about this trade (${!sameOutput ? 'a different output' : !sameFigure ? `an agreed figure of ${proof.agreedMicro}, not ${existing.l1MicroAmount}` : !covers ? 'an amount below what was agreed' : 'an unrecognised basis'}). Nothing was imported.`,
      };
    }
  }

  if (Array.isArray(imported.warnings)) {
    const merged = [...(existing.warnings ?? [])];
    for (const w of imported.warnings) if (typeof w === 'string' && w !== '' && !merged.includes(w)) merged.push(w);
    if (merged.length !== (existing.warnings ?? []).length) {
      next = { ...next, warnings: merged };
      adopted.push('a warning the companion recorded');
    }
  }

  // The stage, forward only, and `SETTLED` only with evidence of this client's own L1 claim.
  const from = rank(existing.stage);
  const to = rank(imported.stage);
  if (to > from && to >= 0 && from >= 0) {
    if (imported.stage === 'SETTLED') {
      const ev = imported.settlementEvidence;
      const matches = ev !== undefined && ev.kind === 'L1_OUTPUT_CLAIMED' && next.l1ClaimTxId !== undefined && ev.transactionId === next.l1ClaimTxId;
      if (matches) {
        next = { ...next, stage: 'SETTLED', settlementEvidence: ev };
        adopted.push('settlement, evidenced by your own L1 claim');
      }
    } else {
      next = { ...next, stage: imported.stage };
      adopted.push(`the stage (${imported.stage})`);
    }
  }

  if (adopted.length === 0) return { ok: false, reason: 'That file had nothing new about the L1 side of this trade.' };
  return { ok: true, record: { ...next, updatedAtUnixMs: Math.max(existing.updatedAtUnixMs, imported.updatedAtUnixMs) }, adopted };
}
