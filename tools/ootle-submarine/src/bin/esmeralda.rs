//! `ootle-submarine-esmeralda` — the step interface for the Esmeralda testnet.
//!
//! Provides the same `step` subcommand as `ootle-submarine-localnet`, but runs against
//! `Network::Esmeralda` and verifies the connected network before any action. No throwaway
//! scenarios; every key comes from a file provided by the caller.
//!
//! **Lock-admission gate.** This binary does NOT enforce the application-level `CONSENSUS_UNSAFE`
//! gate. That gate lives in `tools/l1-companion/esmeralda-agent.mjs`, which checks it before
//! calling any write step. This binary should only be invoked by the agent after the gate is
//! lifted by a reviewed upstream release that activates lock admission on Esmeralda.
//!
//!   ootle-submarine-esmeralda <indexer-url> step epoch
//!   ootle-submarine-esmeralda <indexer-url> step new-key   <out>
//!   ootle-submarine-esmeralda <indexer-url> step new-wallet <out>
//!   ootle-submarine-esmeralda <indexer-url> step spec       <spec.json>
//!   ootle-submarine-esmeralda <indexer-url> step fund       <spec.json> <wallet.json> <max_epoch>
//!   ootle-submarine-esmeralda <indexer-url> step claim-sha  <spec.json> <preimage_hex> <claim_key.json> <max_epoch> <fee_micro>
//!   ootle-submarine-esmeralda <indexer-url> step refund     <spec.json> <refund_key.json> <max_epoch> <fee_micro>
//!   ootle-submarine-esmeralda <indexer-url> step escrow-observe <spec.json>
//!   ootle-submarine-esmeralda <indexer-url> step escrow-state   <spec.json>
//!   ootle-submarine-esmeralda <indexer-url> step find-spend     <commitment_hex> <stop_at_tx_id>
//!   ootle-submarine-esmeralda <indexer-url> step read-witness    <tx_id>

use std::{fs, process::ExitCode};

use ootle_byte_type::ToByteType;
use ootle_rs::{
    Network,
    TransactionRequest,
    builtin_templates::{UnsignedTransactionBuilder, faucet::IFaucet},
    key_provider::PrivateKeyProvider,
    keys::OotleSecretKey,
    provider::{IndexerProvider, Provider, ProviderBuilder, WalletProvider},
    stealth::SignatureRequirements,
    wallet::OotleWallet,
};
use serde::{Deserialize, Serialize};
use tari_crypto::{
    keys::{PublicKey, SecretKey},
    ristretto::{RistrettoPublicKey, RistrettoSecretKey},
    tari_utilities::ByteArray,
};
use tari_indexer_client::rest_api_client::IndexerRestApiClient;
use tari_ootle_common_types::Epoch;
use tari_ootle_transaction::{Instruction, Transaction, TransactionId};
use tari_template_lib_types::{UtxoAddress, constants::TARI_TOKEN, crypto::RistrettoPublicKeyBytes, stealth::SpendWitness};
use ootle_submarine::{
    build::{self, EscrowSpend},
    codec::{Escrow, EscrowSummary},
};

const NETWORK: Network = Network::Esmeralda;

type Res<T> = Result<T, String>;

fn err<E: std::fmt::Debug>(context: &str) -> impl FnOnce(E) -> String + '_ {
    move |e| format!("{context}: {e:?}")
}

#[derive(Clone, Serialize, Deserialize)]
struct Key(String);

impl Key {
    fn random() -> Self {
        Self(hex::encode(RistrettoSecretKey::random(&mut rand::rng()).as_bytes()))
    }

    fn secret(&self) -> RistrettoSecretKey {
        RistrettoSecretKey::from_canonical_bytes(&hex::decode(&self.0).unwrap()).unwrap()
    }

    fn public(&self) -> RistrettoPublicKey {
        RistrettoPublicKey::from_secret_key(&self.secret())
    }

    fn bytes(&self) -> RistrettoPublicKeyBytes {
        self.public().to_byte_type()
    }

    fn hex(&self) -> String {
        hex::encode(self.public().as_bytes())
    }
}

#[derive(Serialize, Deserialize)]
struct WalletKeys {
    account: Key,
    view: Key,
}

fn read_json<T: for<'de> Deserialize<'de>>(path: &str) -> Res<T> {
    serde_json::from_str(&fs::read_to_string(path).map_err(err(path))?).map_err(err(path))
}

fn keypair_file(path: &str) -> Res<Key> {
    #[derive(Deserialize)]
    struct K {
        secret: String,
    }
    Ok(Key(read_json::<K>(path)?.secret))
}

async fn connect(url: &str, keys: Option<&(Key, Key)>) -> Res<(IndexerProvider<OotleWallet>, (Key, Key))> {
    let keys = keys.cloned().unwrap_or_else(|| (Key::random(), Key::random()));
    let signer = PrivateKeyProvider::new(OotleSecretKey::new(NETWORK, keys.0.secret(), keys.1.secret()));
    let provider = ProviderBuilder::new()
        .with_network(NETWORK)
        .wallet(OotleWallet::from(signer))
        .connect(url)
        .await
        .map_err(err("connect to the indexer"))?;
    let network = provider.get_network().await.map_err(err("get network"))?;
    if network != NETWORK {
        return Err(format!(
            "refusing to run against {network:?}: this binary is for Esmeralda only; \
             the app gate (CONSENSUS_UNSAFE) must be lifted before any escrow is funded"
        ));
    }
    Ok((provider, keys))
}

async fn epoch(provider: &IndexerProvider<OotleWallet>) -> Res<u64> {
    Ok(provider.get_epoch().await.map_err(err("epoch"))?.as_u64())
}

async fn fund(provider: &mut IndexerProvider<OotleWallet>, escrow: &Escrow, max_epoch: u64) -> Res<String> {
    let receiver = *provider.default_signer_address().account_public_key();
    let statement = build::escrow_funding_statement(escrow, 20_000, receiver).map_err(err("statement"))?;
    let unsigned = IFaucet::new(provider, Epoch(max_epoch))
        .take_faucet_funds()
        .into_stealth_transfer(statement)
        .and_pay_fee_from_revealed_output()
        .prepare()
        .await
        .map_err(err("prepare funding"))?;
    let authorizer = provider.wallet().stealth_authorizer(SignatureRequirements::account_key_seal());
    let tx = TransactionRequest::default()
        .with_transaction(unsigned)
        .build(&authorizer)
        .await
        .map_err(err("sign funding"))?;
    submit(provider, tx, "fund escrow").await
}

async fn submit(provider: &mut IndexerProvider<OotleWallet>, tx: Transaction, label: &str) -> Res<String> {
    let pending = provider.send_transaction(tx).await.map_err(err(label))?;
    let id = pending.tx_id().to_string();
    let outcome = pending.watch().await.map_err(err(label))?;
    let receipt = pending.get_receipt().await.map_err(err(label))?;
    eprintln!("   {label}: {id} → {outcome:?} (epoch {}, fees {})", receipt.epoch, receipt.fee_receipt.total_fees_paid());
    if format!("{outcome:?}").contains("Commit") && !format!("{:?}", receipt.outcome).contains("Reject") {
        Ok(id)
    } else {
        Err(format!("{label} did not commit: {outcome:?} / {:?}", receipt.outcome))
    }
}

async fn spend_with_fee(
    provider: &mut IndexerProvider<OotleWallet>,
    escrow: &Escrow,
    leaf: EscrowSpend<'_>,
    max_epoch: u64,
    to: &Key,
    sealer: &Key,
    signers: &[&Key],
    label: &str,
    fee: u64,
) -> Res<String> {
    let built = build::spend_escrow(NETWORK.as_byte(), Epoch(max_epoch), escrow, leaf, to.bytes(), fee, sealer.bytes())
        .map_err(err("build spend"))?;
    let keys: Vec<RistrettoPublicKeyBytes> = signers.iter().map(|k| k.bytes()).collect();
    let message = build::authorization_message(&built.transaction, &sealer.bytes(), &keys);
    let authorizations = signers.iter().map(|k| build::sign_authorization(&k.secret(), &message)).collect();
    submit(provider, build::seal(built.transaction, authorizations, &sealer.secret()), label).await
}

async fn committed_spend(url: &str, id: &str) -> Res<Vec<u8>> {
    let client = IndexerRestApiClient::connect(url).map_err(err("indexer client"))?;
    let id = TransactionId::from_hex(id).map_err(err("transaction id"))?;
    let entry = client.get_transaction(id).await.map_err(err("get transaction"))?.transaction;
    entry
        .transaction
        .fee_instructions()
        .iter()
        .find_map(|i| match i {
            Instruction::StealthTransfer { statement, .. } => statement.inputs_statement.inputs.iter().find_map(
                |input| match &input.witness {
                    SpendWitness::ScriptPath { data, .. } => Some(data.as_slice().to_vec()),
                    SpendWitness::KeyPath => None,
                },
            ),
            _ => None,
        })
        .ok_or("the committed transaction spends no escrow by a leaf")
        .map_err(|e| e.to_string())
}

async fn step(url: &str, args: &[&str]) -> Res<serde_json::Value> {
    match args {
        ["new-key", out] => {
            let key = Key::random();
            fs::write(out, serde_json::json!({ "secret": key.0, "public": key.hex() }).to_string())
                .map_err(err(out))?;
            Ok(serde_json::json!({ "public": key.hex() }))
        },
        ["new-wallet", out] => {
            let keys = WalletKeys { account: Key::random(), view: Key::random() };
            fs::write(out, serde_json::to_string(&keys).unwrap()).map_err(err(out))?;
            Ok(serde_json::json!({ "account": keys.account.hex() }))
        },
        ["epoch"] => {
            let (provider, _) = connect(url, None).await?;
            Ok(serde_json::json!({ "indexerEpoch": epoch(&provider).await? }))
        },
        ["spec", spec] => {
            let escrow = Escrow::from_spec(read_json(spec)?).map_err(err("escrow"))?;
            Ok(serde_json::to_value(EscrowSummary::from(&escrow)).unwrap())
        },
        ["fund", spec, wallet, max_epoch] => {
            let escrow = Escrow::from_spec(read_json(spec)?).map_err(err("escrow"))?;
            let keys: WalletKeys = read_json(wallet)?;
            let (mut provider, _) = connect(url, Some(&(keys.account, keys.view))).await?;
            let id = fund(&mut provider, &escrow, max_epoch.parse().map_err(err("max_epoch"))?).await?;
            Ok(serde_json::json!({ "txId": id, "commitmentHex": hex::encode(escrow.commitment().as_bytes()) }))
        },
        ["claim-sha", spec, preimage, claim_key, max_epoch, fee] => {
            let escrow = Escrow::from_spec(read_json(spec)?).map_err(err("escrow"))?;
            let preimage: [u8; 32] = hex::decode(preimage)
                .map_err(err("preimage"))?
                .try_into()
                .map_err(|_| "preimage must be 32 bytes".to_string())?;
            let claim = keypair_file(claim_key)?;
            let (mut provider, _) = connect(url, None).await?;
            let seal = Key::random();
            let fee = fee.parse().map_err(err("fee"))?;
            let id = spend_with_fee(
                &mut provider,
                &escrow,
                EscrowSpend::ShaClaim { preimage: &preimage },
                max_epoch.parse().map_err(err("max_epoch"))?,
                &claim,
                &seal,
                &[&claim],
                "claim",
                fee,
            )
            .await?;
            Ok(serde_json::json!({ "txId": id }))
        },
        ["refund", spec, refund_key, max_epoch, fee] => {
            let escrow = Escrow::from_spec(read_json(spec)?).map_err(err("escrow"))?;
            let refund = keypair_file(refund_key)?;
            let (mut provider, _) = connect(url, None).await?;
            let fee = fee.parse().map_err(err("fee"))?;
            let id = spend_with_fee(
                &mut provider,
                &escrow,
                EscrowSpend::Refund,
                max_epoch.parse().map_err(err("max_epoch"))?,
                &refund,
                &refund,
                &[&refund],
                "refund",
                fee,
            )
            .await?;
            Ok(serde_json::json!({ "txId": id }))
        },
        ["find-spend", commitment_hex, stop_at] => {
            use tari_indexer_client::types::ListRecentTransactionsRequest;
            let client = IndexerRestApiClient::connect(url).map_err(err("indexer client"))?;
            let wanted = commitment_hex.to_lowercase();
            let stop_at = stop_at.to_lowercase();
            let mut entries = Vec::new();
            let mut last_id = None;
            let mut newest: Option<String> = None;
            'pages: loop {
                let page = client
                    .list_recent_transactions(ListRecentTransactionsRequest { limit: Some(100), last_id, source: None })
                    .await
                    .map_err(err("recent transactions"))?;
                let n = page.transactions.len();
                last_id = page.transactions.last().map(|e| e.transaction_id);
                for entry in page.transactions {
                    let id = entry.transaction_id.to_string();
                    newest.get_or_insert_with(|| id.clone());
                    if id == stop_at {
                        entries.push(entry);
                        break 'pages;
                    }
                    entries.push(entry);
                }
                if n < 100 {
                    break;
                }
            }
            for entry in entries {
                for instruction in entry.transaction.fee_instructions().iter().chain(entry.transaction.instructions()) {
                    if let Instruction::StealthTransfer { statement, .. } = instruction {
                        for input in &statement.inputs_statement.inputs {
                            if hex::encode(input.commitment.as_bytes()) == wanted {
                                let data = match &input.witness {
                                    SpendWitness::ScriptPath { data, .. } => hex::encode(data.as_slice()),
                                    SpendWitness::KeyPath => String::new(),
                                };
                                let committed = entry.summary.as_ref().map(|s| format!("{s:?}"));
                                return Ok(serde_json::json!({
                                    "txId": entry.transaction_id.to_string(),
                                    "witnessDataHex": data,
                                    "summary": committed
                                }));
                            }
                        }
                    }
                }
            }
            Ok(serde_json::json!({ "txId": null, "checkpoint": newest }))
        },
        ["escrow-state", spec] => {
            use tari_indexer_client::types::GetSubstateRequest;
            let escrow = Escrow::from_spec(read_json(spec)?).map_err(err("escrow"))?;
            let client = IndexerRestApiClient::connect(url).map_err(err("indexer client"))?;
            let id: tari_engine_types::substate::SubstateId =
                UtxoAddress::new(TARI_TOKEN, (&escrow.commitment()).into()).into();
            let answer = client
                .get_substate(
                    &id,
                    GetSubstateRequest { version: Some(0u64.into()), local_search_only: false, include_proof: true },
                )
                .await;
            Ok(match answer {
                Ok(r) => serde_json::json!({
                    "state": format!("{:?}", r.state).split([' ', '(', '{']).next().unwrap_or("?"),
                    "verified": r.verified
                }),
                Err(e) => serde_json::json!({
                    "state": "Unknown",
                    "error": format!("{e:?}").chars().take(200).collect::<String>()
                }),
            })
        },
        ["escrow-observe", spec] => {
            let escrow = Escrow::from_spec(read_json(spec)?).map_err(err("escrow"))?;
            let (provider, _) = connect(url, None).await?;
            let address = UtxoAddress::new(TARI_TOKEN, (&escrow.commitment()).into());
            Ok(match provider.get_substate(address).await {
                Ok(Some(substate)) => match substate.substate_value().as_utxo().and_then(|u| u.output()) {
                    Some(output) => {
                        let (key, root) = match &output.auth {
                            tari_template_lib_types::stealth::SpendAuthorization::KeyAndScript {
                                spend_key,
                                condition_root,
                            } => (
                                "KeyAndScript",
                                (hex::encode(spend_key.as_bytes()), hex::encode(condition_root.as_slice())),
                            ),
                            tari_template_lib_types::stealth::SpendAuthorization::Key(k) => {
                                ("Key", (hex::encode(k.as_bytes()), String::new()))
                            },
                            tari_template_lib_types::stealth::SpendAuthorization::Script(r) => {
                                ("Script", (String::new(), hex::encode(r.as_slice())))
                            },
                        };
                        serde_json::json!({
                            "exists": true,
                            "authKind": key,
                            "spendKeyHex": root.0,
                            "conditionRootHex": root.1,
                            "authMatches": output.auth == escrow.authorization(),
                            "amountMicro": escrow.amount.to_string()
                        })
                    },
                    None => serde_json::json!({ "exists": false }),
                },
                Ok(None) => serde_json::json!({ "exists": false }),
                Err(e) => serde_json::json!({
                    "exists": false,
                    "error": format!("{e:?}").chars().take(160).collect::<String>()
                }),
            })
        },
        ["read-witness", tx_id] => {
            let data = committed_spend(url, tx_id).await?;
            Ok(serde_json::json!({ "witnessDataHex": hex::encode(data) }))
        },
        _ => Err(
            "usage: <indexer> step new-key <out> | new-wallet <out> | epoch | spec <spec> | \
             fund <spec> <wallet> <max_epoch> | claim-sha <spec> <preimage> <claim-key> <max_epoch> <fee> | \
             refund <spec> <refund-key> <max_epoch> <fee> | \
             escrow-observe <spec> | escrow-state <spec> | \
             find-spend <commitment> <stop-at> | read-witness <tx>"
                .into(),
        ),
    }
}

#[tokio::main]
async fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let result = match args.iter().map(String::as_str).collect::<Vec<_>>().as_slice() {
        [url, "step", rest @ ..] => match step(url, rest).await {
            Ok(value) => {
                println!("{value}");
                return ExitCode::SUCCESS;
            },
            Err(e) => Err(e),
        },
        _ => Err(
            "usage: ootle-submarine-esmeralda <indexer-url> step <command>\n\
             Commands: new-key, new-wallet, epoch, spec, fund, claim-sha, refund, \
             escrow-observe, escrow-state, find-spend, read-witness"
                .into(),
        ),
    };
    match result {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            eprintln!("FAILED: {e}");
            ExitCode::FAILURE
        },
    }
}
