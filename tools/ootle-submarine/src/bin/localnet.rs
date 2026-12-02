//! Localnet scenarios for the Ootle leg of a submarine swap, against a REAL local Ootle network: a validator node and
//! an indexer (configured epoch oracle, devnet consensus constants — so stealth input lock admission is on when the
//! node is built from the patched tree). Every transaction is built by this crate, submitted through the indexer, and
//! its outcome read back from the indexer. Throwaway keys; LocalNet only — the binary refuses any other network.
//!
//!   ootle-submarine-localnet <indexer-url> sha-claim
//!       fund an SHA escrow from the faucet, check it on chain, claim it with the preimage before E, and read the
//!       preimage back out of the committed claim (what the TARI seller does to claim the XTM).
//!   ootle-submarine-localnet <indexer-url> refund <state.json> [--stop-after-fund]
//!       fund an escrow, try spends that may not lock it (an early refund; a claim by a key that is not the claimant's)
//!       and expect them refused, wait for E, check a late claim cannot land, and refund. With --stop-after-fund the
//!       process exits after funding; running the same command again resumes from the state file and the chain.
//!   ootle-submarine-localnet <indexer-url> ptlc
//!       fund an adaptor escrow, have the claim pre-signed only after it verifies, complete it with t, and recover t
//!       from the committed claim's signature.

use std::{fs, path::Path, time::Duration};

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
use ootle_submarine::{
    build::{self, EscrowSpend},
    codec::{Escrow, EscrowSpec, Leaf, Profile},
    inspect::{self, AgreedClaim},
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tari_crypto::{
    keys::{PublicKey, SecretKey},
    ristretto::{RistrettoPublicKey, RistrettoSecretKey},
    tari_utilities::ByteArray,
};
use tari_indexer_client::rest_api_client::IndexerRestApiClient;
use tari_ootle_common_types::Epoch;
use tari_ootle_transaction::{Instruction, Transaction, TransactionId, TransactionSignature};
use tari_ootle_wallet_crypto::adaptor;
use tari_template_lib_types::{UtxoAddress, constants::TARI_TOKEN, crypto::RistrettoPublicKeyBytes, stealth::SpendWitness};

const AMOUNT: u64 = 10_000_000;
const FUND_FEE: u64 = 20_000;
const SPEND_FEE: u64 = 20_000;
const NETWORK: Network = Network::LocalNet;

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

/// What a party persists between steps (throwaway localnet keys; a real party keeps secrets in its secret store).
#[derive(Serialize, Deserialize)]
struct State {
    spec: EscrowSpec,
    preimage_hex: String,
    /// The funder's Ootle wallet keys (account, view).
    funder: (Key, Key),
    xtm_claim: Key,
    xtm_seal: Key,
    tari: Key,
    funded_tx: Option<String>,
    refunded_tx: Option<String>,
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
    let network = provider.get_network().await.map_err(err("network"))?;
    if network != NETWORK {
        return Err(format!("refusing to run against {network:?}: this binary is for LocalNet only"));
    }
    Ok((provider, keys))
}

async fn epoch(provider: &IndexerProvider<OotleWallet>) -> Res<u64> {
    Ok(provider.get_epoch().await.map_err(err("epoch"))?.as_u64())
}

async fn wait_for_epoch(provider: &IndexerProvider<OotleWallet>, target: u64) -> Res<()> {
    loop {
        let now = epoch(provider).await?;
        if now >= target {
            eprintln!("   epoch {now} (waited for {target})");
            return Ok(());
        }
        tokio::time::sleep(Duration::from_secs(3)).await;
    }
}

fn sha_spec(state_keys: (&Key, &Key), hash: [u8; 32], escrow_epoch: u64, tag: &str) -> EscrowSpec {
    let (xtm, tari) = state_keys;
    EscrowSpec {
        profile: Profile::Sha256StockHtlc,
        transcript_hash: hex::encode(Sha256::digest(format!("localnet {tag} {}", Key::random().0).as_bytes())),
        leaves: vec![
            Leaf::ShaClaim {
                hash_hex: hex::encode(hash),
                claim_key_hex: xtm.hex(),
                before_epoch: escrow_epoch,
            },
            Leaf::Refund {
                after_epoch: escrow_epoch,
                refund_key_hex: tari.hex(),
            },
        ],
        escrow_epoch,
        minimum_value: AMOUNT.to_string(),
    }
}

/// Funds the escrow from the funder's faucet claim; returns the funding transaction id once it committed.
async fn fund(provider: &mut IndexerProvider<OotleWallet>, escrow: &Escrow, max_epoch: u64) -> Res<String> {
    let receiver = *provider.default_signer_address().account_public_key();
    let statement = build::escrow_funding_statement(escrow, FUND_FEE, receiver).map_err(err("statement"))?;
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

/// Submits and waits for the outcome; Ok(id) only if the transaction committed.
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

/// Reads the escrow back from the indexer and checks it is exactly the agreed one.
async fn verify_escrow_on_chain(provider: &IndexerProvider<OotleWallet>, escrow: &Escrow) -> Res<()> {
    let address = UtxoAddress::new(TARI_TOKEN, (&escrow.commitment()).into());
    let substate = provider.fetch_substate(address).await.map_err(err("fetch escrow"))?;
    let output = substate
        .substate_value()
        .as_utxo()
        .and_then(|u| u.output())
        .ok_or("the escrow output is not on chain (or already spent)")?;
    if output.auth != escrow.authorization() {
        return Err(format!("escrow authorization on chain {:?} is not the agreed one", output.auth));
    }
    eprintln!("   escrow on chain: id = commitment of (transcript mask, {AMOUNT} µT), authorization = KeyAndScript(unspendable, agreed root) ✓");
    Ok(())
}

async fn spend(
    provider: &mut IndexerProvider<OotleWallet>,
    escrow: &Escrow,
    leaf: EscrowSpend<'_>,
    max_epoch: u64,
    to: &Key,
    sealer: &Key,
    signers: &[&Key],
    label: &str,
) -> Res<String> {
    spend_with_fee(provider, escrow, leaf, max_epoch, to, sealer, signers, label, SPEND_FEE).await
}

#[allow(clippy::too_many_arguments)]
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

/// The committed transaction's escrow-spend witness data and signatures, from the indexer.
async fn committed_spend(url: &str, id: &str) -> Res<(Vec<u8>, Vec<TransactionSignature>)> {
    let client = IndexerRestApiClient::connect(url).map_err(err("indexer client"))?;
    let id = TransactionId::from_hex(id).map_err(err("transaction id"))?;
    let entry = client.get_transaction(id).await.map_err(err("get transaction"))?.transaction;
    let data = entry
        .transaction
        .fee_instructions()
        .iter()
        .find_map(|i| match i {
            Instruction::StealthTransfer { statement, .. } => statement.inputs_statement.inputs.iter().find_map(|input| match &input.witness {
                SpendWitness::ScriptPath { data, .. } => Some(data.as_slice().to_vec()),
                SpendWitness::KeyPath => None,
            }),
            _ => None,
        })
        .ok_or("the committed transaction spends no escrow by a leaf")?;
    Ok((data, entry.transaction.signatures().to_vec()))
}

async fn sha_claim(url: &str) -> Res<()> {
    eprintln!("== SHA profile: fund → verify → claim with the preimage before E → TARI seller reads the preimage");
    let (mut funder, _) = connect(url, None).await?;
    let (xtm, xtm_seal, tari) = (Key::random(), Key::random(), Key::random());
    let preimage: [u8; 32] = RistrettoSecretKey::random(&mut rand::rng()).as_bytes().try_into().unwrap();
    let hash: [u8; 32] = Sha256::digest(preimage).into();
    let now = epoch(&funder).await?;
    let escrow_epoch = now + 4;
    let escrow = Escrow::from_spec(sha_spec((&xtm, &tari), hash, escrow_epoch, "sha")).map_err(err("escrow"))?;
    eprintln!("   epoch {now}; escrow epoch E = {escrow_epoch}");
    fund(&mut funder, &escrow, now + 10).await?;
    verify_escrow_on_chain(&funder, &escrow).await?;
    let claim = spend(
        &mut funder,
        &escrow,
        EscrowSpend::ShaClaim { preimage: &preimage },
        escrow_epoch - 1,
        &xtm,
        &xtm_seal,
        &[&xtm],
        "claim (hash lock, max_epoch E−1)",
    )
    .await?;
    let (revealed, _) = committed_spend(url, &claim).await?;
    if Sha256::digest(&revealed).as_slice() != hash {
        return Err("the committed claim does not carry the preimage".into());
    }
    eprintln!("   TARI seller read the preimage from the committed claim: sha256 matches the L1 HTLC's hash ✓");
    Ok(())
}

async fn refund(url: &str, state_path: &Path, stop_after_fund: bool) -> Res<()> {
    eprintln!("== Refusals, timeout and refund, with a restart between funding and refund");
    let mut state: State = match fs::read_to_string(state_path) {
        Ok(json) => {
            eprintln!("   resuming from {}", state_path.display());
            serde_json::from_str(&json).map_err(err("state"))?
        },
        Err(_) => {
            let (provider, funder) = connect(url, None).await?;
            let (xtm, xtm_seal, tari) = (Key::random(), Key::random(), Key::random());
            let preimage = Key::random().0;
            let hash: [u8; 32] = Sha256::digest(hex::decode(&preimage).unwrap()).into();
            let escrow_epoch = epoch(&provider).await? + 3;
            State {
                spec: sha_spec((&xtm, &tari), hash, escrow_epoch, "refund"),
                preimage_hex: preimage,
                funder,
                xtm_claim: xtm,
                xtm_seal,
                tari,
                funded_tx: None,
                refunded_tx: None,
            }
        },
    };
    let save = |state: &State| fs::write(state_path, serde_json::to_string_pretty(state).unwrap()).map_err(err("save state"));
    let escrow = Escrow::from_spec(state.spec.clone()).map_err(err("escrow"))?;
    let escrow_epoch = state.spec.escrow_epoch;
    let (mut provider, _) = connect(url, Some(&state.funder)).await?;

    if state.funded_tx.is_none() {
        eprintln!("   escrow epoch E = {escrow_epoch}");
        state.funded_tx = Some(fund(&mut provider, &escrow, escrow_epoch + 10).await?);
        save(&state)?;
        if stop_after_fund {
            eprintln!("   stopping after funding (state saved); run the same command again to resume");
            return Ok(());
        }
    }
    if let Some(done) = &state.refunded_tx {
        eprintln!("   already refunded in {done}");
        return Ok(());
    }
    verify_escrow_on_chain(&provider, &escrow).await?;

    let now = epoch(&provider).await?;
    if now < escrow_epoch {
        let tari = state.tari.clone();
        let early = spend(&mut provider, &escrow, EscrowSpend::Refund, escrow_epoch + 10, &tari, &tari, &[&tari], "early refund").await;
        match early {
            Err(e) => eprintln!("   early refund refused ✓ ({})", e.lines().next().unwrap_or("")),
            Ok(id) => return Err(format!("an early refund committed: {id}")),
        }
        let mallory = Key::random();
        let preimage: [u8; 32] = hex::decode(&state.preimage_hex).unwrap().try_into().unwrap();
        let wrong_key = spend(&mut provider, &escrow, EscrowSpend::ShaClaim { preimage: &preimage }, escrow_epoch - 1, &mallory, &mallory, &[&mallory], "claim by another key").await;
        match wrong_key {
            Err(e) => eprintln!("   claim by a key other than the claimant's refused ✓ ({})", e.lines().next().unwrap_or("")),
            Ok(id) => return Err(format!("a claim by another key committed: {id}")),
        }
        verify_escrow_on_chain(&provider, &escrow).await?;
    }

    // An observer's epoch can lead the validators' (a run here saw the indexer at E while consensus pinned a claim at
    // E − 1, correctly). Deadlines are judged at the consensus pin, so wait one epoch past E before checking a late claim.
    wait_for_epoch(&provider, escrow_epoch + 1).await?;
    let preimage: [u8; 32] = hex::decode(&state.preimage_hex).unwrap().try_into().unwrap();
    let (xtm, xtm_seal) = (state.xtm_claim.clone(), state.xtm_seal.clone());
    match spend(&mut provider, &escrow, EscrowSpend::ShaClaim { preimage: &preimage }, escrow_epoch - 1, &xtm, &xtm_seal, &[&xtm], "late claim").await {
        Err(e) => eprintln!("   claim after E refused ✓ ({})", e.lines().next().unwrap_or("")),
        Ok(id) => return Err(format!("a claim after E committed: {id}")),
    }
    let tari = state.tari.clone();
    state.refunded_tx = Some(spend(&mut provider, &escrow, EscrowSpend::Refund, escrow_epoch + 10, &tari, &tari, &[&tari], "refund from E").await?);
    save(&state)?;
    // The indexer may serve a cached substate for a while, so ask the validators instead: spending the escrow again
    // must be refused because it no longer exists.
    match spend(&mut provider, &escrow, EscrowSpend::Refund, escrow_epoch + 10, &tari, &tari, &[&tari], "second refund").await {
        Err(e) => eprintln!("   a second refund is refused: the escrow is spent ✓ ({})", e.lines().next().unwrap_or("").chars().take(160).collect::<String>()),
        Ok(id) => return Err(format!("the escrow was spent twice: {id}")),
    }
    Ok(())
}

async fn ptlc(url: &str) -> Res<()> {
    eprintln!("== PTLC profile: fund → claim pre-signed only after it verifies → completed with t → t recovered");
    let (mut funder, _) = connect(url, None).await?;
    let (xtm, xtm_seal, tari) = (Key::random(), Key::random(), Key::random());
    let refund_epoch = epoch(&funder).await? + 20;
    let spec = EscrowSpec {
        profile: Profile::Rfc0310Ptlc,
        transcript_hash: hex::encode(Sha256::digest(format!("localnet ptlc {}", Key::random().0).as_bytes())),
        leaves: vec![
            Leaf::AdaptorClaim {
                claim_key_hex: xtm.hex(),
                co_signer_key_hex: tari.hex(),
            },
            Leaf::Refund {
                after_epoch: refund_epoch,
                refund_key_hex: tari.hex(),
            },
        ],
        escrow_epoch: refund_epoch,
        minimum_value: AMOUNT.to_string(),
    };
    let escrow = Escrow::from_spec(spec).map_err(err("escrow"))?;
    fund(&mut funder, &escrow, refund_epoch).await?;
    verify_escrow_on_chain(&funder, &escrow).await?;

    // The xtmSeller builds the claim; the tariSeller verifies it exactly, then pre-signs under T = t·G.
    let built = build::spend_escrow(NETWORK.as_byte(), Epoch(refund_epoch - 1), &escrow, EscrowSpend::AdaptorClaim, xtm.bytes(), SPEND_FEE, xtm_seal.bytes())
        .map_err(err("build claim"))?;
    let key = |k: &Key| -> [u8; 32] { k.public().as_bytes().try_into().unwrap() };
    let summary = inspect::summarize(&built.transaction, &key(&xtm_seal), &[key(&xtm), key(&tari)]);
    let agreed = AgreedClaim {
        network: NETWORK.as_byte(),
        escrow: &escrow,
        claimant_seal_key: key(&xtm_seal),
        claim_keys: [key(&xtm), key(&tari)],
        fee_micro: SPEND_FEE,
        max_epoch_at_most: refund_epoch - 1,
    };
    let reasons = inspect::verify_claim_for_presign(&agreed, &summary);
    if !reasons.is_empty() {
        return Err(format!("the pre-signer refused the claim: {reasons:?}"));
    }
    eprintln!("   tariSeller verified the claim exactly; pre-signing");
    let t = RistrettoSecretKey::random(&mut rand::rng());
    let big_t = RistrettoPublicKey::from_secret_key(&t);
    let message = build::authorization_message(&built.transaction, &xtm_seal.bytes(), &[xtm.bytes(), tari.bytes()]);
    let pre = adaptor::sign(&tari.secret(), &big_t, &message);
    if !adaptor::verify(&pre, &tari.public(), &big_t, &message) {
        return Err("the pre-signature does not verify".into());
    }
    // ... t is published by the tariSeller's L1 swap; the xtmSeller completes the pre-signature and claims.
    let mine = build::sign_authorization(&xtm.secret(), &message);
    let completed = TransactionSignature::new(tari.bytes(), adaptor::complete(&pre, &t));
    let tx = build::seal(built.transaction, vec![mine, completed], &xtm_seal.secret());
    let id = submit(&mut funder, tx, "adaptor claim").await?;
    let (_, signatures) = committed_spend(url, &id).await?;
    let recovered = signatures
        .iter()
        .find(|s| *s.public_key() == tari.bytes())
        .and_then(|s| adaptor::extract(&pre, s.signature()))
        .ok_or("no completed tariSeller signature on the committed claim")?;
    if recovered != t {
        return Err("t recovered from the committed claim does not match".into());
    }
    eprintln!("   t recovered from the committed claim's signature ✓");
    Ok(())
}

// ---- single steps, for an orchestrator that drives the protocol (JSON on stdout) -------------------------------------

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

async fn step(url: &str, args: &[&str]) -> Res<serde_json::Value> {
    match args {
        ["new-key", out] => {
            let key = Key::random();
            fs::write(out, serde_json::json!({ "secret": key.0, "public": key.hex() }).to_string()).map_err(err(out))?;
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
            Ok(serde_json::to_value(ootle_submarine::codec::EscrowSummary::from(&escrow)).unwrap())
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
            let preimage: [u8; 32] = hex::decode(preimage).map_err(err("preimage"))?.try_into().map_err(|_| "preimage must be 32 bytes".to_string())?;
            let claim = keypair_file(claim_key)?;
            let (mut provider, _) = connect(url, None).await?;
            let seal = Key::random();
            let fee = fee.parse().map_err(err("fee"))?;
            let id = spend_with_fee(&mut provider, &escrow, EscrowSpend::ShaClaim { preimage: &preimage }, max_epoch.parse().map_err(err("max_epoch"))?, &claim, &seal, &[&claim], "claim", fee).await?;
            Ok(serde_json::json!({ "txId": id }))
        },
        ["refund", spec, refund_key, max_epoch, fee] => {
            let escrow = Escrow::from_spec(read_json(spec)?).map_err(err("escrow"))?;
            let refund = keypair_file(refund_key)?;
            let (mut provider, _) = connect(url, None).await?;
            let fee = fee.parse().map_err(err("fee"))?;
            let id = spend_with_fee(&mut provider, &escrow, EscrowSpend::Refund, max_epoch.parse().map_err(err("max_epoch"))?, &refund, &refund, &[&refund], "refund", fee).await?;
            Ok(serde_json::json!({ "txId": id }))
        },
        // The TARI seller's watcher: the transaction that spent the escrow, and the witness it revealed. Needs no
        // cooperation from the claimant: the claim is public once committed.
        ["find-spend", commitment_hex, stop_at] => {
            use tari_indexer_client::types::ListRecentTransactionsRequest;
            let client = IndexerRestApiClient::connect(url).map_err(err("indexer client"))?;
            let wanted = commitment_hex.to_lowercase();
            // Newest first, 100 per page (the indexer's maximum), back to `stop_at`: the escrow's funding transaction (the
            // escrow cannot be spent before it exists) or the checkpoint a previous scan returned. Nothing older is
            // read, and nothing newer is skipped, however long the watcher was away.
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
                                return Ok(serde_json::json!({ "txId": entry.transaction_id.to_string(), "witnessDataHex": data, "summary": committed }));
                            }
                        }
                    }
                }
            }
            Ok(serde_json::json!({ "txId": null, "checkpoint": newest }))
        },
        // The escrow as the indexer can PROVE it (include_proof): Up, Down, or not found. A cached, unproven answer is
        // never taken for a spend.
        ["escrow-state", spec] => {
            use tari_indexer_client::types::GetSubstateRequest;
            let escrow = Escrow::from_spec(read_json(spec)?).map_err(err("escrow"))?;
            let client = IndexerRestApiClient::connect(url).map_err(err("indexer client"))?;
            let id: tari_engine_types::substate::SubstateId = UtxoAddress::new(TARI_TOKEN, (&escrow.commitment()).into()).into();
            let answer = client
                .get_substate(&id, GetSubstateRequest { version: Some(0u64.into()), local_search_only: false, include_proof: true })
                .await;
            Ok(match answer {
                Ok(r) => serde_json::json!({ "state": format!("{:?}", r.state).split([' ', '(', '{']).next().unwrap_or("?"), "verified": r.verified }),
                Err(e) => serde_json::json!({ "state": "Unknown", "error": format!("{e:?}").chars().take(200).collect::<String>() }),
            })
        },
        // The escrow as committed, compared with the agreed one (the claimant checks this before it reveals).
        ["escrow-observe", spec] => {
            let escrow = Escrow::from_spec(read_json(spec)?).map_err(err("escrow"))?;
            let (provider, _) = connect(url, None).await?;
            let address = UtxoAddress::new(TARI_TOKEN, (&escrow.commitment()).into());
            Ok(match provider.get_substate(address).await {
                Ok(Some(substate)) => match substate.substate_value().as_utxo().and_then(|u| u.output()) {
                    Some(output) => {
                        let (key, root) = match &output.auth {
                            tari_template_lib_types::stealth::SpendAuthorization::KeyAndScript { spend_key, condition_root } => {
                                ("KeyAndScript", (hex::encode(spend_key.as_bytes()), hex::encode(condition_root.as_slice())))
                            },
                            tari_template_lib_types::stealth::SpendAuthorization::Key(k) => ("Key", (hex::encode(k.as_bytes()), String::new())),
                            tari_template_lib_types::stealth::SpendAuthorization::Script(r) => ("Script", (String::new(), hex::encode(r.as_slice()))),
                        };
                        serde_json::json!({ "exists": true, "authKind": key, "spendKeyHex": root.0, "conditionRootHex": root.1,
                            "authMatches": output.auth == escrow.authorization(), "amountMicro": escrow.amount.to_string() })
                    },
                    None => serde_json::json!({ "exists": false }),
                },
                Ok(None) => serde_json::json!({ "exists": false }),
                Err(e) => serde_json::json!({ "exists": false, "error": format!("{e:?}").chars().take(160).collect::<String>() }),
            })
        },
        ["read-witness", tx_id] => {
            let (data, _) = committed_spend(url, tx_id).await?;
            Ok(serde_json::json!({ "witnessDataHex": hex::encode(data) }))
        },
        _ => Err("usage: <indexer> step new-key <out> | new-wallet <out> | epoch | spec <spec> | fund <spec> <wallet> <max_epoch> | claim-sha <spec> <preimage> <claim-key> <max_epoch> <fee> | refund <spec> <refund-key> <max_epoch> <fee> | escrow-observe <spec> | escrow-state <spec> | find-spend <commitment> <stop-at> | read-witness <tx>".into()),
    }
}

#[tokio::main]
async fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let result = match args.iter().map(String::as_str).collect::<Vec<_>>().as_slice() {
        [url, "sha-claim"] => sha_claim(url).await,
        [url, "refund", state] => refund(url, Path::new(state), false).await,
        [url, "refund", state, "--stop-after-fund"] => refund(url, Path::new(state), true).await,
        [url, "ptlc"] => ptlc(url).await,
        [url, "step", rest @ ..] => match step(url, rest).await {
            Ok(value) => {
                println!("{value}");
                return;
            },
            Err(e) => Err(e),
        },
        _ => Err("usage: ootle-submarine-localnet <indexer-url> sha-claim | refund <state.json> [--stop-after-fund] | ptlc".into()),
    };
    match result {
        Ok(()) => println!("OK"),
        Err(e) => {
            eprintln!("FAILED: {e}");
            std::process::exit(1);
        },
    }
}
