//! The escrow codec: from the swap's agreed escrow spec (the `EscrowSpec` JSON the protocol client produces) to the
//! condition tree, the unspendable key, the escrow's mask and commitment, and its on-chain authorization.
//!
//! Every hash and tree here is upstream's own code (`tari_engine_types::stealth`, `RistrettoPoint::from_uniform_bytes`);
//! the leaf encoding is consensus-critical and is never re-implemented.

use curve25519_dalek::ristretto::RistrettoPoint;
use ootle_byte_type::ToByteType;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tari_crypto::{
    keys::{PublicKey, SecretKey},
    ristretto::{RistrettoPublicKey, RistrettoSecretKey},
    tari_utilities::ByteArray,
};
use tari_engine_types::{crypto::commit_u64_amount, stealth};
use tari_template_lib_types::{
    Hash32,
    crypto::{PedersenCommitmentBytes, RistrettoPublicKeyBytes},
    rule,
    stealth::{AtomicCondition, BuiltinPredicate, HashAlg, SpendAuthorization, SpendCondition},
};

use crate::Error;

/// Must equal `SUBMARINE_UNSPENDABLE_KEY_DOMAIN` in `packages/protocol-client/src/submarine/transcript.ts`.
pub const UNSPENDABLE_KEY_DOMAIN: &str = "shadow-swap/submarine/unspendable-key/v1";
/// The escrow's blinding factor is derived from the transcript, so both parties can open (and so verify, and spend)
/// the escrow without a message. It hides the amount from everyone else; it authorizes nothing.
pub const ESCROW_MASK_DOMAIN: &str = "shadow-swap/submarine/escrow-mask/v1";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Profile {
    #[serde(rename = "sha256-stock-htlc")]
    Sha256StockHtlc,
    #[serde(rename = "rfc0310-ptlc")]
    Rfc0310Ptlc,
}

/// One escrow leaf, as `EscrowLeaf` in `escrow.ts`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all_fields = "camelCase")]
pub enum Leaf {
    /// `All[HashLock{Sha256, hash}, AccessRule(key(claim)), BeforeEpoch(E)]`.
    #[serde(rename = "sha-claim")]
    ShaClaim {
        hash_hex: String,
        claim_key_hex: String,
        before_epoch: u64,
    },
    /// `AccessRule(AllOf[key(claim), key(coSigner)])`.
    #[serde(rename = "adaptor-claim")]
    AdaptorClaim { claim_key_hex: String, co_signer_key_hex: String },
    /// `All[AfterEpoch(E), AccessRule(key(refund))]`.
    #[serde(rename = "refund")]
    Refund { after_epoch: u64, refund_key_hex: String },
}

/// The agreed escrow, as `EscrowSpec` in `escrow.ts` (`minimumValue` is the escrowed amount in µT, as a string).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EscrowSpec {
    pub profile: Profile,
    pub transcript_hash: String,
    pub leaves: Vec<Leaf>,
    pub escrow_epoch: u64,
    pub minimum_value: String,
}

pub fn hex32(name: &'static str, value: &str) -> Result<[u8; 32], Error> {
    let bytes = hex::decode(value).map_err(|_| Error::Invalid(name, "not hex".into()))?;
    bytes
        .try_into()
        .map_err(|_| Error::Invalid(name, "not 32 bytes".into()))
}

pub fn public_key(name: &'static str, value: &str) -> Result<RistrettoPublicKeyBytes, Error> {
    let bytes = hex32(name, value)?;
    let key = RistrettoPublicKey::from_canonical_bytes(&bytes).map_err(|_| Error::Invalid(name, "not a Ristretto point".into()))?;
    Ok(key.to_byte_type())
}

fn uniform(domain: &str, transcript_hash: &str) -> Result<[u8; 64], Error> {
    hex32("transcriptHash", transcript_hash)?;
    let mut seed = format!("{domain}\n").into_bytes();
    seed.extend_from_slice(transcript_hash.as_bytes());
    let mut out = [0u8; 64];
    for (i, half) in out.chunks_mut(32).enumerate() {
        let mut hasher = Sha256::new();
        hasher.update(&seed);
        hasher.update([u8::try_from(i).expect("two halves")]);
        half.copy_from_slice(&hasher.finalize());
    }
    Ok(out)
}

/// The 64 uniform bytes `unspendableKeyInput` produces in TypeScript, for the same transcript hash.
pub fn unspendable_key_input(transcript_hash: &str) -> Result<[u8; 64], Error> {
    uniform(UNSPENDABLE_KEY_DOMAIN, transcript_hash)
}

/// The escrow's key path: a point with no known discrete log (the one-way map of RFC 9496), specific to the swap.
pub fn unspendable_key(transcript_hash: &str) -> Result<RistrettoPublicKeyBytes, Error> {
    let point = RistrettoPoint::from_uniform_bytes(&unspendable_key_input(transcript_hash)?);
    let key = RistrettoPublicKey::from_canonical_bytes(point.compress().as_bytes()).expect("a valid point");
    Ok(key.to_byte_type())
}

/// The escrow's blinding factor (see [`ESCROW_MASK_DOMAIN`]).
pub fn escrow_mask(transcript_hash: &str) -> Result<RistrettoSecretKey, Error> {
    RistrettoSecretKey::from_uniform_bytes(&uniform(ESCROW_MASK_DOMAIN, transcript_hash)?)
        .map_err(|_| Error::Invalid("transcriptHash", "mask".into()))
}

pub fn leaf_condition(leaf: &Leaf) -> Result<SpendCondition, Error> {
    Ok(match leaf {
        Leaf::ShaClaim {
            hash_hex,
            claim_key_hex,
            before_epoch,
        } => {
            let claim = public_key("claimKeyHex", claim_key_hex)?;
            SpendCondition::all([
                AtomicCondition::Builtin(BuiltinPredicate::HashLock {
                    hash: Hash32::from_array(hex32("hashHex", hash_hex)?),
                    alg: HashAlg::Sha256,
                }),
                AtomicCondition::AccessRule(rule!(public_key(claim))),
                AtomicCondition::Builtin(BuiltinPredicate::BeforeEpoch(*before_epoch)),
            ])
        },
        Leaf::AdaptorClaim {
            claim_key_hex,
            co_signer_key_hex,
        } => {
            let claim = public_key("claimKeyHex", claim_key_hex)?;
            let co_signer = public_key("coSignerKeyHex", co_signer_key_hex)?;
            SpendCondition::access_rule(rule!(all_of(public_key(claim), public_key(co_signer))))
        },
        Leaf::Refund {
            after_epoch,
            refund_key_hex,
        } => {
            let refund = public_key("refundKeyHex", refund_key_hex)?;
            SpendCondition::all([
                AtomicCondition::Builtin(BuiltinPredicate::AfterEpoch(*after_epoch)),
                AtomicCondition::AccessRule(rule!(public_key(refund))),
            ])
        },
    })
}

/// The escrow, fully derived.
#[derive(Debug, Clone)]
pub struct Escrow {
    pub spec: EscrowSpec,
    pub amount: u64,
    pub conditions: Vec<SpendCondition>,
    pub condition_root: Hash32,
    pub spend_key: RistrettoPublicKeyBytes,
    pub mask: RistrettoSecretKey,
}

impl Escrow {
    pub fn from_spec(spec: EscrowSpec) -> Result<Self, Error> {
        let amount: u64 = spec
            .minimum_value
            .parse()
            .map_err(|_| Error::Invalid("minimumValue", "not a u64".into()))?;
        if amount == 0 {
            return Err(Error::Invalid("minimumValue", "zero".into()));
        }
        let shape_ok = match (&spec.profile, spec.leaves.as_slice()) {
            (Profile::Sha256StockHtlc, [Leaf::ShaClaim { before_epoch, .. }, Leaf::Refund { after_epoch, .. }]) => {
                *before_epoch == spec.escrow_epoch && *after_epoch == spec.escrow_epoch
            },
            (Profile::Rfc0310Ptlc, [Leaf::AdaptorClaim { .. }, Leaf::Refund { after_epoch, .. }]) => {
                *after_epoch == spec.escrow_epoch
            },
            _ => false,
        };
        if !shape_ok {
            return Err(Error::Invalid("leaves", "not the [claim, refund] shape of this profile at the escrow epoch".into()));
        }
        let conditions = spec.leaves.iter().map(leaf_condition).collect::<Result<Vec<_>, _>>()?;
        let condition_root = tari_ootle_wallet_crypto::stealth::condition_root(&conditions).map_err(|e| Error::Invalid("leaves", e.to_string()))?;
        Ok(Self {
            spend_key: unspendable_key(&spec.transcript_hash)?,
            mask: escrow_mask(&spec.transcript_hash)?,
            amount,
            conditions,
            condition_root,
            spec,
        })
    }

    pub fn authorization(&self) -> SpendAuthorization {
        SpendAuthorization::KeyAndScript {
            spend_key: self.spend_key,
            condition_root: self.condition_root,
        }
    }

    /// The commitment the escrow output must carry: opening it with the transcript mask proves its exact value.
    pub fn commitment(&self) -> PedersenCommitmentBytes {
        commit_u64_amount(&self.mask, self.amount).to_byte_type()
    }

    pub fn claim_leaf(&self) -> &SpendCondition {
        &self.conditions[0]
    }

    pub fn refund_leaf(&self) -> &SpendCondition {
        &self.conditions[1]
    }

    pub fn leaf_hash(leaf: &SpendCondition) -> Hash32 {
        stealth::condition_leaf_hash(leaf)
    }
}

/// What the protocol client's `EscrowCodec` returns, plus what a verifier needs to recognise the escrow on chain.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EscrowSummary {
    pub unspendable_spend_key_hex: String,
    pub condition_root_hex: String,
    pub claim_leaf_hash_hex: String,
    pub refund_leaf_hash_hex: String,
    pub commitment_hex: String,
    pub amount_micro: String,
}

impl From<&Escrow> for EscrowSummary {
    fn from(escrow: &Escrow) -> Self {
        Self {
            unspendable_spend_key_hex: hex::encode(escrow.spend_key.as_bytes()),
            condition_root_hex: hex::encode(escrow.condition_root.as_slice()),
            claim_leaf_hash_hex: hex::encode(Escrow::leaf_hash(escrow.claim_leaf()).as_slice()),
            refund_leaf_hash_hex: hex::encode(Escrow::leaf_hash(escrow.refund_leaf()).as_slice()),
            commitment_hex: hex::encode(escrow.commitment().as_bytes()),
            amount_micro: escrow.amount.to_string(),
        }
    }
}

/// A fresh secret/public key pair (claim keys, adaptor secret t).
pub fn random_keypair() -> (RistrettoSecretKey, RistrettoPublicKey) {
    let secret = RistrettoSecretKey::random(&mut rand::rng());
    let public = RistrettoPublicKey::from_secret_key(&secret);
    (secret, public)
}
