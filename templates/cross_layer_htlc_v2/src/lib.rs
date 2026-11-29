// CrossLayerHtlcV2: a CANDIDATE, for evaluation only. EXPERIMENTAL, UNPUBLISHED, NOT A REPLACEMENT.
//
// `templates/cross_layer_htlc` is the published candidate and is untouched by this file. This one
// exists to answer a single design question with executable evidence
// (docs/CROSS_LAYER_ATOMICITY_DECISION.md): does a two-phase claim buy an ENFORCEABLE safety
// property, or does it only move the deadline risk around?
//
// THE PROBLEM IT ADDRESSES
//
// A claim carries its preimage in the transaction body, and Ootle gossips every transaction
// network-wide before executing it, so the secret is public from the moment a wallet broadcasts —
// whether or not the claim ever commits. The loss needs two things at once:
//
//   (i)  the claimant's claim does not commit — a liveness property, which no contract can fix; and
//   (ii) the funder can still refund — which a contract CAN forbid.
//
// v1 forbids nothing: `refund` opens at `expires_at_epoch` regardless of what the claimant has
// done, which engine test h13 executes. So a claimant must disclose and hope.
//
// THE CHANGE, IN ONE SENTENCE
//
// Split "take the exclusive right to claim" (`reserve`, carries NO secret) from "exercise it"
// (`claim`, carries the secret), and refuse `refund` while a reservation is live.
//
// WHAT THAT ACTUALLY BUYS, STATED HONESTLY
//
//   * The claimant need never disclose without an enforced window: if `reserve` cannot commit — the
//     same contention that would have blocked a claim — nothing has been revealed, and the trade
//     times out into both refunds. A failed trade, not a loss. THIS is the gain, and it is
//     consensus-enforced rather than a timing margin.
//   * Once reserved, the funder CANNOT refund until the reservation lapses. Also consensus-enforced.
//
// WHAT IT DOES NOT BUY
//
//   * It does not make a claim commit. An adversary who contends with the escrow for the whole
//     reservation window still ends with both legs. The window is bounded (it must be, see below),
//     so this is a bounded risk reduction, NOT a guarantee.
//
// WHY THE WINDOW MUST BE BOUNDED, AND HOW FUNDS STAY SAFE
//
// An unbounded reservation would let a claimant lock the funder's escrow forever by reserving and
// never revealing — trading one hostage problem for another. So:
//
//   * `reservation_epochs` is fixed AT FUNDING by the funder, who is the party whose refund it
//     delays, and is capped by `MAX_RESERVATION_EPOCHS`. The funder therefore knows its worst-case
//     lock-up before committing anything, and the L1 funder can size the L1 refund height against
//     it. (On Esmeralda: a 720-block L1 window is 6 h and an epoch is 40 min; v1 uses 4 epochs for
//     L2 with 200 min of margin, so 2 reservation epochs still leave ~120 min — more than the 10
//     confirmations and the whole epoch the second claimant needs.)
//   * ONE reservation per escrow, ever (`reservation_used`). There is no renew, so the extension
//     cannot be stacked.
//   * `release_reservation` lets a claimant who has given up hand the time back immediately.
//
// PRESERVED FROM v1, DELIBERATELY
//
// `claim` and `refund` stay STRICTLY DISJOINT — both are decided against one `deadline()`, so they
// can never both succeed whatever the reservation state. That is v1's h04/h05/h06 property and the
// reason the L2 leg has no race to lose; a two-phase design that broke it would be worse than the
// problem it solves. Everything else is unchanged: `OwnerRule::None`, no admin, no fee, no
// discretionary withdrawal, the hash supplied rather than generated.
use tari_template_lib::intrinsics::hash_sha256;
use tari_template_lib::prelude::*;
use tari_template_lib::types::crypto::RistrettoPublicKeyBytes;

#[template]
mod cross_layer_htlc_v2 {
    use super::*;

    pub struct CrossLayerHtlcV2 {
        escrow: Vault,
        resource: ResourceAddress,
        amount: Amount,
        hash_lock: Hash32,
        claimant: RistrettoPublicKeyBytes,
        funder: RistrettoPublicKeyBytes,
        /// The claim window the funder and claimant agreed. `deadline()` may extend past it, by a
        /// reservation, by at most `reservation_epochs - 1`.
        expires_at_epoch: u64,
        /// How many epochs a reservation lasts, chosen by the funder at funding time.
        reservation_epochs: u64,
        /// Set by `reserve`: the epoch at/after which the reservation no longer holds.
        reserved_until_epoch: Option<u64>,
        /// A reservation may be taken ONCE. Without this, a claimant could renew forever.
        reservation_used: bool,
        counterparty_leg: String,
        status: HtlcStatus,
        revealed_preimage: Option<Vec<u8>>,
    }

    impl CrossLayerHtlcV2 {
        pub fn fund(
            asset: Bucket,
            hash_lock: Hash32,
            claimant: RistrettoPublicKeyBytes,
            expires_at_epoch: u64,
            reservation_epochs: u64,
            counterparty_leg: String,
        ) -> Component<Self> {
            let amount = asset.amount();
            assert!(
                amount.is_positive(),
                "A cross-layer escrow must be funded with a positive amount"
            );
            assert!(
                expires_at_epoch > Consensus::current_epoch(),
                "expires_at_epoch must be in the future: an escrow that is already expired could be refunded before it could ever be claimed"
            );
            // The funder's worst-case lock-up is `expires_at_epoch + reservation_epochs - 1`, and it
            // must be knowable here, before any asset moves.
            assert!(
                reservation_epochs >= 1 && reservation_epochs <= MAX_RESERVATION_EPOCHS,
                "reservation_epochs must be 1..={}: it bounds how long a claimant can hold off this escrow's refund",
                MAX_RESERVATION_EPOCHS
            );
            assert!(
                !counterparty_leg.is_empty()
                    && counterparty_leg.len() <= MAX_COUNTERPARTY_LEG_CHARS,
                "counterparty_leg must name the other chain's leg and be at most {} characters",
                MAX_COUNTERPARTY_LEG_CHARS
            );
            asset.assert_contains_no_confidential_funds();
            assert!(
                asset.locked_amount().is_zero(),
                "A cross-layer escrow cannot be funded with a bucket that has a locked portion"
            );
            let funder = CallerContext::transaction_signer_public_key();
            assert_ne!(
                funder, claimant,
                "The funder and the claimant must be different parties"
            );
            let access_rules = ComponentAccessRules::new()
                .default(AccessRule::DenyAll)
                .method("reserve", rule!(public_key(claimant)))
                .method("release_reservation", rule!(public_key(claimant)))
                .method("claim", rule!(public_key(claimant)))
                .method("refund", rule!(public_key(funder)))
                .method("terms", AccessRule::AllowAll)
                .method("revealed_preimage", AccessRule::AllowAll);
            Component::new(Self {
                resource: asset.resource_address(),
                amount,
                escrow: Vault::from_bucket(asset),
                hash_lock,
                claimant,
                funder,
                expires_at_epoch,
                reservation_epochs,
                reserved_until_epoch: None,
                reservation_used: false,
                counterparty_leg,
                status: HtlcStatus::Funded,
                revealed_preimage: None,
            })
            .with_owner_rule(OwnerRule::None)
            // No upgrade rule is set, and the code is still immutable: both supported cohorts
            // default to `UpdateRule::Locked`. See the v1 template for the full note.
            .with_access_rules(access_rules)
            .create()
        }

        /// Takes the exclusive right to claim, WITHOUT revealing anything.
        ///
        /// The point of the whole design: a claimant can find out whether it is able to act on this
        /// escrow *before* its secret leaves the device. A `reserve` that cannot be committed is a
        /// trade that ends in two refunds; a claim that cannot be committed has already leaked.
        pub fn reserve(&mut self) {
            assert_eq!(
                self.status,
                HtlcStatus::Funded,
                "This escrow has already been settled"
            );
            assert!(
                !self.reservation_used,
                "This escrow's one reservation has already been used; a reservation cannot be renewed, because renewing it could hold the funder's escrow indefinitely"
            );
            // Only inside the agreed claim window. Reserving after it would extend an escrow the
            // funder is already entitled to recover.
            let now = Consensus::current_epoch();
            assert!(
                now < self.expires_at_epoch,
                "This escrow's claim window closed at epoch {}; it can no longer be reserved",
                self.expires_at_epoch
            );
            // Spent here, not in `release_reservation`: the cap on the funder's lock-up is "one
            // reservation ever", so taking one must consume it whatever happens next.
            self.reservation_used = true;
            self.reserved_until_epoch = Some(now + self.reservation_epochs);
        }

        /// Hands the time back early, for a claimant that has given up.
        ///
        /// Does NOT clear `reservation_used`: the reservation is spent either way, so this can only
        /// ever shorten the funder's wait, never create a second window.
        pub fn release_reservation(&mut self) {
            assert_eq!(
                self.status,
                HtlcStatus::Funded,
                "This escrow has already been settled"
            );
            assert!(
                self.reserved_until_epoch.is_some(),
                "This escrow is not reserved"
            );
            self.reserved_until_epoch = None;
        }

        /// The one deadline both `claim` and `refund` are decided against, so they are strictly
        /// disjoint whatever the reservation state (v1's h05 property, preserved).
        fn deadline(&self) -> u64 {
            match self.reserved_until_epoch {
                Some(until) if until > self.expires_at_epoch => until,
                _ => self.expires_at_epoch,
            }
        }

        pub fn claim(&mut self, preimage: Vec<u8>) -> Bucket {
            assert_eq!(
                self.status,
                HtlcStatus::Funded,
                "This escrow has already been settled"
            );
            let deadline = self.deadline();
            assert!(
                Consensus::current_epoch() < deadline,
                "This escrow expired at epoch {}; it can now only be refunded to the funder",
                deadline
            );
            assert!(
                !preimage.is_empty() && preimage.len() <= MAX_PREIMAGE_BYTES,
                "A preimage must be 1..={} bytes",
                MAX_PREIMAGE_BYTES
            );
            assert_eq!(
                hash_sha256(&preimage),
                self.hash_lock,
                "The preimage does not match this escrow's hash lock"
            );
            self.status = HtlcStatus::Claimed;
            self.revealed_preimage = Some(preimage);
            self.escrow.withdraw_all()
        }

        pub fn refund(&mut self) -> Bucket {
            assert_eq!(
                self.status,
                HtlcStatus::Funded,
                "This escrow has already been settled"
            );
            let deadline = self.deadline();
            assert!(
                Consensus::current_epoch() >= deadline,
                "This escrow cannot be refunded before epoch {}: until then it is the claimant's to take{}",
                deadline,
                if self.reserved_until_epoch.is_some() { " (it is reserved)" } else { "" }
            );
            self.status = HtlcStatus::Refunded;
            self.escrow.withdraw_all()
        }

        pub fn terms(&self) -> HtlcTermsV2 {
            HtlcTermsV2 {
                resource: self.resource,
                amount: self.amount,
                hash_lock: self.hash_lock,
                claimant: self.claimant,
                funder: self.funder,
                expires_at_epoch: self.expires_at_epoch,
                reservation_epochs: self.reservation_epochs,
                reserved_until_epoch: self.reserved_until_epoch,
                reservation_used: self.reservation_used,
                deadline_epoch: self.deadline(),
                counterparty_leg: self.counterparty_leg.clone(),
                status: self.status,
                balance: self.escrow.balance(),
            }
        }

        pub fn revealed_preimage(&self) -> Option<Vec<u8>> {
            self.revealed_preimage.clone()
        }
    }

    const MAX_COUNTERPARTY_LEG_CHARS: usize = 128;
    const MAX_PREIMAGE_BYTES: usize = 64;

    /// The hard cap on how long a reservation may hold off a refund.
    ///
    /// Bounded so the funder's worst case is knowable at funding, and small enough to fit inside the
    /// margin the L1 leg's fixed 720-block refund window leaves after the L2 deadline.
    const MAX_RESERVATION_EPOCHS: u64 = 4;

    #[derive(Clone, Copy, Debug, PartialEq, Eq)]
    pub enum HtlcStatus {
        Funded,
        Claimed,
        Refunded,
    }

    #[derive(Clone, Debug)]
    pub struct HtlcTermsV2 {
        pub resource: ResourceAddress,
        pub amount: Amount,
        pub hash_lock: Hash32,
        pub claimant: RistrettoPublicKeyBytes,
        pub funder: RistrettoPublicKeyBytes,
        pub expires_at_epoch: u64,
        pub reservation_epochs: u64,
        pub reserved_until_epoch: Option<u64>,
        pub reservation_used: bool,
        /// What `claim` and `refund` are actually decided against, so a reader need not recompute it.
        pub deadline_epoch: u64,
        pub counterparty_leg: String,
        pub status: HtlcStatus,
        pub balance: Amount,
    }
}
