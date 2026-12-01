//! The transactions this crate builds, executed by upstream's engine (`TemplateTest`, fees on): the escrow is funded
//! from an account, then claimed by its hash lock or its adaptor leaf, or refunded, on stealth TARI. Nothing here is
//! mocked: the engine checks the balance proofs, the condition tree, the epoch predicates and the signatures.

use ootle_byte_type::ToByteType;
use ootle_submarine::{
    build::{self, EscrowSpend},
    codec::{Escrow, EscrowSpec, Leaf, Profile},
    inspect::{self, AgreedClaim},
};
use tari_crypto::{
    keys::{PublicKey, SecretKey},
    ristretto::{RistrettoPublicKey, RistrettoSecretKey},
    tari_utilities::ByteArray,
};
use tari_engine_types::virtual_substate::{VirtualSubstate, VirtualSubstateId};
use tari_ootle_common_types::Epoch;
use tari_ootle_transaction::{Transaction, TransactionSignature, UnsignedTransaction};
use tari_ootle_wallet_crypto::adaptor;
use tari_template_lib_types::{constants::TARI_TOKEN, crypto::RistrettoPublicKeyBytes, stealth::SpendAuthorization};
use tari_template_test_tooling::TemplateTest;

const AMOUNT: u64 = 1_000_000;
const FEE: u64 = 200_000;
const MAX_FUND_FEE: u64 = 200_000;
const PREIMAGE: [u8; 32] = [0x5a; 32];
const NETWORK: u8 = 0x10; // LocalNet, as TemplateTest builds

struct Party {
    secret: RistrettoSecretKey,
    public: RistrettoPublicKey,
}

impl Party {
    fn random() -> Self {
        let secret = RistrettoSecretKey::random(&mut rand::rng());
        let public = RistrettoPublicKey::from_secret_key(&secret);
        Self { secret, public }
    }
    fn bytes(&self) -> RistrettoPublicKeyBytes {
        self.public.to_byte_type()
    }
    fn hex(&self) -> String {
        hex::encode(self.public.as_bytes())
    }
}

fn sha256(data: &[u8]) -> [u8; 32] {
    use sha2::{Digest, Sha256};
    Sha256::digest(data).into()
}

fn utxo_id(commitment: &tari_template_lib_types::crypto::PedersenCommitmentBytes) -> tari_engine_types::substate::SubstateId {
    tari_template_lib_types::UtxoAddress::new(TARI_TOKEN, tari_template_lib_types::UtxoId::from(commitment)).into()
}

fn set_epoch(test: &mut TemplateTest, epoch: u64) {
    test.set_virtual_substate(VirtualSubstateId::CurrentEpoch, VirtualSubstate::CurrentEpoch(epoch));
}

fn sha_spec(xtm_claim: &Party, tari_refund: &Party, escrow_epoch: u64) -> EscrowSpec {
    EscrowSpec {
        profile: Profile::Sha256StockHtlc,
        transcript_hash: hex::encode(sha256(b"engine test transcript (sha)")),
        leaves: vec![
            Leaf::ShaClaim {
                hash_hex: hex::encode(sha256(&PREIMAGE)),
                claim_key_hex: xtm_claim.hex(),
                before_epoch: escrow_epoch,
            },
            Leaf::Refund {
                after_epoch: escrow_epoch,
                refund_key_hex: tari_refund.hex(),
            },
        ],
        escrow_epoch,
        minimum_value: AMOUNT.to_string(),
    }
}

fn ptlc_spec(xtm_claim: &Party, tari: &Party, refund_epoch: u64) -> EscrowSpec {
    EscrowSpec {
        profile: Profile::Rfc0310Ptlc,
        transcript_hash: hex::encode(sha256(b"engine test transcript (ptlc)")),
        leaves: vec![
            Leaf::AdaptorClaim {
                claim_key_hex: xtm_claim.hex(),
                co_signer_key_hex: tari.hex(),
            },
            Leaf::Refund {
                after_epoch: refund_epoch,
                refund_key_hex: tari.hex(),
            },
        ],
        escrow_epoch: refund_epoch,
        minimum_value: AMOUNT.to_string(),
    }
}

/// The funder's account and the funding transaction, executed; returns the escrow as it was committed.
fn fund(test: &mut TemplateTest, escrow: &Escrow) {
    let (account, _proof, secret) = test.create_funded_account();
    let unsigned = build::fund_from_account(NETWORK, Epoch(test.current_epoch().as_u64() + 10), escrow, account, MAX_FUND_FEE).unwrap();
    let result = test.execute_expect_success(unsigned.finish().seal(&secret), vec![]);
    let diff = result.finalize.any_accept().unwrap();
    let utxos: Vec<_> = diff
        .up_iter()
        .filter_map(|(id, substate)| Some((id.clone(), substate.substate_value().as_utxo()?.output()?.clone())))
        .collect();
    assert_eq!(utxos.len(), 1, "exactly the escrow output was created");
    // Exact verification: the committed output is the agreed one — its id is the commitment the transcript mask opens
    // to the agreed amount, and its authorization is the unspendable key with the agreed condition root.
    let (id, output) = &utxos[0];
    assert_eq!(*id, utxo_id(&escrow.commitment()));
    assert_eq!(output.auth, escrow.authorization());
    assert!(matches!(output.auth, SpendAuthorization::KeyAndScript { .. }));
}

/// A spend of the escrow sealed by `sealer`, authorized by `signers`.
fn signed_spend(unsigned: UnsignedTransaction, sealer: &Party, signers: &[&Party]) -> Transaction {
    let keys: Vec<RistrettoPublicKeyBytes> = signers.iter().map(|p| p.bytes()).collect();
    let message = build::authorization_message(&unsigned, &sealer.bytes(), &keys);
    let authorizations = signers.iter().map(|p| build::sign_authorization(&p.secret, &message)).collect();
    build::seal(unsigned, authorizations, &sealer.secret)
}

fn spent_to(test: &mut TemplateTest, tx: Transaction, expected: (&RistrettoSecretKey, u64)) {
    let result = test.execute_expect_success(tx, vec![]);
    let diff = result.finalize.any_accept().unwrap();
    let outputs: Vec<_> = diff
        .up_iter()
        .filter(|(_, substate)| substate.substate_value().as_utxo().is_some_and(|u| u.output().is_some()))
        .map(|(id, _)| id.clone())
        .collect();
    assert_eq!(outputs.len(), 1);
    let expected_commitment: tari_template_lib_types::crypto::PedersenCommitmentBytes =
        tari_engine_types::crypto::commit_u64_amount(expected.0, expected.1).to_byte_type();
    assert_eq!(outputs[0], utxo_id(&expected_commitment), "the spender's output carries the escrow less the fee");
}

#[test]
fn sha_escrow_is_funded_exactly_and_claimed_with_the_preimage_before_its_epoch() {
    let mut test = TemplateTest::new_builtin_only();
    test.enable_fees();
    let (xtm, tari, claimant_seal) = (Party::random(), Party::random(), Party::random());
    let escrow = Escrow::from_spec(sha_spec(&xtm, &tari, 5)).unwrap();
    set_epoch(&mut test, 3);
    fund(&mut test, &escrow);

    let spend = build::spend_escrow(NETWORK, Epoch(4), &escrow, EscrowSpend::ShaClaim { preimage: &PREIMAGE }, xtm.bytes(), FEE, claimant_seal.bytes()).unwrap();
    let tx = signed_spend(spend.transaction, &claimant_seal, &[&xtm]);
    spent_to(&mut test, tx, (&spend.output_mask, AMOUNT - FEE));
}

#[test]
fn sha_claim_fails_at_its_epoch_without_the_key_or_preimage_and_the_builder_refuses_a_late_expiry() {
    let (xtm, tari, mallory, seal) = (Party::random(), Party::random(), Party::random(), Party::random());
    let escrow = Escrow::from_spec(sha_spec(&xtm, &tari, 5)).unwrap();
    // Lock admission admits the hash-lock leaf only from a transaction that expires before E.
    assert!(build::spend_escrow(NETWORK, Epoch(5), &escrow, EscrowSpend::ShaClaim { preimage: &PREIMAGE }, xtm.bytes(), FEE, seal.bytes()).is_err());

    let attempt = |epoch: u64, signer: &Party, preimage: &[u8; 32]| {
        let mut test = TemplateTest::new_builtin_only();
        test.enable_fees();
        set_epoch(&mut test, 3);
        fund(&mut test, &escrow);
        set_epoch(&mut test, epoch);
        let spend = build::spend_escrow(NETWORK, Epoch(4), &escrow, EscrowSpend::ShaClaim { preimage }, xtm.bytes(), FEE, seal.bytes()).unwrap();
        let tx = signed_spend(spend.transaction, &seal, &[signer]);
        test.try_execute(tx, vec![]).unwrap().finalize.is_accept()
    };
    assert!(attempt(4, &xtm, &PREIMAGE), "control: the claim succeeds at E − 1");
    assert!(!attempt(4, &mallory, &PREIMAGE), "the claim needs the xtmSeller's key");
    assert!(!attempt(4, &xtm, &[0u8; 32]), "the claim needs the preimage");
}

#[test]
fn refund_needs_the_epoch_and_the_funder_key() {
    let (xtm, tari, mallory) = (Party::random(), Party::random(), Party::random());
    let escrow = Escrow::from_spec(sha_spec(&xtm, &tari, 5)).unwrap();
    let attempt = |epoch: u64, signer: &Party| {
        let mut test = TemplateTest::new_builtin_only();
        test.enable_fees();
        set_epoch(&mut test, 3);
        fund(&mut test, &escrow);
        set_epoch(&mut test, epoch);
        let spend = build::spend_escrow(NETWORK, Epoch(epoch + 10), &escrow, EscrowSpend::Refund, tari.bytes(), FEE, signer.bytes()).unwrap();
        let tx = signed_spend(spend.transaction, signer, &[signer]);
        let result = test.try_execute(tx, vec![]).unwrap();
        result.finalize.is_accept()
    };
    assert!(!attempt(4, &tari), "no refund before E");
    assert!(attempt(5, &tari), "the funder refunds from E");
    assert!(!attempt(5, &mallory), "nobody else can");
}

#[test]
fn ptlc_claim_is_presigned_only_after_verification_and_reveals_t_when_completed() {
    let mut test = TemplateTest::new_builtin_only();
    test.enable_fees();
    let (xtm, tari, xtm_seal) = (Party::random(), Party::random(), Party::random());
    let escrow = Escrow::from_spec(ptlc_spec(&xtm, &tari, 50)).unwrap();
    set_epoch(&mut test, 3);
    fund(&mut test, &escrow);

    // The claimant (xtmSeller) builds the claim and asks for the pre-signature over it.
    let spend = build::spend_escrow(NETWORK, Epoch(40), &escrow, EscrowSpend::AdaptorClaim, xtm.bytes(), FEE, xtm_seal.bytes()).unwrap();
    let authorizers = [xtm.bytes(), tari.bytes()];
    let summary = inspect::summarize(&spend.transaction, &xtm_seal.public.as_bytes().try_into().unwrap(), &[
        xtm.public.as_bytes().try_into().unwrap(),
        tari.public.as_bytes().try_into().unwrap(),
    ]);
    let agreed = AgreedClaim {
        network: NETWORK,
        escrow: &escrow,
        claimant_seal_key: xtm_seal.public.as_bytes().try_into().unwrap(),
        claim_keys: [xtm.public.as_bytes().try_into().unwrap(), tari.public.as_bytes().try_into().unwrap()],
        fee_micro: FEE,
        max_epoch_at_most: 49,
    };
    assert_eq!(inspect::verify_claim_for_presign(&agreed, &summary), Vec::<String>::new());

    // The tariSeller pre-signs under T = t·G (t is the tariSeller's secret, revealed by its L1 swap).
    let t = RistrettoSecretKey::random(&mut rand::rng());
    let big_t = RistrettoPublicKey::from_secret_key(&t);
    let message = build::authorization_message(&spend.transaction, &xtm_seal.bytes(), &authorizers);
    let pre = adaptor::sign(&tari.secret, &big_t, &message);
    assert!(adaptor::verify(&pre, &tari.public, &big_t, &message));

    // ... t goes public on L1 ... the xtmSeller completes and claims.
    let mine = build::sign_authorization(&xtm.secret, &message);
    let completed = TransactionSignature::new(tari.bytes(), adaptor::complete(&pre, &t));
    let tx = build::seal(spend.transaction, vec![mine, completed.clone()], &xtm_seal.secret);
    assert!(tx.verify_all_signatures());
    spent_to(&mut test, tx, (&spend.output_mask, AMOUNT - FEE));
    assert_eq!(adaptor::extract(&pre, completed.signature()), Some(t), "the completed signature reveals t");
}

#[test]
fn the_presigner_refuses_every_claim_but_the_agreed_one() {
    let (xtm, tari, xtm_seal, mallory) = (Party::random(), Party::random(), Party::random(), Party::random());
    let escrow = Escrow::from_spec(ptlc_spec(&xtm, &tari, 50)).unwrap();
    let key = |p: &Party| -> [u8; 32] { p.public.as_bytes().try_into().unwrap() };
    let agreed = AgreedClaim {
        network: NETWORK,
        escrow: &escrow,
        claimant_seal_key: key(&xtm_seal),
        claim_keys: [key(&xtm), key(&tari)],
        fee_micro: FEE,
        max_epoch_at_most: 49,
    };
    let good = build::spend_escrow(NETWORK, Epoch(40), &escrow, EscrowSpend::AdaptorClaim, xtm.bytes(), FEE, xtm_seal.bytes()).unwrap();
    let check = |tx: &UnsignedTransaction, seal: &Party, signers: &[&Party]| {
        let summary = inspect::summarize(tx, &key(seal), &signers.iter().map(|p| key(p)).collect::<Vec<_>>());
        inspect::verify_claim_for_presign(&agreed, &summary)
    };
    assert!(check(&good.transaction, &xtm_seal, &[&xtm, &tari]).is_empty());

    let other_fee = build::spend_escrow(NETWORK, Epoch(40), &escrow, EscrowSpend::AdaptorClaim, xtm.bytes(), FEE + 1, xtm_seal.bytes()).unwrap();
    let long_lived = build::spend_escrow(NETWORK, Epoch(60), &escrow, EscrowSpend::AdaptorClaim, xtm.bytes(), FEE, xtm_seal.bytes()).unwrap();
    let refund_leaf = build::spend_escrow(NETWORK, Epoch(40), &escrow, EscrowSpend::Refund, xtm.bytes(), FEE, xtm_seal.bytes()).unwrap();
    // A claim that also drains an account the tariSeller's key owns: one more instruction, one more input.
    let escrow_utxo = tari_template_lib_types::UtxoAddress::new(TARI_TOKEN, (&escrow.commitment()).into());
    let extra = Transaction::builder(NETWORK, Epoch(40))
        .with_fee_instructions(good.transaction.fee_instructions().to_vec())
        .add_instruction(tari_ootle_transaction::Instruction::DropAllProofsInWorkspace)
        .add_input(TARI_TOKEN)
        .add_input(escrow_utxo)
        .build_unsigned();
    let mut extra_input = good.transaction.clone();
    extra_input.add_input(tari_ootle_common_types::InputDeclaration::write(tari_template_lib_types::ComponentAddress::from_array([9; 32])));

    for (name, tx, seal, signers) in [
        ("another fee", &other_fee.transaction, &xtm_seal, vec![&xtm, &tari]),
        ("a long expiry", &long_lived.transaction, &xtm_seal, vec![&xtm, &tari]),
        ("the refund leaf", &refund_leaf.transaction, &xtm_seal, vec![&xtm, &tari]),
        ("an extra instruction", &extra, &xtm_seal, vec![&xtm, &tari]),
        ("an extra input", &extra_input, &xtm_seal, vec![&xtm, &tari]),
        ("sealed by someone else", &good.transaction, &mallory, vec![&xtm, &tari]),
        ("a third authorizer", &good.transaction, &xtm_seal, vec![&xtm, &tari, &mallory]),
    ] {
        assert!(!check(tx, seal, &signers).is_empty(), "{name} must be refused");
    }
}

/// With the private lock-admission patch: the claims and refunds this crate builds are admitted, a griefer naming the
/// escrow is refused, and a hash-lock claim that could execute after E is refused.
#[cfg(feature = "private-lock-admission")]
#[test]
fn lock_admission_admits_the_built_spends_and_refuses_griefers() {
    use tari_ootle_transaction::{StealthLockRefusal, admit_stealth_input_lock};
    use tari_template_lib_types::{UtxoAddress, UtxoId};
    let (xtm, tari, seal, mallory) = (Party::random(), Party::random(), Party::random(), Party::random());
    let escrow = Escrow::from_spec(sha_spec(&xtm, &tari, 5)).unwrap();
    let address = UtxoAddress::new(TARI_TOKEN, UtxoId::from(&escrow.commitment()));
    let admit = |tx: &Transaction, epoch: u64| admit_stealth_input_lock(tx, &address, &escrow.authorization(), Epoch(epoch));

    let claim = build::spend_escrow(NETWORK, Epoch(4), &escrow, EscrowSpend::ShaClaim { preimage: &PREIMAGE }, xtm.bytes(), FEE, seal.bytes()).unwrap();
    assert_eq!(admit(&signed_spend(claim.transaction, &seal, &[&xtm]), 4), Ok(()));
    let refund = build::spend_escrow(NETWORK, Epoch(20), &escrow, EscrowSpend::Refund, tari.bytes(), FEE, tari.bytes()).unwrap();
    let refund = signed_spend(refund.transaction, &tari, &[&tari]);
    assert!(admit(&refund, 4).is_err(), "no refund lock before E");
    assert_eq!(admit(&refund, 5), Ok(()));

    let griefer = Transaction::builder(NETWORK, Epoch(4)).add_input(address.clone()).build_unsigned();
    assert_eq!(admit(&signed_spend(griefer, &mallory, &[&mallory]), 4), Err(StealthLockRefusal::NotSignedBySpendKey));
    // A hash-lock claim expiring at or after E (built by hand: the builder refuses it).
    let mut late = build::spend_escrow(NETWORK, Epoch(4), &escrow, EscrowSpend::ShaClaim { preimage: &PREIMAGE }, xtm.bytes(), FEE, seal.bytes()).unwrap().transaction;
    late.set_max_epoch(Epoch(5));
    assert!(matches!(admit(&signed_spend(late, &seal, &[&xtm]), 4), Err(StealthLockRefusal::EverySpendRefuted(_))));
}

/// Writes the cross-language fixture the protocol client's tests read (`OOTLE_SUBMARINE_WRITE_VECTORS=1`): the
/// unspendable-key input for a transcript hash, and pre-sign summaries with the Rust verdict, so the TypeScript
/// `unspendableKeyInput` and `verifyPtlcClaimForPresign` are checked against this crate on the same data.
#[test]
fn write_cross_language_vectors() {
    let Ok(path) = std::env::var("OOTLE_SUBMARINE_WRITE_VECTORS") else { return };
    let (xtm, tari, xtm_seal, mallory) = (Party::random(), Party::random(), Party::random(), Party::random());
    let spec = ptlc_spec(&xtm, &tari, 50);
    let escrow = Escrow::from_spec(spec.clone()).unwrap();
    let key = |p: &Party| -> [u8; 32] { p.public.as_bytes().try_into().unwrap() };
    let agreed = AgreedClaim {
        network: NETWORK,
        escrow: &escrow,
        claimant_seal_key: key(&xtm_seal),
        claim_keys: [key(&xtm), key(&tari)],
        fee_micro: FEE,
        max_epoch_at_most: 49,
    };
    let escrow_utxo = tari_template_lib_types::UtxoAddress::new(TARI_TOKEN, (&escrow.commitment()).into());
    let good = build::spend_escrow(NETWORK, Epoch(40), &escrow, EscrowSpend::AdaptorClaim, xtm.bytes(), FEE, xtm_seal.bytes()).unwrap();
    let extra = Transaction::builder(NETWORK, Epoch(40))
        .with_fee_instructions(good.transaction.fee_instructions().to_vec())
        .add_instruction(tari_ootle_transaction::Instruction::DropAllProofsInWorkspace)
        .add_input(TARI_TOKEN)
        .add_input(escrow_utxo.clone())
        .build_unsigned();
    let cases: Vec<(&str, UnsignedTransaction, &Party, Vec<&Party>)> = vec![
        ("agreed", good.transaction.clone(), &xtm_seal, vec![&xtm, &tari]),
        ("another fee", build::spend_escrow(NETWORK, Epoch(40), &escrow, EscrowSpend::AdaptorClaim, xtm.bytes(), FEE + 1, xtm_seal.bytes()).unwrap().transaction, &xtm_seal, vec![&xtm, &tari]),
        ("a long expiry", build::spend_escrow(NETWORK, Epoch(60), &escrow, EscrowSpend::AdaptorClaim, xtm.bytes(), FEE, xtm_seal.bytes()).unwrap().transaction, &xtm_seal, vec![&xtm, &tari]),
        ("the refund leaf", build::spend_escrow(NETWORK, Epoch(40), &escrow, EscrowSpend::Refund, xtm.bytes(), FEE, xtm_seal.bytes()).unwrap().transaction, &xtm_seal, vec![&xtm, &tari]),
        ("an extra instruction", extra, &xtm_seal, vec![&xtm, &tari]),
        ("sealed by someone else", good.transaction.clone(), &mallory, vec![&xtm, &tari]),
        ("a third authorizer", good.transaction.clone(), &xtm_seal, vec![&xtm, &tari, &mallory]),
    ];
    let cases: Vec<_> = cases
        .into_iter()
        .map(|(name, tx, seal, signers)| {
            let summary = inspect::summarize(&tx, &key(seal), &signers.iter().map(|p| key(p)).collect::<Vec<_>>());
            let reasons = inspect::verify_claim_for_presign(&agreed, &summary);
            serde_json::json!({ "name": name, "summary": summary, "rustAccepts": reasons.is_empty(), "rustReasons": reasons })
        })
        .collect();
    let fixture = serde_json::json!({
        "generatedBy": "tools/ootle-submarine tests/engine.rs write_cross_language_vectors",
        "transcriptHash": spec.transcript_hash,
        "unspendableKeyInputHex": hex::encode(ootle_submarine::codec::unspendable_key_input(&spec.transcript_hash).unwrap()),
        "escrow": ootle_submarine::codec::EscrowSummary::from(&escrow),
        "agreed": {
            "network": NETWORK,
            "currentFormatVersion": 2,
            "tariResourceHex": hex::encode(TARI_TOKEN.as_bytes()),
            "escrowCommitmentHex": hex::encode(escrow.commitment().as_bytes()),
            "escrowSubstateId": tari_engine_types::substate::SubstateId::from(escrow_utxo).to_string(),
            "tariResourceSubstateId": tari_engine_types::substate::SubstateId::from(TARI_TOKEN).to_string(),
            "adaptorLeafHashHex": hex::encode(Escrow::leaf_hash(escrow.claim_leaf()).as_slice()),
            "claimantSealKeyHex": hex::encode(key(&xtm_seal)),
            "claimKeysHex": [hex::encode(key(&xtm)), hex::encode(key(&tari))],
            "feeMicro": FEE.to_string(),
            "maxEpochAtMost": 49
        },
        "cases": cases,
    });
    std::fs::write(path, serde_json::to_string_pretty(&fixture).unwrap()).unwrap();
}
