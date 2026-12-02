# Atomicity design decision: A (current), B (two-phase reservation), C (RFC-0310 adaptor)

> **Update, 2026-12-01 — superseded by [`SUBMARINE_SWAP_PROTOCOL.md`](SUBMARINE_SWAP_PROTOCOL.md).** The settlement
> design moved to a stealth TARI escrow (`KeyAndScript` with an unspendable key) and two profiles: the stock Minotari
> SHA-256 HTLC, and RFC-0310's adaptor construction without its lapse path. Both depend on one consensus property,
> *stealth input lock admission*, now implemented and measured against upstream's code (privately, not submitted).
> Live trading remains disabled. **Correction to §2 below:** the "resource read/write" measurement used a generic
> substate standing in for the TARI resource; since v0.57.0 consensus read-locks the stealth TARI resource whatever is
> declared, so it is not a contention point for a TARI escrow on v0.57+ (it still is on v0.50.1 and for writable
> resources). The contention point that remains is the escrow output itself.

**Decision: keep live cross-layer trading disabled.** No design available today gives a defensible
noncustodial two-way XTM/TARI exchange. The reason is measured, not argued: a counterparty can
**deterministically abort the L2 claim** with a cheap transaction it is fully authorised to send,
and it already knows the one piece of information needed to do it, because Shadow Swap's own
invitation exchanges it.

Nothing was published, no funds moved, mainnet untouched. No upstream contact.

| | A — current SHA-HTLC | B — + two-phase reservation | C — RFC-0310 adaptor |
|---|---|---|---|
| Built? | published candidate, h01–h13 | **built here**, 7/7 engine tests, unpublished | primitives only; no swap protocol |
| Adversary can end with both assets | **yes, cheaply and repeatably** | **yes**, but only by paying for a whole bounded window | **yes**, by the same contention |
| Verdict | not deployable | real gain, insufficient alone | not available, and not a cure |

---

## 0. A correction I owe from round 5

Round 5 said "upstream has no adaptor support at all", from `grep -rn adaptor` over
`base_layer` and `applications` of **tari**. That grep was over the wrong repository. The correct
statement:

| | Adaptor signatures |
|---|---|
| **Minotari (`tari`)** | none — the round-5 grep was accurate for this repo, and it is still true |
| **Ootle (`tari-ootle`)** | **implemented and maintained** |

Verified at tari-ootle v0.57.0 (`015986c1`):

| What | Where | Lines |
|---|---|---|
| Schnorr adaptor pre-sign / verify / complete / **extract** over Ristretto | `crates/wallet/crypto/src/adaptor.rs` | 196 |
| Pre-sign / complete on a transaction authorization | `crates/wallet/ootle-rs/src/transaction/adaptor.rs` | 67 |
| A worked 2-of-2 adaptor claim on localnet | `crates/wallet/ootle-rs/examples/adaptor_claim.rs` | 244 |

History: introduced 2026-07-01 in **#2297** *"feat(ootle-rs): schnorr adaptor signatures for
scriptless-script atomic swaps"*, then carried through three refactors — `ccd5bd2a4` (sr25519
transaction signatures, 2026-10-29), `7f812ecce` (`#[must_use]`, 2026-11-09), `61cfe84b9`
(authorizations bound to the authorizer set, 2026-11-18). It is live code, not a stale branch.

RFC-0310 (`tari-project/rfcs` @ `96a1413`) says so itself and is appropriately modest: *"This RFC is
a **proposal**. The cryptographic primitives both halves need are implemented and exercised
end-to-end on a local network, but no Minotari–Tari swap protocol is implemented."*

So the round-5 conclusion ("reject adaptor signatures") was reached partly on a wrong premise and is
re-derived below from the right one. The conclusion does not change, but the reason does.

---

## 1. RFC-0310 versus the current SHA-HTLC: ordering and extraction

### Ordering is the real difference, not the signature scheme

| | Shadow Swap today (A) | RFC-0310 (C) |
|---|---|---|
| Who holds the secret | the **L1 funder** (Minotari's wallet generates the preimage) | **Bob**, the Tari seller, samples $t$ |
| The revealing transaction | the L1 funder claims **L2** | Bob claims **L1** (*"Doing so publishes the swap secret $t$"*) |
| Which chain is it on | **Ootle** — where a third party can contend for a substate | **Minotari** — a UTXO PoW chain with no lock-conflict concept |
| The second claim | the counterparty claims L1, **unblockable** | Alice claims L2, **contendable** |

RFC-0310 puts the *revealing* transaction on the chain nobody can interfere with. That is a genuine
structural improvement over A, and it is the single most valuable idea in the RFC for this problem.

### But adaptor signatures do not remove pre-confirmation disclosure

The brief warned against assuming they do, and the warning is correct. `adaptor.rs` ships
`extract`:

> *"Recovers the adaptor secret `t` from a pre-signature and its completed signature: `t = s − ŝ`."*

Whoever holds the pre-signature $\hat{s}$ — Bob, who made it — recovers $t$ from the **completed
signature**, which travels in Alice's transaction body, which is gossiped before it commits. So an
adaptor claim leaks exactly as a hashlock claim does; it moves the secret from an *argument* to a
*signature*, not to after finality.

Adaptor swaps are safe on Bitcoin-like chains because a valid, adequately-fee'd transaction there
**cannot be aborted by a third party**. That unblockability is the property doing the work. Ootle
does not have it, for a UTXO/stealth output either: `SubstateId::Utxo` is neither virtual nor
output-only, so it is a **declarable input** like any component, and the same contention applies.

### Therefore

In RFC-0310, $t$ is already public on L1 when Alice claims on Ootle, so her claim leaks nothing new
— the disclosure problem genuinely goes away. What does **not** go away is that her claim is
contendable while Bob's Tari has a timelocked refund leaf. Bob can take the Minotari, deny Alice's
Ootle claim to the refund epoch, refund his Tari, and hold both. The loss survives the redesign.

RFC-0310's own open questions say as much in different words: #1 requires `height_1`, `height_2` and
$e_\text{refund}$ to be constrained *"so that no two escape paths are simultaneously live"*, #2 asks
how Alice should judge Ootle finality, and #5 notes there is **no security proof** yet.

---

## 2. The measurement that decides this

`tools/contention-measurement/` — upstream's own in-process multi-validator consensus harness
(real validators, committees and HotStuff rounds; no network, no public traffic, no value).
Measured on tari-ootle v0.57.0:

| The griefing transaction declares | The honest claim |
|---|---|
| the escrow only | **Commit** |
| the escrow + 4 other substates in the claimant's committee | **Commit** |
| the escrow **+ the claim's own other input** | **Abort(ForeignPledgeInputConflict)** |
| the same, against a refund | **Abort(ForeignPledgeInputConflict)** |

Three things follow.

**It is reachable and cheap.** An input's lock type comes from the sender's own declaration
(`InputDeclaration.is_write`, write by default), the declaration is an explicit *upper bound* — so
declaring a write and only reading is legal — and ingress validates only that the substate *kind* is
declarable, never authority. The cheapest griefing transaction reads `terms()`
(`AccessRule::AllowAll`) while declaring a write.

**The attacker already has what it needs.** The abort requires naming the claim's *other* input —
the claimant's L2 account. Shadow Swap exchanges that in the invitation (`l2Account`), so the
counterparty knows it before any claim is attempted, and can pre-position. This is why the attack is
deterministic rather than a race.

**It cannot force a refund, only deny one** — which is what makes B's reservation worth anything.

### The encouraging result, now measured — and withdrawn

Round 6 noted one hopeful direction. Blanketing the claimant's committee with unrelated inputs does
**not** deadlock a claim: the cross-committee deadlock needs the *same pair* pledged by two
committees. So the hope was that a claim depositing into, and paying its fee from, a **freshly
derived account the counterparty has never seen** would share only the escrow, and commit — a cheap
client-side mitigation needing no template and no upstream change. Round 6 was explicit that this was
**a hypothesis, not a result**, because the claim must also touch the shared *resource* substate,
and a cross-committee read/write conflict on it had not been measured.

Round 7 measured it, in the same harness, and the hypothesis does not hold:

| The honest claim reads the resource; the griefing transaction… | The honest claim |
|---|---|
| reads the same resource | **Commit** |
| **write-declares** the same resource | **Abort(ForeignPledgeInputConflict)** |
| (a bystander that only reads the resource, vs. a resource write-declaration) | **Abort** |

Because every TARI transaction touches that one resource substate, and an input's declared lock type
is the sender's own upper-bound choice, any party may write-declare the resource and abort
concurrent *readers* of it — the honest claim among them — regardless of how fresh or unguessable the
claim's other inputs are. Input unpredictability therefore does **not** supply the required property.
The deposit-into-a-fresh-account idea remains worth doing (it removes the cheaper account-level
deadlock), but it is a hardening step, not a guarantee.

### Both supported Ootle versions, and scope beyond this app

The brief asked whether the finding is specific to one Ootle version and whether it affects other
Ootle apps. Both questions were answered in the harness:

- **v0.57.0 (`015986c1`) and v0.50.1 (`0b3f364`) behave identically** on the conflict matrix and
  under sustained single-holder contention. The behaviour is a property of the locking rules
  (sender-declared lock type; lock ordering by transaction id; cross-committee mirrored-pledge
  abort), which are present in both. It is **not a v0.57 regression**.
- The resource read/write result is **not swap-specific**: it applies to any Ootle transaction that
  reads a resource another party chooses to write-declare. This is an availability property of the
  platform, which is why the fix belongs upstream and the responsible-disclosure handling is private.

Measurement scope, unchanged from the brief's constraints: upstream's own in-process multi-validator
harness only — real validators, committees and HotStuff rounds against RocksDB, **no network, no
public Esmeralda traffic, no value, no mock consensus**. The mock executor supplies only each
transaction's declared input locks and its accept/abort decision; the lock, pledge and HotStuff
logic under test is upstream's own.

---

## 3. B — the two-phase reservation, built and tested

`templates/cross_layer_htlc_v2/` (unpublished candidate; the published `cross_layer_htlc` is
untouched, and `tools/build-templates.sh`'s template list does not include v2, so the reproducible
artifact and its checksum manifest are unchanged). Engine suite
`audit_engine_tests/tests/cross_layer_htlc_v2.rs`, **7/7**.

The smallest change that reserves the claim without disclosing the preimage:

- `reserve()` — claimant-only, inside the agreed window, **carries no secret**. Sets
  `reserved_until = now + reservation_epochs`.
- `claim(preimage)` / `refund()` — both decided against one `deadline() = max(expires_at, reserved_until)`.
- `release_reservation()` — claimant-only; hands the time back immediately.

Answering each question the brief asked:

| Question | Answer | Evidence |
|---|---|---|
| Can a pending reservation prevent the L2 refund? | **Yes, consensus-enforced.** Past the original expiry the funder's refund is refused while the reservation holds, and the claim still lands. | `r01` |
| What prevents indefinitely locked funds? | `reservation_epochs` is fixed **by the funder** at funding and capped at 4; **one** reservation ever, no renew; and the claimant can release early. The funder's worst case is `expires_at + reservation_epochs − 1`, knowable before any asset moves. | `r02`, `r04`, `r06` |
| How is a reservation cancelled or safely expired? | `release_reservation` restores the original deadline at once; otherwise it lapses and the refund opens. Releasing does **not** restore the right to reserve again. | `r02`, `r04` |
| Can a counterparty grief the reservation stage? | **Yes — and that is the point.** `reserve` is as contendable as a claim, but it carries no secret, so a griefed reservation means nothing was disclosed and the trade times out into **both refunds**: a failed trade, not a loss. | measurement §2 + `r05` |
| What if the secret is disclosed but finalization is delayed? | While the reservation holds, the refund is impossible and the claimant keeps retrying. Once it lapses unclaimed, the refund succeeds exactly as in v1. | `r01`, `r07` |
| Is the gain enforceable, or just moved deadline risk? | **One enforceable property is genuinely gained**: the funder cannot refund while a reservation holds, and disclosure can be *conditioned* on holding one. But it does not make a claim commit, so the risk is **bounded, not removed**. | `r07` |

Honesty note: the suite caught a real bug in my own candidate — `reserve()` initially failed to set
`reservation_used`, so the one-reservation cap (the thing that bounds the lock-up) was not enforced.
`r02` failed and the template was fixed. That is the value of the isolated suite, and a reminder of
how much review a new escrow needs.

**Why B is nonetheless insufficient.** The adversary lets the reservation commit, then aborts every
claim for the bounded window (measured: deterministic, given the claimant's account address), then
refunds and keeps both legs. B raises the cost from "one abort" to "a window of aborts" and makes
the *un-reserved* path safe. It does not close the attack.

---

## 4. The comparison, on the brief's seven axes

| | **A** current SHA-HTLC | **B** A + two-phase reservation | **C** RFC-0310 adaptor |
|---|---|---|---|
| **Cryptographically enforced** | preimage binds both legs (SHA-256); only the named key claims each leg; L2 claim/refund strictly disjoint | same, **plus** consensus-enforced "no refund while reserved" | $T=t\cdot G$ binds both legs; completing the signature *is* the claim; no on-chain swap marker (better privacy) |
| **Remaining liveness assumptions** | the claim must commit before expiry — and an adversary decides whether it does | the claim must commit inside the reservation window — adversary still decides | Alice's Ootle claim must commit before the refund epoch — adversary still decides; plus RFC open #2, judging Ootle finality |
| **Griefing** | **deterministic abort** of every claim attempt, at one fee each, by a counterparty that knows `l2Account` | same, but a griefed *reservation* costs the victim nothing; profit requires sustaining a whole window | same contention on the Ootle leg (`Utxo` is a declarable input); Bob's L1 claim is unblockable, so the asymmetry is reversed but not removed |
| **Wallet / API needs** | none beyond today (+ the `minimum_value_promise` patch for amount proof) | none — a template change only; one extra signed call per claim | **large**: a Minotari protocol that does not exist (`ToRistrettoPoint` PTLC script, lock-height coupling, negotiation), browser-side Minotari signing that does not exist, and Ootle stealth condition trees wired to adaptor pre-signatures |
| **Web Tari Universe (browser-only)** | compatible | **compatible** — no console wallet needed | **not compatible today**: needs L1 signing in the browser (`docs/L1_BROWSER_WALLET_ANALYSIS.md`) |
| **Complexity / review burden** | lowest; qualified h01–h13 on both cohorts | **small and contained**: +4 state fields, +2 methods, one `deadline()`; 7 engine tests; republish + new address; deadline arithmetic changes (fits Esmeralda: 2 reservation epochs leave ~120 min of the 6 h L1 window) | **highest**: a new L1 script path, a cross-chain parameter proof, and RFC open #5 notes **no security proof exists** |
| **Can an adversary end with both assets?** | **Yes** — cheaply, repeatably, measured | **Yes** — but only by paying for a whole bounded window, and never against a claimant that refuses to disclose without a reservation | **Yes** — by denying the Ootle claim to the refund epoch |

---

## 5. Decision

**Keep live cross-layer trading disabled.** It already is, structurally — `crossLayerHtlcTemplates`
is empty for every network, so the market reports itself unavailable and no escrow can be funded.
That state should be preserved, not advanced.

Why not each alternative:

- **A** permits theft at the cost of a few fees, by a counterparty that holds the one address it
  needs. Not deployable at any value worth trading.
- **B** is built, tested and genuinely better, and it is the right thing to hold as the candidate.
  But it bounds the attack rather than closing it, and adopting it means republishing the contract
  and re-doing the deadline arithmetic — work that should not be spent on a design that still loses
  to the same adversary.
- **C** is not available: no Minotari swap protocol, no browser L1 signer, no security proof — and
  it does not fix the contention that actually causes the loss.

### What would change this, in order of value

1. **Upstream: gate a lock by the right to use the substate, not by the sender's declaration.** The
   root cause is that any sender may declare a write lock on any substate whose *kind* is
   declarable, and that declaration is honoured before authority is ever checked. The smallest
   correct change is to refuse, at prepare time, a transaction that locks a substate it is not
   entitled to spend or write — restoring the UTXO-style invariant that only a party able to spend
   an output can contend for it. This removes the attack for *every* Ootle application that escrows
   value, and it is the only change that converts the guarantee from economic to enforced. The
   consensus comparison is now complete and the fix is characterized in an isolated fork; per the
   brief it is **not raised upstream, and the evidence and a responsible-disclosure draft are held
   privately** pending your decision. A seeded lock-ordering tweak was also evaluated and is **only
   a mitigation** — it raises the attacker's effort without closing the loss — so it is not offered
   as the fix.
2. **Input-unpredictability is withdrawn as a path to the property** (§2): the resource read/write
   measurement shows a claim can be aborted through the one substate it cannot avoid sharing, so no
   amount of freshness in the claim's *other* inputs makes it reliably un-abortable. It survives
   only as a hardening step, not as a standalone route to a no-upstream-dependency design.
3. **Adopt B** only as a belt-and-braces hardening alongside (1) — it bounds the pre-disclosure
   window and is worth holding as the candidate, but on its own it still loses to the same adversary.
4. **Take RFC-0310's ordering idea, not its machinery**, if the Minotari half is ever built: having
   the *revealing* transaction on the unabortable chain is the right instinct, and it would compose
   with (1).

### Preserved

- **The liquidity-provider market architecture is untouched.** AMM pools, LP positions and the NFT
  marketplace are unaffected by any of this; the cross-layer market is a separate, unavailable
  surface.
- **Browser-only Web Tari Universe remains the product requirement.** A and B both satisfy it; the
  patched console wallet stays what it has always been — test infrastructure for the L1 amount
  promise (`tools/minotari-mvp-patch/`).
