//! Shadow Swap contention measurement — an ADDED test, not part of upstream.
//!
//! Question: can a third party, with a cheap transaction it is fully authorised to send, stop a
//! cross-layer HTLC claim from committing? The claim carries the preimage in its body and Ootle
//! gossips every transaction network-wide before executing it, so a claim that does not commit has
//! already leaked the secret. See shadow-swap docs/CROSS_LAYER_ATOMICITY_REVIEW.md.
//!
//! Modelled on upstream's `consensus::multishard_unversioned_input_conflict`, with the overlap
//! narrowed to the ONE substate a griefer would target: the escrow component. The claim and the
//! griefing transaction share only that input, and each has a second input in another committee, so
//! both are multishard — which is what a real claim is (escrow, the claimant's account, the
//! resource and a vault do not share a shard group).
//!
//! Both declare the escrow as an UNVERSIONED write, which is what the wallet's input resolver emits
//! (`InputDeclaration::write` sets no version).
use tari_common_types::types::PrivateKey;
use tari_consensus_types::Decision;
use tari_crypto::tari_utilities::ByteArray;
use tari_engine_types::commit_result::AbortReason;
use tari_ootle_common_types::{Epoch, InputDeclaration, NodeHeight, SubstateLockType};
use tari_ootle_storage::{StateStore, consensus_models::{TransactionExecution, TransactionRecord}};
use tari_ootle_transaction::Transaction;

use crate::support::{ExecuteSpec, Test, TestAddress, TestVnDestination, logging::setup_logger};

/// Two transactions that overlap on exactly one substate, each with its own second input elsewhere.
/// `grief_extra_inputs`: further inputs in the claimant's committee that are NOT the claimant's,
/// modelling an attacker who does not know which substate the claim will use and tries to blanket
/// the shard group instead.
async fn race_with(label: &str, grief_mirrors_the_claim: bool, grief_extra_inputs: usize) -> (Decision, Decision) {
    setup_logger();
    let mut test = Test::builder()
        .add_committee(0, vec!["1"])
        .add_committee(1, vec!["3"])
        .start()
        .await;

    // The escrow component lives in committee 0. The two second inputs live in committee 1.
    let escrow = test
        .create_substates_on_vns(TestVnDestination::Committee(0), 1)
        .pop()
        .unwrap();
    let mut others = test.create_substates_on_vns(TestVnDestination::Committee(1), 2 + grief_extra_inputs);
    let griefer_own = others.pop().unwrap();
    let claimant_account = others.pop().unwrap();
    let blanket = others; // unrelated substates in the claimant's committee

    // The honest transaction: the claim (or the refund — the shape is identical, which is the
    // point of `label`). Writes the escrow and the signer's own account.
    let honest = Transaction::builder_localnet(Epoch(1))
        .add_input(InputDeclaration::write(escrow.substate_id().clone()))
        .add_input(InputDeclaration::write(claimant_account.substate_id().clone()))
        .build_and_seal(&PrivateKey::from_canonical_bytes(&[1u8; 32]).unwrap());
    let honest = TransactionRecord::new(honest);

    // The griefing transaction. It touches the escrow it has no authority over, because the lock
    // type comes from the DECLARATION and ingress only checks that the substate kind is declarable.
    // In reality this would read `terms()` (AccessRule::AllowAll) while declaring a write.
    // `grief_mirrors_the_claim`: the griefer declares the SAME second input as the claim. Nothing
    // stops it — declarations are not authenticated, and the claimant's account address is public
    // in the escrow's own terms. This is the difference between overlapping on one substate and
    // overlapping on the claim's whole input set.
    let grief_second = if grief_mirrors_the_claim { &claimant_account } else { &griefer_own };
    let mut grief_builder = Transaction::builder_localnet(Epoch(1))
        .add_input(InputDeclaration::write(escrow.substate_id().clone()))
        .add_input(InputDeclaration::write(grief_second.substate_id().clone()));
    for extra in &blanket {
        grief_builder = grief_builder.add_input(InputDeclaration::write(extra.substate_id().clone()));
    }
    let grief = grief_builder.build_and_seal(&PrivateKey::from_canonical_bytes(&[2u8; 32]).unwrap());
    let grief = TransactionRecord::new(grief);

    for (tx, second) in [(&honest, &claimant_account), (&grief, grief_second)] {
        let mut input_locks = vec![
            (escrow.substate_id().clone(), SubstateLockType::Write),
            (second.substate_id().clone(), SubstateLockType::Write),
        ];
        if tx.id() == grief.id() {
            for extra in &blanket {
                input_locks.push((extra.substate_id().clone(), SubstateLockType::Write));
            }
        }
        test.add_execution_at_destination(TestVnDestination::All, ExecuteSpec {
            transaction: tx.transaction().clone(),
            decision: Decision::Commit,
            fee: 1,
            input_locks,
            new_outputs: vec![],
            validator_fee_withdrawals: vec![],
            calls_template: None,
            fee_intent_fallback_fee: None,
        });
    }

    // Sent to different committees, as upstream does, to reach the simultaneous-sequencing case
    // rather than whichever one a single proposer happened to see first.
    test.network()
        .send_transaction(TestVnDestination::Committee(0), honest.clone())
        .await;
    test.network()
        .send_transaction(TestVnDestination::Committee(1), grief.clone())
        .await;

    test.start_epoch(Epoch(1)).await;

    loop {
        test.on_block_committed().await;
        if test.is_transaction_pool_empty() {
            break;
        }
        let leaf1 = test.get_validator(&TestAddress::new("1")).get_leaf_block();
        let leaf2 = test.get_validator(&TestAddress::new("3")).get_leaf_block();
        if leaf1.height > NodeHeight(60) && leaf2.height > NodeHeight(60) {
            panic!("[{label}] pool not drained after {}/{} blocks", leaf1.height, leaf2.height);
        }
    }

    let decision_of = |id| {
        let v = test.get_validator(&TestAddress::new("1"));
        v.state_store
            .with_read_tx(|tx| TransactionExecution::get_finalized(tx, id))
            .map(|e| e.decision())
            .unwrap_or_else(|e| panic!("[{label}] no decision: {e}"))
    };
    let out = (decision_of(honest.id()), decision_of(grief.id()));
    log::warn!("[{label}] honest={:?} grief={:?}", out.0, out.1);
    println!("[{label}] honest={:?} grief={:?}", out.0, out.1);

    test.stop();
    test.assert_clean_shutdown().await;
    out
}

async fn race(label: &str, grief_mirrors_the_claim: bool) -> (Decision, Decision) {
    race_with(label, grief_mirrors_the_claim, 0).await
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_grief_blanketing_the_claimants_committee_still_does_not_stop_the_claim() {
    // The mitigation this measurement suggests: if the claim's non-escrow input is one the attacker
    // cannot name — a freshly derived account — it can only share the escrow. Here the attacker
    // tries to make up for not knowing it by declaring four other substates in the same committee.
    // MEASURED: the claim still commits. Blanketing a shard group is not a substitute for naming
    // the input, because the deadlock needs the SAME pair pledged by two committees.
    let (honest, _grief) = race_with("claim-vs-blanket-grief", false, 4).await;
    assert_eq!(honest, Decision::Commit);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_grief_sharing_only_the_escrow_does_not_stop_the_claim() {
    // MEASURED: both commit. An unversioned conflict on a single shared substate is deferred and
    // then resolved (upstream: `an_unversioned_lock_conflict_is_deferrable`,
    // `deferred_lock_conflict::a_transaction_deferred_for_a_lock_conflict_is_executed_once`), so
    // this griefing transaction costs its sender a fee and delays the claim by a round.
    let (honest, grief) = race("claim-vs-grief-one-shared-input", false).await;
    assert_eq!(honest, Decision::Commit, "the claim commits despite the contention");
    assert_eq!(grief, Decision::Commit);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_grief_mirroring_the_claims_whole_input_set_aborts_the_claim() {
    // MEASURED: both abort with ForeignPledgeInputConflict. Two committees pledge to different
    // transactions over the same pair of inputs and neither can proceed. The griefer loses its fee
    // and gains the only thing it wanted: the claim did not commit, and the preimage was gossiped
    // before any of this was decided.
    let (honest, grief) = race("claim-vs-grief-mirrored-inputs", true).await;
    assert_eq!(
        honest,
        Decision::Abort(AbortReason::ForeignPledgeInputConflict),
        "a mirrored input set aborts the claim"
    );
    assert_eq!(grief, Decision::Abort(AbortReason::ForeignPledgeInputConflict));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_refund_is_exactly_as_griefable_as_the_claim() {
    // Symmetry matters for the two-phase-reservation candidate: contention can DENY a refund, and
    // cannot force one. So a griefer cannot use it to take an escrow that is reserved.
    let (honest, _grief) = race("refund-vs-grief-mirrored-inputs", true).await;
    assert_eq!(honest, Decision::Abort(AbortReason::ForeignPledgeInputConflict));
}
