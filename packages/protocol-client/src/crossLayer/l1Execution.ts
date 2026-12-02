/**
 * The L1 steps of a cross-layer trade (fund, claim, refund), run through the local companion
 * beside the user's Minotari wallet.
 *
 * Split from settlementExecutor.ts on purpose: a browser has no L1 signer, so it never imports
 * this module, and the L1 claim path (which handles the revealed secret) is not in the web
 * bundle at all. The companion wires it in as `ports.l1Execute = executeL1Step`.
 */
import { L1_HTLC_REFUND_BLOCKS, deriveTimeouts, CHAIN_TIMING, l1HeightAtEpochStart } from './atomicSwap.js';
import { claimL1Htlc, fundL1Htlc, refundL1Htlc } from './l1Adapter.js';
import { markSwapUnknown, type CrossLayerSwapRecord } from './swapLifecycle.js';
import { timingNetworkFor } from './swapRecovery.js';
import { escrowStateWitness, recoverRevealedWitness, type WitnessProvider } from './witnessRecovery.js';
import { attempt, type ExecutionResult, type ExecutorPorts, type L1StepContext, type RefreshResult } from './settlementExecutor.js';
import { bytesToHex, hexToBytes, sha256 } from '../crosschain/secret.js';

export async function executeL1Step(step: L1StepContext): Promise<ExecutionResult> {
  return executeL1(step.record, step.action, step.fresh, step.ports, step.markPending);
}

async function executeL1(
  record: CrossLayerSwapRecord,
  action: 'FUND_L1' | 'CLAIM_L1' | 'REFUND_L1',
  fresh: RefreshResult,
  ports: ExecutorPorts,
  markPending: () => Promise<void>,
): Promise<ExecutionResult> {
  const now = ports.now ?? Date.now;
  const l1 = ports.l1;
  if (l1 === undefined) {
    return { executed: false, record, needs: 'L1_COMPANION', reason: 'This step is signed by your Minotari L1 wallet. No browser wallet can sign an L1 HTLC today; run it through the local L1 companion (tools/l1-companion).' };
  }
  const tip = fresh.position.l1TipHeight;
  if (tip === undefined) return { executed: false, record, needs: 'CHAIN_READ', reason: 'The L1 tip could not be read.' };

  if (action === 'FUND_L1') {
    if (ports.custody === undefined) return { executed: false, record, needs: 'SECRET_CUSTODY', reason: 'Refusing to fund: the secret the L1 wallet generates must go straight into durable custody, and none is connected.' };
    const network = timingNetworkFor(record.network);
    const epoch = fresh.position.l2CurrentEpoch;
    if (network === undefined || epoch === undefined) return { executed: false, record, needs: 'CHAIN_READ', reason: 'The L2 epoch and network timing are needed to fix the L2 deadline at funding time.' };
    // The wallet builds the refund branch from ITS OWN height, so the deadlines are derived from the
    // node's reading, never from a raised figure. And that reading must agree with the epoch: Ootle
    // derives its epoch from L1, so an epoch that needs a higher L1 than the node reports means one of
    // them is wrong (a mistyped --l2-epoch, or a node still syncing), and deadlines built on either
    // would not mean what they say.
    const reading = fresh.position.l1TipReading;
    if (reading === undefined) return { executed: false, record, needs: 'CHAIN_READ', reason: 'Funding L1 needs the L1 node\'s own tip reading, not an estimate: the wallet builds its refund height from it.' };
    const floor = l1HeightAtEpochStart(CHAIN_TIMING[network], fresh.position.l2IndexerEpoch ?? epoch);
    if (reading < floor) {
      return {
        executed: false,
        record,
        needs: 'CHAIN_READ',
        reason: `L2 epoch ${fresh.position.l2IndexerEpoch ?? epoch} needs the L1 chain at height ${floor} or more, but your node reports ${reading}. Either the epoch is wrong (check --l2-epoch against the indexer) or the node is behind. Nothing was funded.`,
      };
    }
    const timeouts = deriveTimeouts({ network, l1TipHeight: reading, l2CurrentEpoch: epoch });
    await markPending();
    const sent = await attempt(() => fundL1Htlc(l1, { address: record.counterpartyL1Address, amountMicroRaw: record.l1MicroAmount, feePerGramRaw: ports.l1FeePerGramRaw }));
    if (!sent.ok) {
      const unknown = markSwapUnknown(record, 'The L1 funding', now());
      await ports.store.save(unknown);
      return { executed: false, record: unknown, reason: `The L1 wallet call failed ambiguously (${sent.error}). Recorded as UNKNOWN; do NOT fund again until the output has been looked for on chain.` };
    }
    const hash = bytesToHex(await sha256(hexToBytes(sent.value.preImageHex)));
    const warnings: string[] = [];
    try {
      await ports.custody.store(record.swapId, hash, sent.value.preImageHex);
    } catch (e) {
      warnings.push(`Your secret could not be stored (${(e as Error).message}). This trade can only end in refunds: do not let your counterparty fund L2.`);
    }
    const next: CrossLayerSwapRecord = {
      ...record,
      stage: 'L1_FUNDING_SUBMITTED',
      hashLockHex: hash,
      l1FundingTxId: sent.value.transactionId,
      l1OutputHashHex: sent.value.outputHashHex,
      // Provisional: the observed script refund height replaces it (applyL1Observation).
      l1RefundHeight: tip + L1_HTLC_REFUND_BLOCKS,
      l2ExpiresAtEpoch: timeouts.l2ExpiresAtEpoch,
      ...(warnings.length === 0 ? {} : { warnings: [...(record.warnings ?? []), ...warnings] }),
      pending: record.pending ?? { action, startedAtUnixMs: now() },
      updatedAtUnixMs: now(),
    };
    await ports.store.save(next);
    return { executed: true, action, record: next, transactionId: sent.value.transactionId, review: [timeouts.justification] };
  }

  if (record.l1OutputHashHex === undefined) return { executed: false, record, reason: 'No L1 output is recorded for this trade.' };
  const output = record.l1OutputHashHex;

  if (action === 'REFUND_L1') {
    if (tip < record.l1RefundHeight) return { executed: false, record, reason: `The L1 output refunds from height ${record.l1RefundHeight}; the tip is ${tip}.` };
    await markPending();
    const res = await attempt(() => refundL1Htlc(l1, { outputHashHex: output, feePerGramRaw: ports.l1FeePerGramRaw }));
    return finishL1(record, action, res, ports);
  }

  // CLAIM_L1: the revealed secret, from the most durable source that verifies.
  const providers: WitnessProvider[] = [];
  if (record.l2EscrowComponent !== undefined) providers.push(escrowStateWitness(() => ports.l2Chain.readEscrow(record.l2EscrowComponent!)));
  if (ports.witnesses !== undefined) providers.push(ports.witnesses.provider(record.hashLockHex));
  if (ports.l2Chain.claimArgumentOf !== undefined && record.l2EscrowComponent !== undefined) {
    const claimArgumentOf = ports.l2Chain.claimArgumentOf;
    providers.push({ source: 'TRANSACTION_BODY', candidate: () => claimArgumentOf(record.l2EscrowComponent!) });
  }
  const witness = await recoverRevealedWitness(record.hashLockHex, providers);
  if (!witness.ok) return { executed: false, record, needs: 'CHAIN_READ', reason: witness.reason };
  await markPending();
  const res = await attempt(() => claimL1Htlc(l1, { outputHashHex: output, preImageHex: witness.preimageHex, feePerGramRaw: ports.l1FeePerGramRaw }));
  return finishL1(record, action, res, ports);
}

async function finishL1(
  record: CrossLayerSwapRecord,
  action: 'CLAIM_L1' | 'REFUND_L1',
  res: { ok: true; value: { transactionId: string; isSuccess: boolean; failureMessage: string } } | { ok: false; error: string },
  ports: ExecutorPorts,
): Promise<ExecutionResult> {
  const now = ports.now ?? Date.now;
  if (!res.ok) {
    // A spend retried later cannot double anything (one spend of an output wins), so the record
    // keeps the pending marker and the next fresh read decides.
    const next = { ...record, pending: { action, startedAtUnixMs: now() }, updatedAtUnixMs: now() } as CrossLayerSwapRecord;
    await ports.store.save(next);
    return { executed: false, record: next, reason: `The L1 wallet call failed (${res.error}). The output will be re-read before any retry.` };
  }
  if (!res.value.isSuccess) {
    const { pending: _p, ...rest } = record;
    void _p;
    const next = { ...rest, updatedAtUnixMs: now() } as CrossLayerSwapRecord;
    await ports.store.save(next);
    return { executed: false, record: next, reason: `The L1 wallet refused the ${action === 'CLAIM_L1' ? 'claim' : 'refund'}: ${res.value.failureMessage}` };
  }
  const next = {
    ...record,
    ...(action === 'CLAIM_L1' ? { l1ClaimTxId: res.value.transactionId } : { refundTxId: res.value.transactionId }),
    pending: record.pending ?? { action, startedAtUnixMs: now() },
    updatedAtUnixMs: now(),
  } as CrossLayerSwapRecord;
  await ports.store.save(next);
  return { executed: true, action, record: next, transactionId: res.value.transactionId, review: [] };
}

