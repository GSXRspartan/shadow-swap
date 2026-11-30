/**
 * Quote expiry, slippage enforcement, and browser-side submission safeguards.
 *
 * WHAT BELONGS HERE. Every check that must run in the browser BEFORE a wallet is asked to sign
 * a cross-layer transaction lives here. This avoids the "happy path only" failure mode where
 * defensive checks are skipped because they are hard to place next to the execution call.
 *
 * WHAT THIS DOES NOT PROVE. These checks run on the client, against the client's own view of
 * the chain. They do not prove:
 *   - That the escrow's current on-chain state matches what was last read.
 *   - That the L1 amount a companion reports matches what is actually locked.
 *   - That the trade will commit (consensus-layer liveness is not guaranteed).
 *
 * QUOTE EXPIRY. A quote contains a maker-signed price for a window of time. If the user takes
 * more than `quoteExpiresAtMs` to fund, the terms are no longer binding. The check here is
 * conservative: `QUOTE_ACCEPTANCE_BUFFER_MS` is subtracted to prevent a submission that would
 * arrive just after expiry.
 *
 * SLIPPAGE. For this protocol's exact-amount escrows, "slippage" means the escrow on chain holds
 * less than agreed. `checkSlippage` compares the chain-read amount to the agreed amount with a
 * tolerance; a shortfall beyond the tolerance is a hard refusal.
 *
 * BROWSER IDENTITY CHECKS. Before submitting, the panel should verify:
 *   - The connected account is the one the trade was started with.
 *   - The connected network matches the trade's recorded network.
 *   - The escrow component's template is a recorded trusted template.
 *   - Fees and amounts are within expected ranges.
 */

export const QUOTE_ACCEPTANCE_BUFFER_MS = 30_000; // 30 s
/** Maximum basis points of shortfall accepted as "slippage" in the escrow's chain-read amount. */
export const MAX_SLIPPAGE_BPS = 10; // 0.1 % — intentionally tight

export interface QuoteAcceptanceCheck {
  readonly ok: boolean;
  readonly reason?: string;
}

/**
 * Is the quote still within its acceptance window?
 *
 * @param quoteExpiresAtMs Unix milliseconds from the offer terms.
 * @param now Current time (default Date.now()).
 */
export function checkQuoteExpiry(quoteExpiresAtMs: number, now = Date.now()): QuoteAcceptanceCheck {
  if (now + QUOTE_ACCEPTANCE_BUFFER_MS >= quoteExpiresAtMs) {
    const secondsLeft = Math.max(0, Math.floor((quoteExpiresAtMs - now) / 1000));
    return {
      ok: false,
      reason: `The quote has expired or is about to expire (${secondsLeft}s remaining, minimum ${QUOTE_ACCEPTANCE_BUFFER_MS / 1000}s required). Request a fresh quote before funding.`,
    };
  }
  return { ok: true };
}

/**
 * Is the chain-read escrow amount within the allowed slippage of the agreed amount?
 *
 * Both amounts are raw integer strings in the asset's smallest unit.
 *
 * @param agreedRaw The amount the trade agreed (from the invitation / quote).
 * @param observedRaw The amount the chain-read escrow actually holds.
 * @param maxSlippageBps Maximum tolerated shortfall in basis points (default MAX_SLIPPAGE_BPS).
 */
export function checkSlippage(
  agreedRaw: string,
  observedRaw: string,
  maxSlippageBps = MAX_SLIPPAGE_BPS,
): QuoteAcceptanceCheck {
  const agreed = BigInt(agreedRaw);
  const observed = BigInt(observedRaw);
  if (observed >= agreed) return { ok: true };
  if (agreed === 0n) return { ok: false, reason: 'Agreed amount is zero.' };
  // shortfallBps = (agreed - observed) * 10000 / agreed
  const shortfallBps = ((agreed - observed) * 10_000n) / agreed;
  if (shortfallBps > BigInt(maxSlippageBps)) {
    return {
      ok: false,
      reason: `The escrow holds ${observedRaw} but ${agreedRaw} was agreed — a ${Number(shortfallBps) / 100}% shortfall, beyond the ${maxSlippageBps / 100}% limit. Do not fund.`,
    };
  }
  return { ok: true };
}

/** Confirm the connected account matches the one the trade was started with. */
export function checkAccountIdentity(
  tradeAccount: string,
  connectedAccount: string | undefined,
): QuoteAcceptanceCheck {
  if (connectedAccount === undefined) {
    return { ok: false, reason: 'No wallet is connected. Connect the wallet you started this trade with.' };
  }
  if (tradeAccount.toLowerCase() !== connectedAccount.toLowerCase()) {
    return {
      ok: false,
      reason: `Connected account (${connectedAccount}) does not match the trade's account (${tradeAccount}). Switch to the correct account before proceeding.`,
    };
  }
  return { ok: true };
}

/** Confirm the connected network matches the trade's network. */
export function checkNetworkIdentity(
  tradeNetwork: string,
  connectedNetwork: string | undefined,
): QuoteAcceptanceCheck {
  if (connectedNetwork === undefined) {
    return { ok: false, reason: 'Network not detected. Connect a wallet first.' };
  }
  // Compare the base network label (before '@'), case-insensitive.
  const base = (n: string) => n.split('@')[0]?.trim().toLowerCase() ?? '';
  if (base(tradeNetwork) !== base(connectedNetwork)) {
    return {
      ok: false,
      reason: `Connected to network "${connectedNetwork}" but this trade is for "${tradeNetwork}". Switch networks before proceeding.`,
    };
  }
  return { ok: true };
}

/** Collect all pre-submission checks and return the first failure, or ok. */
export function runPreSubmissionChecks(checks: readonly QuoteAcceptanceCheck[]): QuoteAcceptanceCheck {
  for (const check of checks) {
    if (!check.ok) return check;
  }
  return { ok: true };
}
