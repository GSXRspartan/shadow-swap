//! The Ootle leg of a Shadow Swap submarine swap (Minotari XTM ↔ Ootle TARI), built on upstream's own crates.
//!
//! - [`codec`]: the escrow from the agreed `EscrowSpec` — condition tree, unspendable key, transcript mask,
//!   commitment, `KeyAndScript` authorization.
//! - [`build`]: the funding, claim and refund transactions, unsigned, and their authorization.
//! - [`inspect`]: the summary and checks a pre-signer runs before it pre-signs a claim.
//!
//! Upstream's wallet SDK (ootle-rs, walletd) cannot create this escrow: it maps a condition tree to a script-only
//! output (`tari_ootle_wallet_crypto::stealth::pay_to_output_authorization`), which lock admission cannot protect. The
//! escrow here is built from the wallet's lower-level statement builder, which takes any authorization.

pub mod build;
pub mod codec;
pub mod inspect;

#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("invalid {0}: {1}")]
    Invalid(&'static str, String),
    #[error("could not build the transaction: {0}")]
    Build(String),
}
