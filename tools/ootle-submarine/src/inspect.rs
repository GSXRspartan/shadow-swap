//! Decoding a claim transaction into the summary the pre-signer checks, and the check itself.
//!
//! The same summary shape is `ClaimTransactionSummary` in `packages/protocol-client/src/submarine/verify.ts`, and
//! [`verify_claim_for_presign`] is `verifyPtlcClaimForPresign`; `tests/engine.rs` checks that both reach the same
//! verdict on the same transactions.

use serde::Serialize;
use tari_ootle_transaction::{Instruction, ResourceAddressRef, UnsignedTransaction};
use tari_template_lib_types::{
    UtxoId,
    constants::TARI_TOKEN,
    stealth::SpendWitness,
};
use tari_engine_types::stealth::condition_leaf_hash;

use crate::codec::Escrow;

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct InputSummary {
    pub commitment_hex: String,
    pub witness: WitnessSummary,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(tag = "kind")]
pub enum WitnessSummary {
    KeyPath,
    #[serde(rename_all = "camelCase")]
    ScriptPath { leaf_hash_hex: String, data_hex: String },
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(tag = "kind")]
pub enum InstructionSummary {
    #[serde(rename_all = "camelCase")]
    StealthTransfer {
        resource_hex: String,
        inputs: Vec<InputSummary>,
        /// µT, as a decimal string (a bigint in TypeScript).
        revealed_input_micro: String,
        revealed_output_micro: String,
        stealth_output_count: usize,
        input_bucket: Option<String>,
    },
    PutLastInstructionOutputOnWorkspace { key: String },
    PayFeeFromBucket { bucket: String },
    Other { name: String },
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClaimTransactionSummary {
    pub network: u8,
    pub format_version: u8,
    pub seal_signer_hex: String,
    pub authorizer_keys_hex: Vec<String>,
    pub min_epoch: Option<u64>,
    pub max_epoch: u64,
    pub declared_inputs: Vec<String>,
    pub fee_instructions: Vec<InstructionSummary>,
    pub instructions: Vec<InstructionSummary>,
}

fn summarize_instruction(instruction: &Instruction) -> InstructionSummary {
    match instruction {
        Instruction::StealthTransfer {
            resource_address_ref,
            statement,
            revealed_input_bucket,
        } => InstructionSummary::StealthTransfer {
            resource_hex: match resource_address_ref {
                ResourceAddressRef::Address(address) => hex::encode(address.as_bytes()),
                ResourceAddressRef::Workspace(id) => format!("workspace:{id:?}"),
            },
            inputs: statement
                .inputs_statement
                .inputs
                .iter()
                .map(|input| InputSummary {
                    commitment_hex: hex::encode(input.commitment.as_bytes()),
                    witness: match &input.witness {
                        SpendWitness::KeyPath => WitnessSummary::KeyPath,
                        SpendWitness::ScriptPath { leaf, data, .. } => WitnessSummary::ScriptPath {
                            leaf_hash_hex: hex::encode(condition_leaf_hash(leaf).as_slice()),
                            data_hex: hex::encode(data.as_slice()),
                        },
                    },
                })
                .collect(),
            revealed_input_micro: statement.inputs_statement.revealed_amount.to_string(),
            revealed_output_micro: statement
                .outputs_statement
                .revealed_output
                .as_ref()
                .map_or_else(|| "0".to_string(), |r| r.amount.to_string()),
            stealth_output_count: statement.outputs_statement.outputs.len(),
            input_bucket: revealed_input_bucket.as_ref().map(|b| format!("{b:?}")),
        },
        Instruction::PutLastInstructionOutputOnWorkspace { key } => {
            InstructionSummary::PutLastInstructionOutputOnWorkspace { key: key.to_string() }
        },
        Instruction::PayFeeFromBucket { bucket } => InstructionSummary::PayFeeFromBucket {
            bucket: bucket_key(&format!("{bucket:?}")),
        },
        other => InstructionSummary::Other {
            name: format!("{other:?}").split([' ', '{', '(']).next().unwrap_or("?").to_string(),
        },
    }
}

/// `WorkspaceOffsetId { id: 3, offset: None }` → "3"; an offset makes it "3:1" so it never equals a plain key.
fn bucket_key(debug: &str) -> String {
    let id = debug
        .split("id: ")
        .nth(1)
        .and_then(|rest| rest.split([',', ' ', '}']).next())
        .unwrap_or("?");
    match debug.split("offset: ").nth(1) {
        Some(rest) if rest.starts_with("Some") => format!("{id}:offset"),
        _ => id.to_string(),
    }
}

/// The summary of `transaction`, as the claimant would seal it with `seal_signer` and `authorizers`.
pub fn summarize(
    transaction: &UnsignedTransaction,
    seal_signer: &[u8; 32],
    authorizers: &[[u8; 32]],
) -> ClaimTransactionSummary {
    ClaimTransactionSummary {
        network: transaction.network(),
        format_version: match transaction.schema() {
            tari_ootle_transaction::SchemaVersion::V1 => 1,
            tari_ootle_transaction::SchemaVersion::V2 => 2,
        },
        seal_signer_hex: hex::encode(seal_signer),
        authorizer_keys_hex: authorizers.iter().map(hex::encode).collect(),
        min_epoch: transaction.body().min_epoch().map(|e| e.as_u64()),
        max_epoch: transaction.body().max_epoch().as_u64(),
        declared_inputs: transaction.inputs().iter().map(|i| i.substate_id.to_string()).collect(),
        fee_instructions: transaction.fee_instructions().iter().map(summarize_instruction).collect(),
        instructions: transaction.instructions().iter().map(summarize_instruction).collect(),
    }
}

/// What the pre-signer agreed to sign, derived from the escrow and the transcript.
pub struct AgreedClaim<'a> {
    pub network: u8,
    pub escrow: &'a Escrow,
    pub claimant_seal_key: [u8; 32],
    pub claim_keys: [[u8; 32]; 2],
    pub fee_micro: u64,
    pub max_epoch_at_most: u64,
}

/// `verifyPtlcClaimForPresign`, in Rust: the reasons the claim is not exactly the agreed one (empty: sign it).
pub fn verify_claim_for_presign(agreed: &AgreedClaim<'_>, tx: &ClaimTransactionSummary) -> Vec<String> {
    let mut reasons = Vec::new();
    let escrow_commitment = hex::encode(agreed.escrow.commitment().as_bytes());
    let leaf_hash = hex::encode(Escrow::leaf_hash(agreed.escrow.claim_leaf()).as_slice());
    if tx.network != agreed.network {
        reasons.push("the claim is for another network".into());
    }
    if tx.format_version != 2 {
        reasons.push(format!("the claim uses transaction format {}", tx.format_version));
    }
    if tx.seal_signer_hex != hex::encode(agreed.claimant_seal_key) {
        reasons.push("the claim is not sealed by the claimant".into());
    }
    let mut authorizers = tx.authorizer_keys_hex.clone();
    authorizers.sort();
    let mut expected: Vec<String> = agreed.claim_keys.iter().map(hex::encode).collect();
    expected.sort();
    if authorizers != expected {
        reasons.push("the claim is not authorized by exactly the two claim-leaf keys".into());
    }
    if tx.min_epoch.is_some_and(|min| min > tx.max_epoch) {
        reasons.push("the claim can never execute".into());
    }
    if tx.max_epoch > agreed.max_epoch_at_most {
        reasons.push(format!("the claim stays valid until epoch {}", tx.max_epoch));
    }
    let escrow_utxo = tari_template_lib_types::UtxoAddress::new(TARI_TOKEN, UtxoId::from(&agreed.escrow.commitment()));
    let mut inputs = tx.declared_inputs.clone();
    inputs.sort();
    let mut expected_inputs = vec![
        tari_engine_types::substate::SubstateId::from(escrow_utxo).to_string(),
        tari_engine_types::substate::SubstateId::from(TARI_TOKEN).to_string(),
    ];
    expected_inputs.sort();
    if inputs != expected_inputs {
        reasons.push("the claim declares inputs other than the escrow and the TARI resource".into());
    }
    if !tx.instructions.is_empty() {
        reasons.push("the claim carries instructions beyond paying its fee from the escrow".into());
    }
    match tx.fee_instructions.as_slice() {
        [
            InstructionSummary::StealthTransfer {
                resource_hex,
                inputs,
                revealed_input_micro,
                revealed_output_micro,
                stealth_output_count,
                input_bucket,
            },
            InstructionSummary::PutLastInstructionOutputOnWorkspace { key },
            InstructionSummary::PayFeeFromBucket { bucket },
        ] => {
            if *resource_hex != hex::encode(TARI_TOKEN.as_bytes()) {
                reasons.push("the claim transfers another resource".into());
            }
            if input_bucket.is_some() {
                reasons.push("the claim transfer draws on a workspace bucket".into());
            }
            if revealed_input_micro != "0" {
                reasons.push("the claim transfer takes revealed funds".into());
            }
            if *revealed_output_micro != agreed.fee_micro.to_string() {
                reasons.push(format!("the claim reveals {revealed_output_micro} for its fee, not the agreed {}", agreed.fee_micro));
            }
            if *stealth_output_count != 1 {
                reasons.push("the claim pays to more than one output".into());
            }
            match inputs.as_slice() {
                [input] => {
                    if input.commitment_hex != escrow_commitment {
                        reasons.push("the claim spends another output".into());
                    }
                    match &input.witness {
                        WitnessSummary::ScriptPath { leaf_hash_hex, data_hex } if *leaf_hash_hex == leaf_hash => {
                            if !data_hex.is_empty() {
                                reasons.push("the claim carries witness data the adaptor leaf does not take".into());
                            }
                        },
                        _ => reasons.push("the claim does not spend the escrow by its adaptor leaf".into()),
                    }
                },
                _ => reasons.push("the claim transfer does not spend exactly the escrow".into()),
            }
            if *bucket != *key {
                reasons.push("the claim pays its fee from another bucket".into());
            }
        },
        _ => reasons.push("the claim fee instructions are not [escrow transfer, take the revealed fee, pay it]".into()),
    }
    reasons
}
