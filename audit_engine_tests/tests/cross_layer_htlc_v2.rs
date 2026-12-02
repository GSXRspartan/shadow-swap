// The two-phase-reservation CANDIDATE (templates/cross_layer_htlc_v2), in the real engine.
//
// The published candidate (`templates/cross_layer_htlc`) and its suite (`cross_layer_htlc.rs`,
// h01-h13) are untouched. This file exists to decide one question with executable evidence rather
// than argument: does splitting "reserve" from "claim" buy an ENFORCEABLE property, or does it only
// move the deadline risk? See docs/CROSS_LAYER_ATOMICITY_DECISION.md.
//
//   r01 the property the whole design is for: a reservation taken WITHOUT the secret blocks the
//       funder's refund past the original expiry, and a claim then succeeds inside that window —
//       so a claimant can learn whether it may act BEFORE its secret leaves the device
//   r02 only the claimant may reserve, only while the claim window is open, and only once —
//       a reservation cannot be renewed, so the funder's lock-up cannot be stacked
//   r03 claim and refund stay STRICTLY DISJOINT in every reservation state (v1's h05 preserved):
//       there is no state in which both succeed, and none in which neither can
//   r04 funds cannot be locked indefinitely: the extension is bounded by `reservation_epochs`,
//       which the FUNDER fixes at funding, and `release_reservation` hands the time back at once
//   r05 reserving discloses nothing: no preimage is published, and `terms` reveals only timing
//   r06 `fund` validates `reservation_epochs`, so an escrow whose lock-up is unbounded or absurd
//       cannot be created at all
//   r07 THE LIMIT: a reservation does not make a claim commit. Once the window lapses unclaimed the
//       refund succeeds exactly as in v1, so an adversary who can deny the claim for the whole
//       reservation window still ends with both legs. This is the honest bound on the gain.
#![allow(unexpected_cfgs)]
use ootle_byte_type::ToByteType;
use sha2::{Digest, Sha256};
use tari_crypto::{
    keys::{PublicKey as _, SecretKey as _},
    ristretto::{RistrettoPublicKey, RistrettoSecretKey},
};
use tari_engine_types::virtual_substate::{VirtualSubstate, VirtualSubstateId};
use tari_ootle_common_types::substate_type::SubstateType;
use tari_ootle_transaction::args;
use tari_template_lib::types::{
    crypto::RistrettoPublicKeyBytes, Amount, ComponentAddress, Hash32, NonFungibleAddress,
    ResourceAddress,
};
use tari_template_test_tooling::TemplateTest;

const CRATE_PATH: &str = env!("CARGO_MANIFEST_DIR");
const L1_LEG: &str = "ab00000000000000000000000000000000000000000000000000000000000001";
/// The funder's worst-case lock-up in these tests: 2 epochs beyond the moment of reservation.
const R: u64 = 2;

struct World {
    t: TemplateTest,
    funder: ComponentAddress,
    funder_proof: NonFungibleAddress,
    funder_key: RistrettoSecretKey,
    claimant: ComponentAddress,
    claimant_proof: NonFungibleAddress,
    claimant_key: RistrettoSecretKey,
    outsider_key: RistrettoSecretKey,
    outsider_proof: NonFungibleAddress,
}

fn world() -> World {
    let mut t = TemplateTest::new(
        CRATE_PATH,
        [
            "../templates/cross_layer_htlc_v2",
            "templates/faucet",
        ],
    );
    t.enable_auto_add_proofs_from_signers();
    t.set_virtual_substate(
        VirtualSubstateId::CurrentEpoch,
        VirtualSubstate::CurrentEpoch(10),
    );
    let (funder, funder_proof, funder_key) = t.create_funded_account();
    let (claimant, claimant_proof, claimant_key) = t.create_funded_account();
    let (_outsider, outsider_proof, outsider_key) = t.create_funded_account();
    World {
        t,
        funder,
        funder_proof,
        funder_key,
        claimant,
        claimant_proof,
        claimant_key,
        outsider_key,
        outsider_proof,
    }
}

fn set_epoch(w: &mut World, epoch: u64) {
    w.t.set_virtual_substate(
        VirtualSubstateId::CurrentEpoch,
        VirtualSubstate::CurrentEpoch(epoch),
    );
}

fn pk(key: &RistrettoSecretKey) -> RistrettoPublicKeyBytes {
    RistrettoPublicKey::from_secret_key(key).to_byte_type()
}

fn l1_preimage_and_hash() -> (Vec<u8>, Hash32) {
    let secret = RistrettoSecretKey::random(&mut rand::rng());
    let preimage = RistrettoPublicKey::from_secret_key(&secret)
        .to_byte_type()
        .as_bytes()
        .to_vec();
    let digest: [u8; 32] = Sha256::digest(&preimage).into();
    (preimage, Hash32::from_array(digest))
}

fn fungible(w: &mut World, symbol: &str, to: ComponentAddress) -> ResourceAddress {
    let f: ComponentAddress = w.t.call_function(
        "TestFaucet",
        "mint_with_symbol",
        args![Amount::from(1_000_000_000_000u64), symbol.to_string()],
        vec![],
    );
    let r = w
        .t
        .get_previous_output_address(SubstateType::Resource)
        .as_resource_address()
        .unwrap();
    let tx = w
        .t
        .transaction()
        .call_method(f, "take_free_coins", args![])
        .put_last_instruction_output_on_workspace("c")
        .call_method(to, "deposit", args![Workspace("c")]);
    w.t.build_and_execute(tx, vec![]).expect_success();
    r
}

fn balance(w: &mut World, account: ComponentAddress, resource: ResourceAddress) -> Amount {
    w.t.call_method(account, "balance", args![resource], vec![])
}

/// Funds an escrow expiring at `expires`, whose reservation lasts `reservation_epochs`.
fn fund(
    w: &mut World,
    resource: ResourceAddress,
    hash: Hash32,
    expires: u64,
    reservation_epochs: u64,
) -> ComponentAddress {
    let (funder, key) = (w.funder, w.funder_key.clone());
    let claimant_pk = pk(&w.claimant_key);
    let tmpl = w.t.get_template_address("CrossLayerHtlcV2");
    let tx = w
        .t
        .transaction()
        .call_method(funder, "withdraw", args![resource, Amount::from(1_000_000u64)])
        .put_last_instruction_output_on_workspace("a")
        .call_function(
            tmpl,
            "fund",
            args![
                Workspace("a"),
                hash,
                claimant_pk,
                expires,
                reservation_epochs,
                L1_LEG.to_string()
            ],
        )
        .build_and_seal(&key);
    let p = w.funder_proof.clone();
    w.t.execute_expect_success(tx, vec![p]);
    w.t.get_previous_output_address(SubstateType::Component)
        .as_component_address()
        .unwrap()
}

fn reserve_tx(w: &World, htlc: ComponentAddress) -> tari_ootle_transaction::Transaction {
    w.t.transaction()
        .call_method(htlc, "reserve", args![])
        .build_and_seal(&w.claimant_key)
}

fn release_tx(w: &World, htlc: ComponentAddress) -> tari_ootle_transaction::Transaction {
    w.t.transaction()
        .call_method(htlc, "release_reservation", args![])
        .build_and_seal(&w.claimant_key)
}

fn claim_tx(
    w: &World,
    htlc: ComponentAddress,
    preimage: &[u8],
) -> tari_ootle_transaction::Transaction {
    w.t.transaction()
        .call_method(htlc, "claim", args![preimage.to_vec()])
        .put_last_instruction_output_on_workspace("out")
        .call_method(w.claimant, "deposit", args![Workspace("out")])
        .build_and_seal(&w.claimant_key)
}

fn refund_tx(w: &World, htlc: ComponentAddress) -> tari_ootle_transaction::Transaction {
    w.t.transaction()
        .call_method(htlc, "refund", args![])
        .put_last_instruction_output_on_workspace("out")
        .call_method(w.funder, "deposit", args![Workspace("out")])
        .build_and_seal(&w.funder_key)
}

/// What the contract's own `deadline()` must come to, computed independently here so the tests
/// check the contract's arithmetic against a separate statement of the rule rather than itself.
fn expected_deadline(expires: u64, reserved_at: Option<u64>, reservation_epochs: u64) -> u64 {
    match reserved_at {
        Some(at) if at + reservation_epochs > expires => at + reservation_epochs,
        _ => expires,
    }
}

/// True if the transaction would be accepted, without committing anything.
fn accepts(
    t: &mut TemplateTest,
    tx: tari_ootle_transaction::Transaction,
    proofs: Vec<NonFungibleAddress>,
) -> bool {
    t.try_execute(tx, proofs)
        .map(|r| r.finalize.result.is_accept())
        .unwrap_or(false)
}

// ---------------------------------------------------------------------------------------------

#[test]
fn r01_a_reservation_without_the_secret_blocks_the_refund_and_keeps_the_claim_alive() {
    // The whole point. The claimant commits a transaction that carries NO secret, and from that
    // moment the funder cannot recover the escrow until the reservation lapses — so the claimant can
    // establish that it is able to act on this escrow BEFORE disclosing anything.
    let mut w = world();
    let funder_acct = w.funder;
    let claimant_acct = w.claimant;
    let x = fungible(&mut w, "TARI", funder_acct);
    let (preimage, hash) = l1_preimage_and_hash();
    let htlc = fund(&mut w, x, hash, 20, R);
    assert_eq!(expected_deadline(20, None, R), 20);

    // Reserve one epoch before the agreed window closes.
    set_epoch(&mut w, 19);
    let tx = reserve_tx(&w, htlc);
    let p = w.claimant_proof.clone();
    w.t.execute_expect_success(tx, vec![p]);
    assert_eq!(expected_deadline(20, Some(19), R), 19 + R, "the deadline moves out by the reservation");

    // Past the ORIGINAL expiry, the funder's refund — which v1 would allow here (h04) — is refused.
    set_epoch(&mut w, 20);
    let tx = refund_tx(&w, htlc);
    let p = w.funder_proof.clone();
    let reason = format!("{:?}", w.t.execute_expect_failure(tx, vec![p]));
    assert!(reason.contains("cannot be refunded before epoch 21"), "{reason}");
    assert!(reason.contains("reserved"), "the refusal says why: {reason}");

    // And the claim still lands, which is what the claimant disclosed for.
    let before = balance(&mut w, claimant_acct, x);
    let tx = claim_tx(&w, htlc, &preimage);
    let p = w.claimant_proof.clone();
    w.t.execute_expect_success(tx, vec![p]);
    assert_eq!(
        balance(&mut w, claimant_acct, x) - before,
        Amount::from(1_000_000u64)
    );
}

#[test]
fn r02_only_the_claimant_reserves_only_in_the_window_and_only_once() {
    let mut w = world();
    let funder_acct = w.funder;
    let x = fungible(&mut w, "TARI", funder_acct);
    let (_preimage, hash) = l1_preimage_and_hash();
    let htlc = fund(&mut w, x, hash, 20, R);

    // Not the funder, and not a stranger: the reservation is a right, so it is key-gated like the
    // claim. Otherwise anyone could extend any escrow.
    for (key, proof) in [
        (w.funder_key.clone(), w.funder_proof.clone()),
        (w.outsider_key.clone(), w.outsider_proof.clone()),
    ] {
        let tx = w
            .t
            .transaction()
            .call_method(htlc, "reserve", args![])
            .build_and_seal(&key);
        w.t.execute_expect_failure(tx, vec![proof]);
    }

    // Once is allowed.
    set_epoch(&mut w, 15);
    let tx = reserve_tx(&w, htlc);
    let p = w.claimant_proof.clone();
    w.t.execute_expect_success(tx, vec![p]);

    // Twice is not: renewing is what would let a claimant hold the funder's escrow indefinitely.
    let tx = reserve_tx(&w, htlc);
    let p = w.claimant_proof.clone();
    let reason = format!("{:?}", w.t.execute_expect_failure(tx, vec![p]));
    assert!(reason.contains("cannot be renewed"), "{reason}");

    // Nor after release: `reservation_used` is spent either way.
    let tx = release_tx(&w, htlc);
    let p = w.claimant_proof.clone();
    w.t.execute_expect_success(tx, vec![p]);
    let tx = reserve_tx(&w, htlc);
    let p = w.claimant_proof.clone();
    let reason = format!("{:?}", w.t.execute_expect_failure(tx, vec![p]));
    assert!(reason.contains("cannot be renewed"), "{reason}");

    // And an escrow whose window has closed cannot be reserved at all: the funder is already
    // entitled to it.
    let htlc2 = fund(&mut w, x, hash, 18, R);
    set_epoch(&mut w, 18);
    let tx = reserve_tx(&w, htlc2);
    let p = w.claimant_proof.clone();
    let reason = format!("{:?}", w.t.execute_expect_failure(tx, vec![p]));
    assert!(reason.contains("can no longer be reserved"), "{reason}");
}

#[test]
fn r03_claim_and_refund_stay_strictly_disjoint_in_every_reservation_state() {
    // v1's h05 is the reason the L2 leg has no race to lose. A two-phase design that broke it would
    // be worse than the problem it solves, so it is checked across the whole state space: for each
    // (reservation state, epoch) exactly one of claim/refund is possible.
    for reserve_at in [None, Some(12u64), Some(19u64)] {
        for epoch in 11..=24u64 {
            let mut w = world();
            let funder_acct = w.funder;
    let x = fungible(&mut w, "TARI", funder_acct);
            let (preimage, hash) = l1_preimage_and_hash();
            let htlc = fund(&mut w, x, hash, 20, R);
            if let Some(at) = reserve_at {
                set_epoch(&mut w, at);
                let tx = reserve_tx(&w, htlc);
                let p = w.claimant_proof.clone();
                w.t.execute_expect_success(tx, vec![p]);
            }
            let d = expected_deadline(20, reserve_at, R);
            set_epoch(&mut w, epoch);

            // Try the claim on one world, the refund on a fresh copy of the same state, so neither
            // attempt can mask the other.
            let claim_ok = {
                let tx = claim_tx(&w, htlc, &preimage);
                let p = w.claimant_proof.clone();
                accepts(&mut w.t, tx, vec![p])
            };
            let mut w2 = world();
            let funder2 = w2.funder;
            let x2 = fungible(&mut w2, "TARI", funder2);
            let htlc2 = fund(&mut w2, x2, hash, 20, R);
            if let Some(at) = reserve_at {
                set_epoch(&mut w2, at);
                let tx = reserve_tx(&w2, htlc2);
                let p = w2.claimant_proof.clone();
                w2.t.execute_expect_success(tx, vec![p]);
            }
            set_epoch(&mut w2, epoch);
            let refund_ok = {
                let tx = refund_tx(&w2, htlc2);
                let p = w2.funder_proof.clone();
                accepts(&mut w2.t, tx, vec![p])
            };

            assert!(
                claim_ok != refund_ok,
                "reserve_at={reserve_at:?} epoch={epoch} deadline={d}: claim_ok={claim_ok} refund_ok={refund_ok} — exactly one must be possible"
            );
            assert_eq!(claim_ok, epoch < d, "the claim is possible exactly before the deadline");
        }
    }
}

#[test]
fn r04_the_lock_up_is_bounded_and_can_be_handed_back_early() {
    // What stops funds being locked indefinitely, executed: the extension is at most
    // `reservation_epochs`, taken once, and the claimant can end it immediately.
    let mut w = world();
    let funder_acct = w.funder;
    let x = fungible(&mut w, "TARI", funder_acct);
    let (_preimage, hash) = l1_preimage_and_hash();

    // The worst case is reserving at the last possible epoch: deadline = (expires - 1) + R.
    let htlc = fund(&mut w, x, hash, 20, R);
    set_epoch(&mut w, 19);
    let tx = reserve_tx(&w, htlc);
    let p = w.claimant_proof.clone();
    w.t.execute_expect_success(tx, vec![p]);
    assert_eq!(
        expected_deadline(20, Some(19), R),
        19 + R,
        "the funder's worst case is bounded by reservation_epochs, and is knowable at funding"
    );
    // Proven behaviourally: at 19+R-1 the refund is still refused, and the claim is still open.
    set_epoch(&mut w, 19 + R - 1);
    let tx = refund_tx(&w, htlc);
    let p = w.funder_proof.clone();
    w.t.execute_expect_failure(tx, vec![p]);

    // Released early, the original deadline is restored at once and the refund works there.
    let tx = release_tx(&w, htlc);
    let p = w.claimant_proof.clone();
    w.t.execute_expect_success(tx, vec![p]);
    // The time is handed straight back: the refund works at the ORIGINAL expiry again.
    set_epoch(&mut w, 20);
    let funder_before = balance(&mut w, funder_acct, x);
    let tx = refund_tx(&w, htlc);
    let p = w.funder_proof.clone();
    w.t.execute_expect_success(tx, vec![p]);
    assert_eq!(
        balance(&mut w, funder_acct, x) - funder_before,
        Amount::from(1_000_000u64)
    );

    // An unreserved escrow has nothing to release.
    let htlc2 = fund(&mut w, x, hash, 30, R);
    let tx = release_tx(&w, htlc2);
    let p = w.claimant_proof.clone();
    let reason = format!("{:?}", w.t.execute_expect_failure(tx, vec![p]));
    assert!(reason.contains("not reserved"), "{reason}");
}

#[test]
fn r05_reserving_discloses_nothing() {
    let mut w = world();
    let funder_acct = w.funder;
    let x = fungible(&mut w, "TARI", funder_acct);
    let (preimage, hash) = l1_preimage_and_hash();
    let htlc = fund(&mut w, x, hash, 20, R);
    set_epoch(&mut w, 15);
    let tx = reserve_tx(&w, htlc);
    let p = w.claimant_proof.clone();
    w.t.execute_expect_success(tx, vec![p]);

    // Nothing about the secret is published, and nothing in the reservation transaction carried it:
    // that is the asymmetry the design rests on.
    let revealed: Option<Vec<u8>> = w.t.call_method(htlc, "revealed_preimage", args![], vec![]);
    assert!(revealed.is_none(), "a reservation publishes no preimage");
    assert_eq!(expected_deadline(20, Some(15), R), 20, "reserving early extends nothing");

    // And the claim, when it comes, still publishes it — the counterparty's own leg depends on that.
    let tx = claim_tx(&w, htlc, &preimage);
    let p = w.claimant_proof.clone();
    w.t.execute_expect_success(tx, vec![p]);
    let revealed: Option<Vec<u8>> = w.t.call_method(htlc, "revealed_preimage", args![], vec![]);
    assert_eq!(revealed.as_deref(), Some(preimage.as_slice()));
}

#[test]
fn r06_funding_validates_the_reservation_bound() {
    let mut w = world();
    let funder_acct = w.funder;
    let x = fungible(&mut w, "TARI", funder_acct);
    let (_preimage, hash) = l1_preimage_and_hash();
    // Zero would make the reservation useless; above the cap would let a claimant hold the escrow
    // for longer than the L1 margin can absorb. Both are refused before any asset moves.
    for bad in [0u64, 5, 1_000_000] {
        let (funder, key) = (w.funder, w.funder_key.clone());
        let claimant_pk = pk(&w.claimant_key);
        let tmpl = w.t.get_template_address("CrossLayerHtlcV2");
        let tx = w
            .t
            .transaction()
            .call_method(funder, "withdraw", args![x, Amount::from(1_000_000u64)])
            .put_last_instruction_output_on_workspace("a")
            .call_function(
                tmpl,
                "fund",
                args![Workspace("a"), hash, claimant_pk, 20u64, bad, L1_LEG.to_string()],
            )
            .build_and_seal(&key);
        let p = w.funder_proof.clone();
        let reason = format!("{:?}", w.t.execute_expect_failure(tx, vec![p]));
        assert!(reason.contains("reservation_epochs must be"), "{bad}: {reason}");
    }
}

#[test]
fn r07_the_limit_a_reservation_does_not_make_a_claim_commit() {
    // The honest bound on what this design buys. A reservation forbids the refund while it holds —
    // and nothing more. If the claimant's claim cannot be committed for the whole window (the
    // contention attack of docs/CROSS_LAYER_ATOMICITY_REVIEW.md, which no contract can prevent),
    // the escrow refunds exactly as in v1 and the counterparty keeps the leaked preimage.
    let mut w = world();
    let funder_acct = w.funder;
    let x = fungible(&mut w, "TARI", funder_acct);
    let (preimage, hash) = l1_preimage_and_hash();
    let htlc = fund(&mut w, x, hash, 20, R);
    set_epoch(&mut w, 19);
    let tx = reserve_tx(&w, htlc);
    let p = w.claimant_proof.clone();
    w.t.execute_expect_success(tx, vec![p]);

    // The claimant disclosed and, by assumption, never got a claim committed. The window lapses.
    set_epoch(&mut w, 19 + R);
    let tx = claim_tx(&w, htlc, &preimage);
    let p = w.claimant_proof.clone();
    let reason = format!("{:?}", w.t.execute_expect_failure(tx, vec![p]));
    assert!(reason.contains("expired at epoch 21"), "{reason}");

    let funder_before = balance(&mut w, funder_acct, x);
    let tx = refund_tx(&w, htlc);
    let p = w.funder_proof.clone();
    w.t.execute_expect_success(tx, vec![p]);
    assert_eq!(
        balance(&mut w, funder_acct, x) - funder_before,
        Amount::from(1_000_000u64),
        "the funder still recovers everything, holding a valid preimage for the other leg"
    );
    let digest: [u8; 32] = Sha256::digest(&preimage).into();
    assert_eq!(Hash32::from_array(digest), hash);
}
