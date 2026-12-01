//! Transaction builders for the Ootle leg. Each returns an UNSIGNED transaction; signing is separate (see
//! [`authorization_message`] and [`seal`]) so a counterparty can pre-sign the exact transaction before it is sealed.
//!
//! Every escrow spend has one shape, the one `verifyPtlcClaimForPresign` accepts:
//!   fee instructions: [StealthTransfer(escrow → one key-path output, fee revealed), take the fee, pay it]
//!   declared inputs:  the stealth TARI resource and the escrow UTXO
//!   main instructions: none
//! so the spend pays its own fee from the escrow and touches nothing else.

use ootle_byte_type::ToByteType;
use tari_crypto::{
    keys::{PublicKey, SecretKey},
    ristretto::{RistrettoPublicKey, RistrettoSecretKey},
};
use tari_ootle_common_types::Epoch;
use tari_ootle_transaction::{
    AuthorizationContext,
    AuthorizerSet,
    Transaction,
    TransactionMessage,
    TransactionSignature,
    UnsignedTransaction,
    args,
};
use tari_ootle_wallet_crypto::{
    MaskAndValue,
    OutputWitness,
    StealthInputWitness,
    StealthOutputWitness,
    stealth::{create_transfer_statement, script_path_witness_with_data},
};
use tari_template_lib_types::{
    Amount,
    ComponentAddress,
    EncryptedData,
    UtxoAddress,
    bytes::Bytes,
    constants::TARI_TOKEN,
    crypto::{RistrettoPublicKeyBytes, UtxoTag},
    stealth::{RevealedOutput, SpendAuthorization, SpendCondition},
};

use crate::{Error, codec::Escrow};

const FEE_BUCKET: &str = "fees";
const ESCROW_FUNDS: &str = "escrow_funds";

/// An output's witness with a fresh, random mask. Nothing scans for it: the spender records the mask.
fn fresh_output(amount: u64, auth: SpendAuthorization) -> StealthOutputWitness {
    let mask = RistrettoSecretKey::random(&mut rand::rng());
    let nonce = RistrettoPublicKey::from_secret_key(&RistrettoSecretKey::random(&mut rand::rng()));
    StealthOutputWitness {
        witness: OutputWitness {
            amount,
            mask,
            sender_public_nonce: nonce,
            minimum_value_promise: 0,
            encrypted_data: EncryptedData::try_from(vec![0; EncryptedData::min_size()]).expect("minimum size"),
            resource_view_key: None,
        },
        auth,
        tag: UtxoTag::new(0),
    }
}

/// The stealth transfer that creates the escrow from `amount + fee` revealed TARI (a faucet or account bucket), with
/// `fee` revealed again to `fee_receiver` so the same transaction can pay its fee from it. Its output carries the
/// transcript mask, so its commitment is exactly [`Escrow::commitment`].
pub fn escrow_funding_statement(
    escrow: &Escrow,
    fee: u64,
    fee_receiver: RistrettoPublicKeyBytes,
) -> Result<tari_template_lib_types::stealth::StealthTransferStatement, Error> {
    let output = StealthOutputWitness {
        witness: OutputWitness {
            amount: escrow.amount,
            mask: escrow.mask.clone(),
            sender_public_nonce: RistrettoPublicKey::from_secret_key(&RistrettoSecretKey::random(&mut rand::rng())),
            minimum_value_promise: 0,
            encrypted_data: EncryptedData::try_from(vec![0; EncryptedData::min_size()]).expect("minimum size"),
            resource_view_key: None,
        },
        auth: escrow.authorization(),
        tag: UtxoTag::new(0),
    };
    let revealed = (fee > 0).then(|| RevealedOutput::new(Amount::from(fee), fee_receiver));
    create_transfer_statement(std::iter::empty(), Amount::from(escrow.amount + fee), [&output], revealed)
        .map_err(|e| Error::Build(e.to_string()))
}

/// Funds the escrow from an account's revealed TARI. The escrow output carries the transcript mask, so its
/// commitment is exactly [`Escrow::commitment`]; its fee is paid from the same account, up to `max_fee`.
pub fn fund_from_account(
    network: u8,
    max_epoch: Epoch,
    escrow: &Escrow,
    account: ComponentAddress,
    max_fee: u64,
) -> Result<UnsignedTransaction, Error> {
    let output = StealthOutputWitness {
        witness: OutputWitness {
            amount: escrow.amount,
            mask: escrow.mask.clone(),
            sender_public_nonce: RistrettoPublicKey::from_secret_key(&RistrettoSecretKey::random(&mut rand::rng())),
            minimum_value_promise: 0,
            encrypted_data: EncryptedData::try_from(vec![0; EncryptedData::min_size()]).expect("minimum size"),
            resource_view_key: None,
        },
        auth: escrow.authorization(),
        tag: UtxoTag::new(0),
    };
    let statement = create_transfer_statement(std::iter::empty(), Amount::from(escrow.amount), [&output], None)
        .map_err(|e| Error::Build(e.to_string()))?;
    Ok(Transaction::builder(network, max_epoch)
        .pay_fee_from_component(account, Amount::from(max_fee))
        .call_method(account, "withdraw", args![TARI_TOKEN, Amount::from(escrow.amount)])
        .put_last_instruction_output_on_workspace(ESCROW_FUNDS)
        .stealth_transfer_with_input_bucket(TARI_TOKEN, statement, ESCROW_FUNDS)
        .build_unsigned())
}

/// Which leaf an escrow spend reveals, with its witness data.
pub enum EscrowSpend<'a> {
    /// sha: the claim leaf with the preimage. The transaction expires at E − 1, as lock admission requires.
    ShaClaim { preimage: &'a [u8; 32] },
    /// ptlc: the 2-of-2 adaptor leaf (no data).
    AdaptorClaim,
    /// The funder's refund leaf, from E.
    Refund,
}

/// A spend of the escrow, and the mask of the output it pays to (record it to spend that output later).
pub struct BuiltSpend {
    pub transaction: UnsignedTransaction,
    pub output_mask: RistrettoSecretKey,
    pub output_amount: u64,
}

/// Spends the escrow by one leaf to a key-path output owned by `to`, paying `fee` from the escrow to the seal
/// signer `fee_receiver` (whose badge the seal puts in scope).
pub fn spend_escrow(
    network: u8,
    max_epoch: Epoch,
    escrow: &Escrow,
    spend: EscrowSpend<'_>,
    to: RistrettoPublicKeyBytes,
    fee: u64,
    fee_receiver: RistrettoPublicKeyBytes,
) -> Result<BuiltSpend, Error> {
    if fee == 0 || fee >= escrow.amount {
        return Err(Error::Invalid("fee", "must be positive and less than the escrowed amount".into()));
    }
    let (leaf, data): (&SpendCondition, Vec<u8>) = match spend {
        EscrowSpend::ShaClaim { preimage } => {
            if max_epoch.as_u64() >= escrow.spec.escrow_epoch {
                return Err(Error::Invalid(
                    "maxEpoch",
                    "a hash-lock claim must expire before the escrow epoch (lock admission refuses it otherwise)".into(),
                ));
            }
            (escrow.claim_leaf(), preimage.to_vec())
        },
        EscrowSpend::AdaptorClaim => (escrow.claim_leaf(), vec![]),
        EscrowSpend::Refund => (escrow.refund_leaf(), vec![]),
    };
    let (witness, root) =
        script_path_witness_with_data(&escrow.conditions, leaf, Bytes::from_vec(data)).map_err(|e| Error::Build(e.to_string()))?;
    if root != escrow.condition_root {
        return Err(Error::Build("the witness root is not the escrow's".into()));
    }
    let input = StealthInputWitness::with_script_path(MaskAndValue::new(escrow.amount, escrow.mask.clone()), witness, root);
    let output = fresh_output(escrow.amount - fee, SpendAuthorization::Key(to));
    let statement = create_transfer_statement(
        [input],
        Amount::zero(),
        [&output],
        Some(RevealedOutput::new(Amount::from(fee), fee_receiver)),
    )
    .map_err(|e| Error::Build(e.to_string()))?;
    let transaction = Transaction::builder(network, max_epoch)
        .with_fee_instructions_builder(|builder| {
            builder
                .stealth_transfer(TARI_TOKEN, statement)
                .put_last_instruction_output_on_workspace(FEE_BUCKET)
                .pay_fee_from_bucket(FEE_BUCKET)
        })
        .add_input(TARI_TOKEN)
        .add_input(UtxoAddress::new(TARI_TOKEN, (&escrow.commitment()).into()))
        .build_unsigned();
    Ok(BuiltSpend {
        transaction,
        output_mask: output.witness.mask,
        output_amount: escrow.amount - fee,
    })
}

/// The message every authorization of `transaction` signs, for the seal signer and authorizer set.
pub fn authorization_message(
    transaction: &UnsignedTransaction,
    seal_signer: &RistrettoPublicKeyBytes,
    authorizers: &[RistrettoPublicKeyBytes],
) -> TransactionMessage {
    let set: AuthorizerSet = authorizers.iter().copied().collect();
    TransactionSignature::create_message(AuthorizationContext::new(seal_signer, &set), transaction.body())
}

/// An ordinary authorization by `secret` over `message`.
pub fn sign_authorization(secret: &RistrettoSecretKey, message: &TransactionMessage) -> TransactionSignature {
    TransactionSignature::new(
        RistrettoPublicKey::from_secret_key(secret).to_byte_type(),
        tari_ootle_transaction::TRANSACTION_SIGNING_CONTEXT.sign(secret, message),
    )
}

/// Attaches the authorizations and seals.
pub fn seal(transaction: UnsignedTransaction, authorizations: Vec<TransactionSignature>, seal_secret: &RistrettoSecretKey) -> Transaction {
    transaction.with_signatures(authorizations).seal(seal_secret)
}
