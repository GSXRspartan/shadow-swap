/**
 * Transaction states, as a user sees them.
 *
 * One vocabulary for every flow (single-chain swaps, cross-layer exchanges, wallet
 * connection), so "submitted" never looks like "done" on one screen and not on another.
 *
 * THE RULE THIS MODULE EXISTS TO ENFORCE: `COMPLETED` — the only state that shows the
 * celebratory Shadow artwork — is produced from settlement EVIDENCE and nothing else.
 * For a cross-layer exchange that is the `SETTLED` stage, which `reconcileSettlement`
 * reaches only from a balance delta. A transaction id, a wallet "success" toast or a
 * revealed preimage is not settlement, and maps to a weaker state.
 */
import type { SwapAssessment, SwapStage } from '@tari-ootle/protocol-client';

export type TransactionVisualState =
  | 'DISCONNECTED'
  | 'CONNECTED'
  | 'PREPARING'
  | 'AWAITING_APPROVAL'
  | 'SUBMITTED'
  | 'AWAITING_CONFIRMATION'
  | 'COMPLETED'
  | 'REFUND_AVAILABLE'
  | 'REFUNDED'
  | 'FAILED'
  | 'RECOVERY_REQUIRED';

export type TransactionTone = 'neutral' | 'progress' | 'ok' | 'warn' | 'danger';
export type TransactionArt = 'mascot' | 'success' | 'none';

export interface TransactionVisual {
  readonly state: TransactionVisualState;
  readonly title: string;
  readonly tone: TransactionTone;
  readonly art: TransactionArt;
  /** One sentence: what is true now, and what (if anything) the user must do. */
  readonly detail: string;
}

const BASE: Readonly<Record<TransactionVisualState, Omit<TransactionVisual, 'state' | 'detail'> & { readonly detail: string }>> = {
  DISCONNECTED: { title: 'Wallet disconnected', tone: 'neutral', art: 'mascot', detail: 'Connect a wallet to see balances and quotes. Connecting signs nothing.' },
  CONNECTED: { title: 'Wallet connected', tone: 'ok', art: 'none', detail: 'Your wallet is connected. Every transaction still needs its own approval in the wallet.' },
  PREPARING: { title: 'Preparing', tone: 'progress', art: 'mascot', detail: 'Reading chain state and building the transaction for review. Nothing has been signed.' },
  AWAITING_APPROVAL: { title: 'Awaiting wallet approval', tone: 'progress', art: 'mascot', detail: 'Review and approve in your wallet. This site cannot sign for you, and you can refuse.' },
  SUBMITTED: { title: 'Transaction submitted', tone: 'progress', art: 'none', detail: 'Submitted is not settled. The result is read back from chain before anything is shown as complete.' },
  AWAITING_CONFIRMATION: { title: 'Awaiting confirmation', tone: 'progress', art: 'none', detail: 'Waiting for the chain to confirm. Keep this record: progress is recovered from chain after a reload.' },
  COMPLETED: { title: 'Swap completed', tone: 'ok', art: 'success', detail: 'Settlement was verified from chain state.' },
  REFUND_AVAILABLE: { title: 'Refund available', tone: 'warn', art: 'none', detail: 'Your escrow is past its deadline and can be recovered now.' },
  REFUNDED: { title: 'Refunded', tone: 'neutral', art: 'none', detail: 'An escrow was returned to its funder.' },
  FAILED: { title: 'Transaction failed', tone: 'danger', art: 'none', detail: 'The transaction did not commit. Nothing was moved by it.' },
  RECOVERY_REQUIRED: { title: 'Recovery required', tone: 'warn', art: 'none', detail: 'An outcome is uncertain. Read the chain before retrying — a retry could act twice.' },
};

export function transactionVisual(state: TransactionVisualState, detail?: string): TransactionVisual {
  const base = BASE[state];
  return { state, title: base.title, tone: base.tone, art: base.art, detail: detail ?? base.detail };
}

/** The visual for a cross-layer exchange record, from its stage and its assessed next action. */
export function swapStageVisual(stage: SwapStage, assessment?: SwapAssessment): TransactionVisual {
  const reason = assessment?.reason;
  if (assessment?.action === 'REFUND_L1' || assessment?.action === 'REFUND_L2') return transactionVisual('REFUND_AVAILABLE', reason);
  if (assessment?.action === 'RESOLVE_UNKNOWN') return transactionVisual('RECOVERY_REQUIRED', reason);
  switch (stage) {
    case 'SETTLED':
      return transactionVisual('COMPLETED', 'Settlement was verified from a balance change on chain, not from a transaction id.');
    case 'L1_REFUNDED':
    case 'L2_REFUNDED':
      return transactionVisual(assessment?.action === 'NOTHING' ? 'REFUNDED' : 'AWAITING_CONFIRMATION', reason);
    case 'UNKNOWN':
      return transactionVisual('RECOVERY_REQUIRED', reason);
    case 'BLOCKED':
      return transactionVisual('FAILED', reason ?? 'This exchange cannot proceed.');
    case 'QUOTED':
      return transactionVisual('PREPARING', reason);
    case 'L1_FUNDING_SUBMITTED':
    case 'L2_FUNDING_SUBMITTED':
      return transactionVisual('SUBMITTED', reason);
    case 'L1_FUNDED':
    case 'BOTH_FUNDED':
    case 'PREIMAGE_REVEALED':
      return transactionVisual('AWAITING_CONFIRMATION', reason);
    default:
      return transactionVisual('RECOVERY_REQUIRED', reason);
  }
}
