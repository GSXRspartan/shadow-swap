// Single authority for "may this process write to this network?" (bridge and Esmeralda agent).
//
// Two independent requirements, both mandatory on any non-isolated network:
//   1. PROTOCOL COMPATIBILITY: facts about the network and wallet recorded below, changed only by a reviewed
//      code change. P1 = the network enforces stealth input lock admission; P2 = a Minotari wallet release that
//      promises the HTLC amount is recorded and is the one in use.
//   2. OPERATOR CONSENT: REAL_CROSSCHAIN_SUBMIT_ENV is exactly "1".
// Consent is never an input to the compatibility result, so it cannot make an incompatible network compatible.
// Anything not recorded here (unknown network, mistyped name, unrecorded wallet version) is refused.
// Mainnet is refused outright. Public networks stay unqualified until their record below is changed by review,
// in step with apps/web/src/services/protocolDeployment.ts (checked by test/network-gate.unit.mjs).

export const OPERATOR_CONSENT_ENV = 'REAL_CROSSCHAIN_SUBMIT_ENV';

const deepFreeze = (o) => {
  for (const v of Object.values(o)) if (v && typeof v === 'object') deepFreeze(v);
  return Object.freeze(o);
};

const ISOLATED = { isolated: true };
const PUBLIC_UNQUALIFIED = { isolated: false, stealthInputLockAdmission: false, amountPromisingWalletVersions: [] };

export const NETWORK_COMPATIBILITY = deepFreeze({
  localtest: { ...ISOLATED },
  localnet: { ...ISOLATED },
  esmeralda: { ...PUBLIC_UNQUALIFIED, amountPromisingWalletVersions: [] },
  nextnet: { ...PUBLIC_UNQUALIFIED, amountPromisingWalletVersions: [] },
  stagenet: { ...PUBLIC_UNQUALIFIED, amountPromisingWalletVersions: [] },
});

const blocker = (code, reason) => ({ code, reason });

/** Operator consent only. Strict: "0", "false", "true", " 1" and the empty string all mean no. */
export function hasOperatorConsent(env) {
  return env?.[OPERATOR_CONSENT_ENV] === '1';
}

/**
 * Build a gate over a compatibility table. The shipped gate uses the frozen table above; tests build hypothetical
 * ones to exercise paths that no real network can reach yet. Nothing here reads configuration.
 */
export function createNetworkGate(table) {
  /**
   * Protocol compatibility of a network, independent of any operator setting.
   * `walletVersions` (optional): when given, every listed Minotari wallet version must be a recorded
   * amount-promising release; an empty array is "nothing verified" and is refused on public networks.
   */
  function assessProtocolCompatibility(network, { walletVersions } = {}) {
    if (typeof network !== 'string') {
      return { compatible: false, isolated: false, blockers: [blocker('UNKNOWN_NETWORK', 'no network was specified')] };
    }
    if (/mainnet/i.test(network)) {
      return { compatible: false, isolated: false, blockers: [blocker('MAINNET_REFUSED', 'mainnet is refused by this build; no setting lifts it')] };
    }
    if (!Object.hasOwn(table, network)) {
      return { compatible: false, isolated: false, blockers: [blocker('UNKNOWN_NETWORK', `"${network}" has no recorded compatibility; refused`)] };
    }
    const rec = table[network];
    if (rec.isolated === true) return { compatible: true, isolated: true, blockers: [] };

    const blockers = [];
    if (rec.stealthInputLockAdmission !== true) {
      blockers.push(blocker('CONSENSUS_UNSAFE', `${network} does not enforce stealth input lock admission (P1); a counterparty could hold the escrow against the honest claim`));
    }
    const recorded = Array.isArray(rec.amountPromisingWalletVersions) ? rec.amountPromisingWalletVersions : [];
    if (recorded.length === 0) {
      blockers.push(blocker('WALLET_AMOUNT_PROMISE_UNAVAILABLE', 'no Minotari wallet release that promises the HTLC amount (P2) is recorded'));
    } else if (Array.isArray(walletVersions)) {
      const bad = walletVersions.filter((v) => typeof v !== 'string' || !recorded.includes(v));
      if (walletVersions.length === 0 || bad.length > 0) {
        blockers.push(blocker('WALLET_VERSION_UNVERIFIED', `wallet version(s) ${JSON.stringify(walletVersions)} are not recorded amount-promising releases`));
      }
    }
    return { compatible: blockers.length === 0, isolated: false, blockers };
  }

  /**
   * May this process submit transactions to `network`? allowed === compatible AND consent (consent is not
   * required on isolated networks). Public networks also require a verified wallet version (`walletVersions`).
   */
  function authorizeNetworkWrites({ network, env, walletVersions } = {}) {
    const c = assessProtocolCompatibility(network, { walletVersions });
    const blockers = [...c.blockers];
    if (!c.isolated && blockers.length === 0 && walletVersions === undefined) {
      blockers.push(blocker('WALLET_VERSION_UNVERIFIED', 'the wallet version was not checked against the recorded amount-promising releases'));
    }
    const compatible = blockers.length === 0;
    const consent = hasOperatorConsent(env);
    if (compatible && !c.isolated && !consent) {
      blockers.push(blocker('OPERATOR_CONSENT_REQUIRED', `set ${OPERATOR_CONSENT_ENV}=1 to authorize submissions on ${network}`));
    }
    return { allowed: blockers.length === 0, compatible, consent, isolated: c.isolated, blockers };
  }

  return { assessProtocolCompatibility, authorizeNetworkWrites };
}

export const { assessProtocolCompatibility, authorizeNetworkWrites } = createNetworkGate(NETWORK_COMPATIBILITY);

/**
 * authorizeNetworkWrites, plus one live read: when the only thing missing is the wallet version, ask the wallet
 * (`probeVersion`) and decide again. An unreadable wallet leaves the version unverified, which refuses.
 * `authorize` exists so tests can substitute the decision for a fake wallet; production callers never pass it.
 */
export async function authorizeWithWalletProbe({ network, env, probeVersion, authorize = authorizeNetworkWrites }) {
  let r = authorize({ network, env });
  if (r.blockers.length > 0 && r.blockers.every((b) => b.code === 'WALLET_VERSION_UNVERIFIED')) {
    let walletVersions = [];
    try { walletVersions = [await probeVersion()]; } catch { /* unreadable wallet: stays unverified */ }
    r = authorize({ network, env, walletVersions });
  }
  return r;
}
