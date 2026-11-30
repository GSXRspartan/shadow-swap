/**
 * The cross-layer market: exchange EXISTING L2 TARI for EXISTING L1 XTM, and the reverse.
 *
 * A SEPARATE SURFACE FROM `/cross-layer`, deliberately. That page is the official one-way
 * burn-and-claim conversion, whose first step is irreversible and which mints rather than
 * trades. This is a liquidity-backed exchange against a counterparty's existing coins. Mixing
 * them in one screen would invite a user to reach for a burn when they wanted a trade, so the
 * two never share a control and this panel never falls back to the burn route.
 *
 * WHAT THIS PANEL REFUSES TO DO, which is most of what makes it honest:
 *
 *   * It never shows an advertised price as available liquidity. A quote is offered only when a
 *     maker's escrow has been READ FROM CHAIN (`verifyCrossLayerInvitation` returns the chain's
 *     terms, never the invitation's).
 *   * It never presents a route as executable when a required wallet cannot sign it. The L1 legs
 *     need a local wallet; `planSigners` decides, and an incomplete plan is shown with the exact
 *     missing operations rather than a disabled-looking button.
 *   * It never auto-signs. Every transaction goes through the wallet's own approval.
 *   * It never claims the exchange is atomic. The disclosure says four transactions across two
 *     chains, and that an escrow is recoverable only AFTER its deadline.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  CROSS_LAYER_INVITATION_MAX_CHARS,
  SWAP_STAGES,
  TERMINAL_STAGES,
  accountOwnerPublicKey,
  assessSwap,
  companionCommandFor,
  conservativeL1TipEstimate,
  createClaimMonitor,
  executeAction,
  mergeCompanionRecord,
  needsMonitoring,
  refreshSwap,
  capabilityGaps,
  decodeCrossLayerEscrow,
  escrowAsFundedLeg,
  escrowChainForOffer,
  marketplaceCurrentEpoch,
  parseCrossLayerInvitation,
  planSigners,
  restoreSwap,
  serializeSwap,
  verifyCrossLayerInvitation,
  type ContentionStats,
  type CrossLayerInvitation,
  type CrossLayerSwapRecord,
  type CrossLayerVerdict,
  type ExecutableAction,
  type ExecutorPorts,
  type FundedLegState,
  type ObservedChainPosition,
  type SwapAssessment,
  type SwapDirection,
  type WalletKind,
} from '@tari-ootle/protocol-client';
import { useApp } from '../state/AppContext.js';
import { activeDeployment, crossLayerAvailability, isTrustedCrossLayerTemplate } from '../services/protocolDeployment.js';
import { formatAddress } from '../lib/format.js';
import { normalizeError } from '../lib/errorMessage.js';
import { Card, CardHeader, DataRow, Notice } from './primitives.js';
import { TransactionState, swapStageVisual } from './TransactionState.js';
import { captureEscrowState, createWebL2ChainPort, createWebL2WalletPort, parseSealedSecret, sealedSecretCustody } from '../services/crossLayerExecution.js';
import { loadHistory, saveToHistory } from '../services/swapHistory.js';
import { checkAccountIdentity, checkNetworkIdentity, checkQuoteExpiry, runPreSubmissionChecks } from '../services/quoteGuard.js';
import type { TariProvider } from '../services/tariWindow.js';

const EXECUTABLE: readonly ExecutableAction[] = ['FUND_L1', 'FUND_L2', 'CLAIM_L2', 'CLAIM_L1', 'REFUND_L2', 'REFUND_L1'];
const L1_ACTIONS: readonly ExecutableAction[] = ['FUND_L1', 'CLAIM_L1', 'REFUND_L1'];
/** Fee rate handed to the L1 companion; the wallet still shows the final fee before signing. */
const L1_FEE_PER_GRAM_RAW = '5';

const STORE_KEY = 'shadowswap.xlayer.swap.v1';

/** Live countdown for a maker-signed quote expiry. Turns warn→danger as the deadline nears. */
function QuoteExpiryCountdown({ expiresAtMs }: { readonly expiresAtMs: number }) {
  const [secondsLeft, setSecondsLeft] = useState(() => Math.max(0, Math.floor((expiresAtMs - Date.now()) / 1_000)));
  useEffect(() => {
    const id = setInterval(() => {
      const s = Math.max(0, Math.floor((expiresAtMs - Date.now()) / 1_000));
      setSecondsLeft(s);
      if (s === 0) clearInterval(id);
    }, 1_000);
    return () => clearInterval(id);
  }, [expiresAtMs]);
  const tone = secondsLeft < 30 ? 'danger' : secondsLeft < 60 ? 'warn' : 'info';
  return (
    <Notice tone={tone} title="Quote validity">
      {secondsLeft > 0
        ? `This maker's quoted price is valid for ${secondsLeft}s more. Funding after it expires will be refused.`
        : 'The maker\'s quoted price has expired. Request a fresh invitation before funding.'}
    </Notice>
  );
}

/** Both legs must be signable before a trade is offered, refunds included. */
function availableWallets(l2Connected: boolean): WalletKind[] {
  // The L2 provider is whatever `window.tari` is — Sapient's extension form or Universe's
  // embedded form. A dApp never detects which, and it does not need to: the capability set is
  // the same. The local L1 wallet is NOT auto-detected, because a browser cannot see it.
  return l2Connected ? ['UNIVERSE_CONNECTOR'] : [];
}

interface CrossLayerMarketPanelProps {
  /** When set, immediately load this swap from history and display it. Set by the history panel
   *  "Resume" button to let a user act on any recorded swap, not only the most recent one. */
  resumeSwapId?: string;
}

export function CrossLayerMarketPanel({ resumeSwapId }: CrossLayerMarketPanelProps = {}) {
  const { config, wallet, walletBridge } = useApp();
  const [direction, setDirection] = useState<SwapDirection>('L2_TO_L1');
  const [invitationText, setInvitationText] = useState('');
  const [invitation, setInvitation] = useState<CrossLayerInvitation | undefined>(undefined);
  const [verdict, setVerdict] = useState<CrossLayerVerdict | undefined>(undefined);
  const [record, setRecord] = useState<CrossLayerSwapRecord | undefined>(undefined);
  const [error, setError] = useState<string | undefined>(undefined);
  const [l1WalletPresent, setL1WalletPresent] = useState(false);
  /** Other history swaps with an in-flight claim that are NOT the currently displayed record. */
  const [otherUrgentSwaps, setOtherUrgentSwaps] = useState<CrossLayerSwapRecord[]>([]);

  const deployment = activeDeployment(config.network);
  const availability = deployment === undefined
    ? { available: false as const, reason: 'The network generation has not been verified in this session, so no cross-layer template is trusted yet.', kind: 'NOT_RECORDED' as const }
    : crossLayerAvailability(deployment);

  // Recovery: a browser closing must never destroy the ability to recover funds. The record
  // holds only non-secret identifiers; the preimage's home is the local companion.
  //
  // Priority ordering for the loaded record:
  //   1. The STORE_KEY record if it is non-terminal (most recently active swap).
  //   2. Otherwise, the most urgent non-terminal record from swap history, preferring swaps
  //      with revealAttempt set (the secret is public — the user MUST keep claiming).
  //   3. Otherwise, nothing (no swap in progress).
  useEffect(() => {
    const account = wallet.account;
    if (account === undefined) return;
    const opts = { network: config.network, l2Account: account };
    try {
      const fromKey = restoreSwap(window.localStorage.getItem(STORE_KEY), opts);
      if (fromKey !== undefined && !TERMINAL_STAGES.includes(fromKey.stage)) {
        setRecord(fromKey);
        return;
      }
    } catch {
      // storage read failed; fall through to history scan
    }
    // Scan history for the most urgent non-terminal swap. revealAttempt swaps take priority
    // because the secret is public and must keep being claimed until the escrow settles.
    try {
      const all = loadHistory(opts);
      const open = all.filter((r) => !TERMINAL_STAGES.includes(r.stage));
      if (open.length === 0) return;
      const withReveal = open.filter((r) => r.revealAttempt !== undefined);
      const candidate = withReveal.length > 0 ? withReveal[0] : open[0];
      if (candidate !== undefined) setRecord(candidate);
    } catch {
      // history scan failed; leave record unset
    }
  }, [wallet.account, config.network]);

  const persist = useCallback((next: CrossLayerSwapRecord) => {
    setRecord(next);
    try {
      window.localStorage.setItem(STORE_KEY, serializeSwap(next));
    } catch {
      /* unavailable in a private window; the chain remains the record */
    }
    // Also write into the multi-swap history store. serializeSwap will refuse if the record
    // carries any secret-shaped field, so this inherits the same preimage-safety guarantee.
    saveToHistory(next);
  }, []);

  // Resume a specific swap from history when the history panel "Resume" button is clicked.
  // Only triggers when resumeSwapId changes and differs from the currently displayed swap.
  useEffect(() => {
    if (resumeSwapId === undefined) return;
    if (resumeSwapId === record?.swapId) return;
    const account = wallet.account;
    if (account === undefined) return;
    const opts = { network: config.network, l2Account: account };
    try {
      const all = loadHistory(opts);
      const target = all.find((r) => r.swapId === resumeSwapId);
      if (target !== undefined) persist(target);
    } catch {
      // history unavailable; nothing to resume
    }
  // Intentionally narrow deps: only re-run when the resume target changes, not on every record update.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [resumeSwapId]);

  // Background polling: when the active record has an in-flight claim or unconfirmed submission,
  // automatically refresh the chain state at the monitor's fast interval so the user sees
  // contention or confirmation without having to manually click "Refresh".
  useEffect(() => {
    if (record === undefined || !needsMonitoring(record)) return;
    const intervalMs = record.revealAttempt !== undefined ? 8_000 : 60_000;
    const id = setInterval(() => { void refreshNow(); }, intervalMs);
    return () => { clearInterval(id); };
  // refreshNow changes identity on each record change; we only want the interval to restart
  // when the swap id or stage changes (not on every re-render).
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [record?.swapId, record?.stage, record?.revealAttempt]);

  // ALL-HISTORY CLAIM MONITOR: scan every stored swap for in-flight claims, not just the
  // displayed one. If the wallet is connected, background-refresh all urgent records. If any are
  // found that are NOT the displayed swap, surface them as a danger notice so the user can resume
  // them. This covers the gap where multiple swaps have revealAttempt simultaneously.
  useEffect(() => {
    const account = wallet.account;
    if (account === undefined) return;
    const opts = { network: config.network, l2Account: account };

    // In-memory contention store (not persisted; session-local is sufficient).
    const contentionMap = new Map<string, ContentionStats>();

    const monitor = createClaimMonitor({
      store: {
        loadAll: () => {
          try { return loadHistory(opts); } catch { return []; }
        },
        save: (r) => {
          saveToHistory(r);
          // If the updated record is the currently displayed one, refresh the UI.
          if (r.swapId === record?.swapId) persist(r);
        },
        loadContention: (id) => contentionMap.get(id),
        saveContention: (id, stats) => { contentionMap.set(id, stats); },
      },
      buildPorts: (rec) => buildPortsForRecord(rec, rec.revealAttempt !== undefined),
      onUpdate: (event) => {
        // Always keep history fresh with the latest record.
        saveToHistory(event.record);
        if (event.record.swapId === record?.swapId) persist(event.record);
      },
    });

    monitor.start();

    // Scan for urgent swaps that are NOT the currently displayed one.
    const updateOtherUrgent = () => {
      try {
        const all = loadHistory(opts);
        const others = all.filter(
          (r) => r.revealAttempt !== undefined &&
            !TERMINAL_STAGES.includes(r.stage) &&
            r.swapId !== record?.swapId,
        );
        setOtherUrgentSwaps(others);
      } catch {
        setOtherUrgentSwaps([]);
      }
    };
    updateOtherUrgent();

    return () => {
      monitor.stop();
    };
  // Re-run when wallet connects/disconnects or the displayed swap changes.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wallet.account, config.network, record?.swapId]);

  const wallets = useMemo(() => {
    const list = availableWallets(wallet.status === 'CONNECTED');
    return l1WalletPresent ? [...list, 'LOCAL_WALLETD_GRPC' as WalletKind] : list;
  }, [wallet.status, l1WalletPresent]);

  const plan = useMemo(() => planSigners(direction, wallets), [direction, wallets]);
  const gaps = useMemo(() => capabilityGaps(wallets), [wallets]);

  const importInvitation = useCallback(async () => {
    setError(undefined);
    setVerdict(undefined);
    setInvitation(undefined);
    let parsed: CrossLayerInvitation;
    try {
      parsed = parseCrossLayerInvitation(invitationText);
    } catch (e) {
      setError(normalizeError({ error: e }).message);
      return;
    }
    if (parsed.direction !== direction) {
      setError(`This invitation is for ${parsed.direction === 'L2_TO_L1' ? 'TARI → XTM' : 'XTM → TARI'}; you have the other direction selected.`);
      return;
    }
    setInvitation(parsed);

    // An invitation is untrusted input, so the maker's funded leg is read from chain and THAT is
    // what a verdict is formed against. Only one direction's maker leg lives on L2 and is
    // therefore readable here; the other needs a local wallet (escrowChainForOffer says which).
    const where = escrowChainForOffer(parsed.direction);
    if (!where.browserVerifiable) return;
    if (parsed.fundedLeg === undefined) return;
    const bridge = walletBridge();
    const deployed = activeDeployment(config.network);
    const account = wallet.account;
    if (bridge === undefined || deployed === undefined || account === undefined) {
      setError('Connect a wallet first: the maker\'s escrow is read through it, not from the invitation.');
      return;
    }
    const reader = bridge.substateReader('DISPLAY');
    const readRaw = reader.readRaw;
    if (readRaw === undefined) {
      setError('This wallet cannot serve raw substate reads, so the maker\'s escrow cannot be verified. Without that read there is no offer to act on.');
      return;
    }
    const read = (address: string): Promise<unknown> => readRaw.call(reader, address);
    try {
      const escrow = await decodeCrossLayerEscrow({ read }, parsed.fundedLeg);
      // The escrow must be an instance of a RECORDED template, or it is some other component
      // that merely decodes like one.
      if (!isTrustedCrossLayerTemplate(deployed, escrow.templateAddress)) {
        setError(`That escrow is template ${formatAddress(escrow.templateAddress)}, which is not a recorded Shadow Swap cross-layer template on this network generation.`);
        return;
      }
      // The taker's own key is CHAIN data: it comes from the account component's owner rule, not
      // from anything the wallet asserts. That is what makes "could you actually claim this?" a
      // checkable question rather than a hopeful one.
      const takerKey = accountOwnerPublicKey(await read(account));
      // Load existing swap IDs from history to block replay of an already-used invitation.
      let seenSwapIds: string[] = [];
      try {
        seenSwapIds = loadHistory({ network: config.network, l2Account: account }).map((r) => r.swapId);
      } catch {
        // history unavailable; replay check is best-effort
      }
      const next = verifyCrossLayerInvitation(parsed, escrowAsFundedLeg(escrow), {
        network: config.network,
        generation: deployed.generation,
        takerL2PublicKey: takerKey,
        seenSwapIds,
      });
      setVerdict(next);
      // Only a verified offer becomes a recoverable record. An unverified one is deliberately
      // left unpersisted: there is nothing to recover, and storing it would imply otherwise.
      if (next.actionable) {
        persist({
          swapId: parsed.swapId,
          direction: parsed.direction,
          network: config.network,
          stage: 'QUOTED',
          role: 'USER',
          l2Account: account,
          l1Address: '',
          counterpartyL2PublicKey: parsed.makerL2PublicKey,
          counterpartyL1Address: parsed.makerL1Address,
          hashLockHex: escrow.hashLockHex,
          l2ResourceAddress: escrow.resourceAddress,
          l2RawAmount: parsed.l2RawAmount,
          l1MicroAmount: parsed.l1MicroAmount,
          l2ExpiresAtEpoch: escrow.expiresAtEpoch,
          l1RefundHeight: parsed.l1RefundHeight,
          l2EscrowComponent: escrow.component,
          l2TemplateAddress: escrow.templateAddress,
          ownL2PublicKey: takerKey,
          // Persist the quote expiry so the guard works after a browser restart without
          // requiring the invitation to be re-imported.
          ...(next.quoteExpiresAtMs !== undefined ? { quoteExpiresAtMs: next.quoteExpiresAtMs } : {}),
          updatedAtUnixMs: Date.now(),
        });
      }
    } catch (e) {
      setError(`The maker's escrow could not be read: ${normalizeError({ error: e }).message}`);
    }
  }, [invitationText, direction, walletBridge, config.network, wallet.account, persist]);

  // The live chain position, with UNREAD values left undefined. A browser can read the L2 epoch
  // from the verified indexer, but no browser API exposes the Minotari L1 tip; substituting zero
  // for either would let a stale deadline look live (see `assessSwap`).
  const position = useMemo<ObservedChainPosition>(() => {
    const epoch = marketplaceCurrentEpoch();
    // The L1 tip only as the companion last read it, and only biased upward and while fresh.
    const tip = record === undefined ? undefined : conservativeL1TipEstimate(record, Date.now());
    return {
      ...(/^\d+$/.test(epoch) && epoch !== '0' ? { l2CurrentEpoch: Number(epoch) } : {}),
      ...(tip === undefined ? {} : { l1TipHeight: tip }),
    };
  }, [wallet.identityEpoch, record]);

  const assessment = useMemo<SwapAssessment | undefined>(
    () => (record === undefined ? undefined : assessSwap(record, position)),
    [record, position],
  );

  // ---- execution -------------------------------------------------------------------------
  const [busy, setBusy] = useState(false);
  const [execNotes, setExecNotes] = useState<readonly string[]>([]);
  const [sealedText, setSealedText] = useState('');
  const [passphrase, setPassphrase] = useState('');

  /**
   * Build executor ports for a specific record. Separated from the current-record closure so the
   * claim monitor can build ports for ANY history record, not just the displayed one.
   */
  const buildPortsForRecord = useCallback(async (
    rec: CrossLayerSwapRecord,
    forClaim: boolean,
  ): Promise<ExecutorPorts | undefined> => {
    const bridge = walletBridge();
    const account = wallet.account;
    if (bridge === undefined || account === undefined) return undefined;
    const reader = bridge.substateReader('EXECUTION');
    const readRaw = reader.readRaw;
    if (readRaw === undefined) return undefined;
    const read = (id: string): Promise<unknown> => readRaw.call(reader, id);
    const provider = bridge.providerObject() as TariProvider;
    const ownKey = accountOwnerPublicKey(await read(account));
    const chain = createWebL2ChainPort({
      provider,
      readRaw: read,
      currentEpoch: () => position.l2CurrentEpoch,
      templateHex: rec.l2TemplateAddress,
    });
    const chainWithCreated = { ...chain, escrowCreatedBy: async (tx: string) => (rec.l2TemplateAddress === undefined ? undefined : (await bridge.createdComponents(tx, rec.l2TemplateAddress))?.[0]) };
    const custody = forClaim && sealedText.trim() !== '' ? sealedSecretCustody(parseSealedSecret(sealedText), passphrase) : undefined;
    return {
      l2Chain: chainWithCreated,
      l2Wallet: createWebL2WalletPort(provider, wallet, account),
      ...(custody === undefined ? {} : { custody }),
      store: { save: async (r) => { persist(r); saveToHistory(r); } },
      l2Account: account,
      l2PublicKeyHex: ownKey,
      l1FeePerGramRaw: L1_FEE_PER_GRAM_RAW,
      l1TipEstimate: (r) => conservativeL1TipEstimate(r, Date.now()),
    };
  }, [walletBridge, wallet, position.l2CurrentEpoch, sealedText, passphrase, persist]);

  /** Ports for the currently displayed record. Undefined when nothing can be read. */
  const buildPorts = useCallback(async (forClaim: boolean): Promise<ExecutorPorts | undefined> => {
    if (record === undefined) return undefined;
    return buildPortsForRecord(record, forClaim);
  }, [record, buildPortsForRecord]);

  const refreshNow = useCallback(async () => {
    if (record === undefined) return;
    setBusy(true);
    setExecNotes([]);
    try {
      const ports = await buildPorts(false);
      if (ports === undefined) {
        setExecNotes(['Connect a wallet that can serve raw substate reads; the trade is refreshed from chain through it.']);
        return;
      }
      const result = await refreshSwap(record, ports);
      persist(result.record);
      setExecNotes(result.notes.length === 0 ? ['Chain state agrees with this record.'] : result.notes);
    } catch (e) {
      setExecNotes([normalizeError({ error: e }).message]);
    } finally {
      setBusy(false);
    }
  }, [record, buildPorts, persist]);

  const runAction = useCallback(async (action: ExecutableAction) => {
    if (record === undefined) return;
    setBusy(true);
    setExecNotes([]);
    try {
      // Pre-submission guard: refuse FUND steps if the quote has expired, the account has
      // changed, or the network has changed. CLAIM and REFUND are not gated — they are
      // recoveries and must remain available as long as the escrow exists.
      if (action === 'FUND_L1' || action === 'FUND_L2') {
        // quoteExpiresAtMs: prefer the in-session verdict (freshest), fall back to the value
        // stored in the record (survives browser restart). Both come from the maker's offer.
        const quoteExpiresAtMs = verdict?.quoteExpiresAtMs ?? record.quoteExpiresAtMs;
        const guardResult = runPreSubmissionChecks([
          checkAccountIdentity(record.l2Account, wallet.account),
          checkNetworkIdentity(record.network, config.network),
          ...(quoteExpiresAtMs !== undefined ? [checkQuoteExpiry(quoteExpiresAtMs)] : []),
        ]);
        if (!guardResult.ok) {
          setExecNotes([`Pre-submission check failed: ${guardResult.reason ?? 'unknown'}`]);
          setBusy(false);
          return;
        }
      }
      const ports = await buildPorts(action === 'CLAIM_L2');
      if (ports === undefined) {
        setExecNotes(['Connect a wallet first: every L2 step is signed in your wallet.']);
        return;
      }
      const result = await executeAction(record, action, ports);
      persist(result.record);
      if (result.executed) {
        setExecNotes([
          ...result.review,
          result.awaitingApproval !== undefined
            ? `Waiting for your approval in the wallet (request ${result.awaitingApproval}). Click again after approving; the same request is resumed, never re-created.`
            : `Submitted: ${result.transactionId ?? ''}. The trade advances only when chain state confirms it.`,
        ]);
      } else {
        setExecNotes([result.reason]);
      }
    } catch (e) {
      setExecNotes([normalizeError({ error: e }).message]);
    } finally {
      setBusy(false);
    }
  }, [record, buildPorts, persist]);

  // The escrow's CURRENT state is public chain data. The companion needs it to complete an L1
  // claim, so it is exported exactly as the wallet read it; the companion decodes and verifies it.
  const exportEscrowState = useCallback(async () => {
    if (record?.l2EscrowComponent === undefined) return;
    const bridge = walletBridge();
    const reader = bridge?.substateReader('EXECUTION');
    const readRaw = reader?.readRaw;
    if (reader === undefined || readRaw === undefined) {
      setExecNotes(['Connect a wallet that can serve raw substate reads; the escrow is read through it.']);
      return;
    }
    try {
      const captured = await captureEscrowState((id) => readRaw.call(reader, id), record.l2EscrowComponent);
      const blob = new Blob([JSON.stringify(captured)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `escrow-${record.swapId}.json`;
      a.click();
      URL.revokeObjectURL(url);
    } catch (e) {
      setExecNotes([normalizeError({ error: e }).message]);
    }
  }, [record, walletBridge]);

  const exportRecord = useCallback(() => {
    if (record === undefined) return;
    const blob = new Blob([serializeSwap(record)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `shadowswap-${record.swapId}.json`;
    a.click();
    URL.revokeObjectURL(url);
  }, [record]);

  // An import MERGES the companion's L1 observations onto the trade this app already has. It can
  // never start a trade, change its terms, or move the L2 side (see `mergeCompanionRecord`).
  const importRecord = useCallback((text: string) => {
    const account = wallet.account;
    if (account === undefined) return;
    const restored = restoreSwap(text, { network: config.network, l2Account: account });
    if (restored === undefined) {
      setExecNotes(['That file is not a record of a trade by this account on this network; nothing was imported.']);
      return;
    }
    const merge = mergeCompanionRecord(record, restored);
    if (!merge.ok) {
      setExecNotes([merge.reason]);
      return;
    }
    persist(merge.record);
    setExecNotes([`Imported from the companion: ${merge.adopted.join('; ')}.`]);
  }, [wallet.account, config.network, persist, record]);

  return (
    <div className="page-stack">
      <Card>
        <CardHeader title="Cross-layer market" />
        <Notice tone="warn" title="This is an exchange, not a swap in one transaction">
          You and a counterparty each fund an escrow on a different chain. Settlement takes four
          transactions across two chains, and both amounts, both accounts and the timing are
          public on both chains. If your counterparty does not complete, you recover your own
          escrow only <strong>after its deadline</strong> — never before. This is not the official
          burn-and-claim conversion, which is one-way and irreversible and lives on its own page.
        </Notice>

        {!availability.available && (
          <Notice tone={availability.kind === 'INCOMPATIBLE_GENERATION' ? 'danger' : 'warn'} title={availability.kind === 'INCOMPATIBLE_GENERATION' ? 'Not available on this network' : 'Not available yet'}>
            {availability.reason}
          </Notice>
        )}

        <div className="form-grid">
          <label className="field">
            <span className="field-label">Direction</span>
            <select className="input" value={direction} onChange={(e) => setDirection(e.target.value as SwapDirection)} aria-label="Exchange direction">
              <option value="L2_TO_L1">TARI → XTM (leave L2)</option>
              <option value="L1_TO_L2">XTM → TARI (enter L2)</option>
            </select>
          </label>
          <label className="field">
            <span className="field-label">Local Minotari wallet</span>
            <select className="input" value={l1WalletPresent ? 'yes' : 'no'} onChange={(e) => setL1WalletPresent(e.target.value === 'yes')} aria-label="Local L1 wallet available">
              <option value="no">Not connected</option>
              <option value="yes">Connected over local gRPC</option>
            </select>
          </label>
        </div>

        <h3>Required wallet permissions</h3>
        {plan.ok ? (
          <>
            <DataRow label="Signer plan" value={plan.summary} />
            {plan.needsLocalWallet && (
              <Notice tone="info" title="A browser alone cannot finish this trade">
                The Minotari L1 legs are signed by your own wallet over local gRPC. No browser
                wallet can build an L1 hash-time-locked output: that needs a TariScript, which no
                dApp API expresses. Your L2 legs are signed in the browser as usual.
              </Notice>
            )}
          </>
        ) : (
          <Notice tone="warn" title="This route cannot be completed with the wallets available">
            {plan.reason}
          </Notice>
        )}
        {gaps.length > 0 && (
          <DataRow label="Operations nothing available can sign" value={gaps.join(', ')} tone="warn" />
        )}
        <h3>Leg readiness (from your connected wallet)</h3>
        <DataRow
          label="L2 wallet-native HTLC (script-path)"
          value={
            wallet.capabilities === undefined
              ? 'Unknown — connect a wallet to read its real capabilities.'
              : wallet.capabilities.l2HtlcFund && wallet.capabilities.l2HtlcClaim
                ? 'Advertised by your wallet (fund + claim).'
                : wallet.capabilities.l2HtlcFund
                  ? 'Fund advertised; claim not advertised — the leg cannot be armed by this wallet.'
                  : 'Not advertised by your wallet. The L2 leg cannot sign.'
          }
          tone={wallet.capabilities === undefined || !(wallet.capabilities.l2HtlcFund && wallet.capabilities.l2HtlcClaim) ? 'warn' : undefined}
        />
        <DataRow
          label="L1 Minotari HTLC (browser)"
          value="Blocked upstream: no browser wallet exposes L1 hash-time-lock signing. The L1 leg needs the local companion or an upstream wallet method."
          tone="warn"
        />
      </Card>

      <Card>
        <CardHeader title="Import a maker offer" />
        <Notice tone="info" title="An advertised price is not available liquidity">
          An invitation is whatever its sender chose to write. Shadow Swap reads the maker&apos;s
          escrow from chain and shows you <strong>the chain&apos;s</strong> terms, never the
          invitation&apos;s. An offer with no funded escrow is never offered as tradeable.
        </Notice>
        <label className="field">
          <span className="field-label">Invitation text</span>
          <textarea
            className="input"
            rows={4}
            maxLength={CROSS_LAYER_INVITATION_MAX_CHARS}
            value={invitationText}
            onChange={(e) => setInvitationText(e.target.value)}
            placeholder="shadowswap-xlayer:v1:…"
            aria-label="Cross-layer invitation"
          />
        </label>
        <button type="button" className="btn btn--primary" onClick={() => void importInvitation()} disabled={invitationText.trim().length === 0}>
          Check this offer
        </button>
        {error !== undefined && <Notice tone="danger" title="Cannot use this invitation">{error}</Notice>}

        {invitation !== undefined && (
          <>
            <h3>Offer terms, as written by the maker</h3>
            <DataRow label="Swap id" value={invitation.swapId} />
            <DataRow label="Direction" value={invitation.direction === 'L2_TO_L1' ? 'TARI → XTM' : 'XTM → TARI'} />
            <DataRow label="You pay" value={invitation.direction === 'L2_TO_L1' ? `${invitation.l2RawAmount} (raw L2 TARI)` : `${invitation.l1MicroAmount} µXTM`} />
            <DataRow label="You receive" value={invitation.direction === 'L2_TO_L1' ? `${invitation.l1MicroAmount} µXTM` : `${invitation.l2RawAmount} (raw L2 TARI)`} />
            <DataRow label="Trade size" value={`${invitation.minFillRaw} – ${invitation.maxFillRaw}`} />
            <DataRow label="L2 deadline" value={`epoch ${invitation.l2ExpiresAtEpoch}`} />
            <DataRow label="L1 refund height" value={String(invitation.l1RefundHeight)} />
            <DataRow label="Maker (L2)" value={formatAddress(invitation.makerL2PublicKey)} />
            <DataRow label="Maker (L1)" value={formatAddress(invitation.makerL1Address)} />
            <DataRow
              label="Funded escrow"
              value={invitation.fundedLeg === undefined ? 'none — indicative only' : formatAddress(invitation.fundedLeg)}
              tone={invitation.fundedLeg === undefined ? 'warn' : undefined}
            />
            <DataRow label="Signed by maker" value={invitation.signature === undefined ? 'no' : 'yes'} tone={invitation.signature === undefined ? 'warn' : undefined} />
            {verdict === undefined ? (
              <Notice tone="warn" title="Not verified against chain — no quote is offered">
                These are the maker&apos;s own words, and an invitation is whatever its sender
                chose to write. {escrowChainForOffer(invitation.direction).reason}
              </Notice>
            ) : verdict.actionable ? (
              <>
                <Notice tone="info" title="Verified against chain">{describeVerdict(verdict)}</Notice>
                {verdict.quoteExpiresAtMs !== undefined && (
                  <QuoteExpiryCountdown expiresAtMs={verdict.quoteExpiresAtMs} />
                )}
              </>
            ) : (
              <Notice tone="danger" title="This offer does not match chain state">
                {[...verdict.mismatches, ...verdict.blockers].join(' ')}
              </Notice>
            )}
          </>
        )}
      </Card>

      {otherUrgentSwaps.length > 0 && (
        <Notice tone="danger" title={`${otherUrgentSwaps.length} other swap(s) have an in-flight claim`}>
          The secret for {otherUrgentSwaps.length === 1 ? 'this swap' : 'these swaps'} has been
          disclosed and must keep being claimed until the escrow settles. It is being monitored
          in the background but you should resume it in the swap history panel to act on it
          directly.{' '}
          {otherUrgentSwaps.map((s) => (
            <span key={s.swapId} style={{ display: 'block', fontFamily: 'monospace', fontSize: 'var(--text-xs)' }}>
              {s.swapId} — {s.stage}
            </span>
          ))}
        </Notice>
      )}

      <Card>
        <CardHeader title="Settlement progress" />
        {record === undefined ? (
          <Notice tone="info" title="No exchange in progress">
            A trade in progress is recovered here after a reload. Only non-secret identifiers are
            stored: a hash lock, amounts, deadlines and chain references. The secret that opens
            an escrow is never written to this browser &mdash; it stays with the wallet that
            produced it.
          </Notice>
        ) : (
          <>
            <TransactionState {...swapStageVisual(record.stage, assessment)} />
            <DataRow label="Swap id" value={record.swapId} />
            <DataRow label="Stage" value={describeStage(record)} />
            {assessment !== undefined && (
              <DataRow
                label="Next action"
                value={assessment.action === 'NEEDS_CHAIN_READ' ? `Chain read needed: ${assessment.reason}` : `${assessment.action}: ${assessment.reason}`}
                tone={assessment.action === 'NEEDS_CHAIN_READ' || assessment.action === 'RESOLVE_UNKNOWN' ? 'warn' : undefined}
              />
            )}
            <DataRow label="Current L2 epoch" value={position.l2CurrentEpoch === undefined ? 'not read — connect to a verified indexer' : String(position.l2CurrentEpoch)} tone={position.l2CurrentEpoch === undefined ? 'warn' : undefined} />
            <DataRow
              label="L1 amount proof"
              value={
                record.l1AmountProof === undefined
                  ? 'none \u2014 an L1 amount is a commitment, and this browser cannot read Minotari. Run the companion\u2019s status and import the record it writes.'
                  : `${record.l1AmountProof.basis === 'MINIMUM_VALUE_PROMISE' ? 'minimum value promise' : 'commitment opening'}: at least ${record.l1AmountProof.atLeastMicro} \u00b5XTM against ${record.l1AmountProof.agreedMicro} agreed`
              }
              tone={record.l1AmountProof === undefined ? 'warn' : undefined}
            />
            <DataRow
              label="Current L1 height"
              value={
                position.l1TipHeight === undefined
                  ? 'not readable in a browser — refresh it with the L1 companion (status) and import the record'
                  : `≈ ${position.l1TipHeight} (upward estimate from the companion's read of ${record.l1TipObservation?.height ?? '—'})`
              }
              tone="warn"
            />
            {assessment?.recovery !== undefined && (
              <DataRow
                label="Your refund path"
                value={`${assessment.recovery.leg} escrow, refundable from ${assessment.recovery.opensAt.unit === 'L1_HEIGHT' ? `L1 height ${assessment.recovery.opensAt.value}` : `L2 epoch ${assessment.recovery.opensAt.value}`}${assessment.recovery.openNow === true ? ' — open now' : assessment.recovery.openNow === false ? ' — not yet' : ''}.`}
              />
            )}
            {(assessment?.warnings ?? []).map((w) => (
              <Notice key={w} tone="danger" title="Chain reorganisation">{w}</Notice>
            ))}
            {(record.l1FundingTxId !== undefined || record.l2FundingTxId !== undefined || record.l2ClaimTxId !== undefined) && (
              <>
                <h3>Transaction IDs</h3>
                {record.l1FundingTxId !== undefined && <DataRow label="L1 funding" value={record.l1FundingTxId} />}
                {record.l2FundingTxId !== undefined && <DataRow label="L2 funding" value={record.l2FundingTxId} />}
                {record.l2ClaimTxId !== undefined && <DataRow label="L2 claim" value={record.l2ClaimTxId} />}
                <p className="hint" style={{ fontSize: 'var(--text-xs)', color: 'var(--color-text-muted)' }}>
                  Copy a transaction ID and paste it into the Ootle (L2) or Minotari (L1) explorer for your network.
                  No explorer URL template is built into this app.
                </p>
              </>
            )}
            <h3>Act on this trade</h3>
            <div className="row" style={{ gap: 'var(--s-2)', flexWrap: 'wrap' }}>
              <button type="button" className="btn btn--sm" onClick={() => void refreshNow()} disabled={busy}>
                Refresh from chain
              </button>
              {assessment !== undefined && EXECUTABLE.includes(assessment.action as ExecutableAction) && !L1_ACTIONS.includes(assessment.action as ExecutableAction) && (
                <button type="button" className="btn btn--primary btn--sm" onClick={() => void runAction(assessment.action as ExecutableAction)} disabled={busy || (assessment.action === 'CLAIM_L2' && (sealedText.trim() === '' || passphrase.length < 12))}>
                  {busy ? 'Working…' : assessment.action === 'FUND_L2' ? 'Fund your L2 escrow' : assessment.action === 'CLAIM_L2' ? 'Claim L2 (reveals your secret)' : 'Refund your L2 escrow'}
                </button>
              )}
              <button type="button" className="btn btn--sm" onClick={exportRecord}>
                Export record for the L1 companion
              </button>
              <label className="btn btn--sm" style={{ cursor: 'pointer' }}>
                Import companion record
                <input type="file" accept="application/json" hidden onChange={(e) => { const f = e.target.files?.[0]; if (f !== undefined) void f.text().then(importRecord); }} />
              </label>
            </div>
            {assessment?.action === 'CLAIM_L2' && (
              <div className="form-grid">
                <label className="field">
                  <span className="field-label">Sealed secret (exported by the L1 companion)</span>
                  <textarea className="input" rows={3} value={sealedText} onChange={(e) => setSealedText(e.target.value)} aria-label="Sealed secret" placeholder='{"v":1,"kdf":"PBKDF2-SHA256",…}' />
                </label>
                <label className="field">
                  <span className="field-label">Passphrase</span>
                  <input className="input" type="password" autoComplete="off" value={passphrase} onChange={(e) => setPassphrase(e.target.value)} aria-label="Sealed secret passphrase" />
                </label>
                <p className="hint">The secret is decrypted only for this claim, checked against the hash lock, and never stored in this browser.</p>
              </div>
            )}
            {assessment !== undefined && L1_ACTIONS.includes(assessment.action as ExecutableAction) && (
              <Notice tone="info" title="This step is signed by your Minotari L1 wallet">
                No browser wallet can sign an L1 hash-time-locked output today. Export this record and run:{' '}
                <code className="mono">{companionCommandFor(assessment.action as 'FUND_L1' | 'CLAIM_L1' | 'REFUND_L1', record)}</code>
                {' '}then import the record it writes back.
                {assessment.action === 'CLAIM_L1' && (
                  <span style={{ display: 'block', marginTop: 'var(--s-2)' }}>
                    <button type="button" className="btn btn--sm" onClick={() => void exportEscrowState()}>
                      Export escrow state for the companion (public chain data)
                    </button>
                  </span>
                )}
              </Notice>
            )}
            {execNotes.length > 0 && (
              <Notice tone="info" title="Result">
                <ul style={{ margin: 0, paddingLeft: '1.1em' }}>
                  {execNotes.map((n) => (
                    <li key={n}>{n}</li>
                  ))}
                </ul>
              </Notice>
            )}
            <DataRow label="Stages" value={SWAP_STAGES.join(' → ')} />
            {record.stage === 'UNKNOWN' && (
              <Notice tone="warn" title="A submission's outcome is unknown">
                This is recorded as UNKNOWN, not failed, because it may have committed. Read the
                chain for this escrow before retrying: a retry could fund or claim a second time.
              </Notice>
            )}
          </>
        )}
      </Card>
    </div>
  );
}

function describeStage(record: CrossLayerSwapRecord): string {
  const where = record.direction === 'L2_TO_L1' ? 'L2 TARI for L1 XTM' : 'L1 XTM for L2 TARI';
  return `${where}, stage ${record.stage}.`;
}

function describeVerdict(verdict: CrossLayerVerdict): string {
  const chain: FundedLegState = verdict.chain;
  return `The maker's ${chain.chain} escrow holds ${chain.amountRaw} against hash ${formatAddress(chain.hashLockHex)}. ${verdict.warnings.join(' ')}`;
}
