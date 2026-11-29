/**
 * Proving how much XTM an L1 HTLC output actually holds.
 *
 * THE PROBLEM. A Minotari output's value is a Pedersen commitment `C = v·H + k·G`. A base node
 * serves `C`, never `v`. The taker of a cross-layer trade must know the maker's L1 leg really
 * holds the agreed amount BEFORE locking their own L2 escrow — and the maker is exactly the
 * party whose word cannot be taken for it. A transaction id, a maker's quote, or a companion
 * record saying "2 XTM" are all unverified assertions and are refused here.
 *
 * TWO MECHANISMS ARE SOUND, AND THIS MODULE IMPLEMENTS BOTH.
 *
 * 1. MINIMUM VALUE PROMISE (preferred; needs no wallet on the verifying side).
 *    `TransactionOutput.minimum_value_promise` is a public field of the output, and consensus
 *    binds it to that exact commitment:
 *      - `RangeProofType::BulletProofPlus` verifies the proof against
 *        `Statement { commitment, minimum_value_promise }`, so the proof attests `v ≥ mvp` for
 *        that commitment;
 *      - `RangeProofType::RevealedValue` binds it through the metadata signature
 *        (`u_a == r_a + e·mvp`, with `e` the challenge over the script, features and commitment).
 *      (tari@57766e70 `transaction_components/src/transaction_components/transaction_output.rs`,
 *      `verify_range_proof` / `revealed_value_range_proof_check`.)
 *    So a taker that reads `minimum_value_promise ≥ agreed` from a base node has a
 *    consensus-enforced lower bound on that exact output. No wallet, no view key, no trust.
 *
 *    TODAY THIS IS ZERO ON EVERY HTLC OUTPUT. `send_sha_atomic_swap_transaction` builds its
 *    `RecipientSpec::stealth(...)` without calling the builder's existing
 *    `with_minimum_value_promise`, which defaults to zero
 *    (`transaction_components/src/transaction_builder/models.rs`). See
 *    `UPSTREAM_MINIMUM_VALUE_PROMISE_PATCH` below: it is a one-line change, and it is the
 *    smallest upstream fix that closes this gap for every dApp, not just Shadow Swap.
 *
 * 2. COMMITMENT OPENING (works with any wallet that can export the opening).
 *    Anyone holding `(v, k)` for `C` can hand them over; the verifier recomputes `v·H + k·G`
 *    and compares with the commitment IT read from the chain. A false amount cannot survive
 *    that, so the opening may come from the counterparty without being trusted.
 *    It leaks nothing new: the HTLC output is a stealth one-sided output addressed to the
 *    CLAIMANT, whose `(v, k)` the claimant's own wallet already recovers by Diffie-Hellman with
 *    its view key when it claims (`output_manager_service::create_claim_sha_atomic_swap_transaction`).
 *    The opening is therefore only being handed to the one party that can already compute it.
 *
 * The Pedersen arithmetic is NOT implemented here. `verifyOpening` is injected, so the exact
 * generators come from Tari's own code (the companion passes `@chironbuilder/tari-l1-wasm`'s
 * `openValue`, built from `base_layer/tari_l1_wasm`), and this package stays dependency-free.
 *
 * EVERYTHING ELSE IS UNVERIFIED. There is no third mechanism and no "probably fine" branch.
 */

export class L1AmountError extends Error {}

/** The one-line upstream change that makes mechanism 1 work for every HTLC output. */
export const UPSTREAM_MINIMUM_VALUE_PROMISE_PATCH = `tari-project/tari v6.3.0-pre.6 (c126ebd8f0ea3ae3970d39f3dd6b4f4641dac87f; also applies to development@57766e70),
base_layer/wallet/src/transaction_service/service.rs, send_sha_atomic_swap_transaction:

      tx_builder.with_recipient_spec(
          RecipientSpec::stealth(destination.clone(), amount, output_features, payment_id.clone())
+             .with_minimum_value_promise(amount)
              .with_keys(RecipientKeys::DiffieHellmanEncrypted)
              .with_script(script)

RecipientSpec::with_minimum_value_promise already exists
(base_layer/transaction_components/src/transaction_builder/models.rs) and defaults to zero; the
builder feeds it to the range proof and metadata signature, so consensus enforces it. Full patch
with its regression test: tools/minotari-mvp-patch/. Measured: stock v6.3.0-pre.6 promises 0.`;

/** Evidence offered for the amount. The source is irrelevant: each kind is checked, not believed. */
export type L1AmountEvidence = {
  /**
   * `(value, mask)` claimed to open the funded output's commitment. The commitment is NOT taken
   * from here — it is taken from the chain read, and this one must match it.
   */
  readonly kind: 'COMMITMENT_OPENING';
  readonly commitmentHex: string;
  readonly valueMicro: string;
  readonly maskHex: string;
};

/** What a base-node read of the output established. Never a counterparty's description of it. */
export interface ObservedL1Amount {
  /** `TransactionOutput.commitment`, as the base node served it. */
  readonly commitmentHex?: string;
  /** `TransactionOutput.minimum_value_promise`, as the base node served it. */
  readonly minimumValuePromiseMicro?: string;
}

export type L1AmountBasis = 'MINIMUM_VALUE_PROMISE' | 'COMMITMENT_OPENING';

export type L1AmountVerdict =
  | {
      readonly verified: true;
      readonly basis: L1AmountBasis;
      /** The amount the evidence establishes the output holds AT LEAST. */
      readonly atLeastMicro: string;
      readonly reason: string;
    }
  | { readonly verified: false; readonly reason: string; readonly remedy: string };

const RAW = /^(0|[1-9]\d{0,30})$/;
const HEX64 = /^[0-9a-f]{64}$/;

function raw(value: unknown, field: string): bigint {
  if (typeof value !== 'string' || !RAW.test(value)) {
    throw new L1AmountError(`${field} must be a raw non-negative integer string of micro-XTM`);
  }
  return BigInt(value);
}

/** The exact Pedersen check, supplied by Tari's own code. Must not throw for bad input: return false. */
export type OpeningVerifier = (maskHex: string, valueMicro: bigint, commitmentHex: string) => boolean;

/**
 * Decides whether the L1 leg is proven to hold at least `agreedMicro`.
 *
 * Fails closed on every path: missing evidence, an unverifiable kind, a short amount, a
 * commitment that is not the one on chain, an opening that does not open it, a malformed field,
 * or a verifier that throws.
 */
export function verifyL1FundedAmount(input: {
  readonly agreedMicro: string;
  readonly observed: ObservedL1Amount;
  readonly evidence?: L1AmountEvidence | undefined;
  readonly verifyOpening?: OpeningVerifier | undefined;
}): L1AmountVerdict {
  let agreed: bigint;
  try {
    agreed = raw(input.agreedMicro, 'agreedMicro');
  } catch (e) {
    return { verified: false, reason: (e as Error).message, remedy: 'Correct the agreed amount; nothing was verified.' };
  }
  if (agreed <= 0n) {
    return { verified: false, reason: 'The agreed amount is zero, so there is nothing to verify.', remedy: 'Agree a positive amount.' };
  }

  // 1. The consensus-enforced lower bound, if the funding wallet set one.
  const mvpRaw = input.observed.minimumValuePromiseMicro;
  if (mvpRaw !== undefined && RAW.test(mvpRaw)) {
    const mvp = BigInt(mvpRaw);
    if (mvp >= agreed) {
      return {
        verified: true,
        basis: 'MINIMUM_VALUE_PROMISE',
        atLeastMicro: mvp.toString(),
        reason: `The output's own minimum value promise is ${mvp} µXTM, at or above the ${agreed} agreed. Consensus binds that promise to this exact commitment through its range proof, so no wallet or counterparty has to be trusted for it.`,
      };
    }
  }

  // 2. A commitment opening, checked against the commitment THIS side read from chain.
  const evidence = input.evidence;
  if (evidence !== undefined) {
    if (evidence.kind !== 'COMMITMENT_OPENING') {
      return { verified: false, reason: `Unrecognised amount evidence; nothing was verified.`, remedy: 'Supply a commitment opening, or have the funding wallet set a minimum value promise.' };
    }
    const onChain = input.observed.commitmentHex;
    if (typeof onChain !== 'string' || !HEX64.test(onChain.toLowerCase())) {
      return {
        verified: false,
        reason: 'The funded output\'s commitment has not been read from a base node, so an opening cannot be checked against anything.',
        remedy: 'Read the output with the L1 companion first; an opening is only meaningful against a commitment read from chain.',
      };
    }
    if (typeof evidence.commitmentHex !== 'string' || evidence.commitmentHex.toLowerCase() !== onChain.toLowerCase()) {
      return {
        verified: false,
        reason: `The opening is for commitment ${String(evidence.commitmentHex).slice(0, 16)}…, not the ${onChain.slice(0, 16)}… this output carries on chain. A valid opening of a DIFFERENT output proves nothing about this one.`,
        remedy: 'Obtain an opening for the output this trade is actually funded by.',
      };
    }
    if (typeof evidence.maskHex !== 'string' || !HEX64.test(evidence.maskHex.toLowerCase())) {
      return { verified: false, reason: 'The opening\'s blinding factor is not 64 hex characters.', remedy: 'Supply a well-formed opening.' };
    }
    let value: bigint;
    try {
      value = raw(evidence.valueMicro, 'the opening\'s value');
    } catch (e) {
      return { verified: false, reason: (e as Error).message, remedy: 'Supply a well-formed opening.' };
    }
    const verify = input.verifyOpening;
    if (verify === undefined) {
      return {
        verified: false,
        reason: 'No commitment-opening verifier is available here, so the opening cannot be checked. An unchecked opening is just a claim.',
        remedy: 'Run this check where Tari\'s commitment arithmetic is available (the L1 companion), or use a minimum value promise.',
      };
    }
    let opens: boolean;
    try {
      opens = verify(evidence.maskHex.toLowerCase(), value, onChain.toLowerCase()) === true;
    } catch (e) {
      return { verified: false, reason: `The opening could not be checked: ${(e as Error).message}`, remedy: 'Supply a well-formed opening.' };
    }
    if (!opens) {
      return {
        verified: false,
        reason: 'The value and blinding factor offered do not open this output\'s commitment, so the claimed amount is false.',
        remedy: 'Do not fund your side. Ask for a correct opening, or walk away: nothing of yours is committed yet.',
      };
    }
    if (value < agreed) {
      return {
        verified: false,
        reason: `The opening is valid but the output holds ${value} µXTM, below the ${agreed} agreed. The leg is underfunded.`,
        remedy: 'Do not fund your side. The counterparty must fund the agreed amount.',
      };
    }
    return {
      verified: true,
      basis: 'COMMITMENT_OPENING',
      atLeastMicro: value.toString(),
      reason: `The value ${value} µXTM and its blinding factor open the commitment this output carries on chain, which no false amount can do.`,
    };
  }

  // 3. Nothing else counts.
  const mvpNote =
    mvpRaw !== undefined && RAW.test(mvpRaw)
      ? `Its minimum value promise is ${mvpRaw} µXTM, below the ${agreed} agreed`
      : 'It carries no minimum value promise (today\'s wallets set none on an HTLC output)';
  return {
    verified: false,
    reason: `${mvpNote}, and no commitment opening was supplied. A Minotari amount is a commitment, so the output's value cannot be read from the chain, and a transaction id, a quote or a record file is not evidence of it.`,
    remedy:
      'Do not fund your side. Either the funding wallet sets a minimum value promise (see UPSTREAM_MINIMUM_VALUE_PROMISE_PATCH — one line upstream), or the funder supplies the commitment opening for this exact output.',
  };
}
