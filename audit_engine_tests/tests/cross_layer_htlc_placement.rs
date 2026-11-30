// Where the substates of a real CrossLayerHtlc escrow and a real claim live, measured in the engine.
//
// The consensus question (can a third party deadlock a claim?) turns on placement: a cross-committee
// pledge deadlock needs two transactions contending for substates held by DIFFERENT committees. On
// Esmeralda (`NumPreshards::current()` = P256) a substate's shard is the first byte of its address,
// and an address begins with its entity id (`SubstateAddress::from_object_key`: "concatenate
// (entity_id, component_key), and version"). So two substates of one entity are always in one shard,
// whatever the committee layout.
//
// This test establishes, for the actual template rather than by reading:
//   pl01 an escrow's component and the vault it holds share an entity id (so: one shard)
//   pl02 the exact set of substates a claim WRITES, and which of them a counterparty can name
use tari_engine_types::substate::SubstateId;
use tari_engine_types::virtual_substate::{VirtualSubstate, VirtualSubstateId};
use tari_ootle_common_types::substate_type::SubstateType;
use tari_ootle_transaction::args;
use tari_template_lib::types::{Amount, ComponentAddress, Hash32, ResourceAddress};
use tari_template_test_tooling::TemplateTest;

use ootle_byte_type::ToByteType;
use sha2::{Digest, Sha256};
use tari_crypto::{
    keys::{PublicKey as _, SecretKey as _},
    ristretto::{RistrettoPublicKey, RistrettoSecretKey},
};

const CRATE_PATH: &str = env!("CARGO_MANIFEST_DIR");

/// The first byte of a substate's address: its shard under P256.
fn shard_byte(id: &SubstateId) -> u8 {
    id.to_object_key().as_ref()[0]
}

/// EntityId is ONE byte (`EntityId::LENGTH = 1`: "a single byte is a sufficient prefix to 'bind' a
/// substate to a particular shard given that max NumPreshards is 256"). So the entity id IS the shard.
fn entity_prefix(id: &SubstateId) -> Vec<u8> {
    id.to_object_key().as_ref()[..1].to_vec()
}

#[test]
fn pl01_pl02_escrow_placement_and_claim_write_set() {
    let mut t = TemplateTest::new(CRATE_PATH, ["../templates/cross_layer_htlc", "templates/faucet"]);
    t.enable_auto_add_proofs_from_signers();
    t.set_virtual_substate(VirtualSubstateId::CurrentEpoch, VirtualSubstate::CurrentEpoch(10));
    let (funder, funder_proof, funder_key) = t.create_funded_account();
    let (claimant, claimant_proof, claimant_key) = t.create_funded_account();

    let f: ComponentAddress = t.call_function(
        "TestFaucet",
        "mint_with_symbol",
        args![Amount::from(1_000_000_000_000u64), "TARI".to_string()],
        vec![],
    );
    let x: ResourceAddress = t
        .get_previous_output_address(SubstateType::Resource)
        .as_resource_address()
        .unwrap();
    let tx = t
        .transaction()
        .call_method(f, "take_free_coins", args![])
        .put_last_instruction_output_on_workspace("c")
        .call_method(funder, "deposit", args![Workspace("c")]);
    t.build_and_execute(tx, vec![]).expect_success();

    let secret = RistrettoSecretKey::random(&mut rand::rng());
    let preimage = RistrettoPublicKey::from_secret_key(&secret).to_byte_type().as_bytes().to_vec();
    let digest: [u8; 32] = Sha256::digest(&preimage).into();
    let hash = Hash32::from_array(digest);
    let claimant_pk = RistrettoPublicKey::from_secret_key(&claimant_key).to_byte_type();

    let tmpl = t.get_template_address("CrossLayerHtlc");
    let tx = t
        .transaction()
        .call_method(funder, "withdraw", args![x, Amount::from(1_000_000u64)])
        .put_last_instruction_output_on_workspace("a")
        .call_function(tmpl, "fund", args![Workspace("a"), hash, claimant_pk, 20u64, "leg".to_string()])
        .build_and_seal(&funder_key);
    let funded = t.execute_expect_success(tx, vec![funder_proof]);
    let diff = funded.finalize.result.accept().expect("fund accepted");

    let ups: Vec<SubstateId> = diff.up_iter().map(|(id, _)| id.clone()).collect();
    let escrow = ups.iter().find(|id| id.is_component() && !id.to_string().contains(&funder.to_string()))
        .cloned()
        .expect("the escrow component is created");
    let escrow_vaults: Vec<&SubstateId> = ups
        .iter()
        .filter(|id| id.is_vault() && entity_prefix(id) == entity_prefix(&escrow))
        .collect();

    println!("== pl01: placement of the escrow (P256: shard = first address byte) ==");
    for id in &ups {
        println!("  created {:<14} shard byte {:#04x}  {}", kind(id), shard_byte(id), id);
    }
    assert_eq!(
        escrow_vaults.len(),
        1,
        "exactly one vault shares the escrow component's entity id"
    );
    assert_eq!(
        shard_byte(escrow_vaults[0]),
        shard_byte(&escrow),
        "the escrow's vault is in the escrow component's shard"
    );
    let resource_id = SubstateId::Resource(x);
    println!("  the TARI resource      shard byte {:#04x}", shard_byte(&resource_id));
    println!("  the claimant's account shard byte {:#04x}", shard_byte(&SubstateId::Component(claimant)));

    // pl02: the write set of a real claim (claim, then deposit into the claimant's account).
    let escrow_addr = escrow.as_component_address().unwrap();
    let tx = t
        .transaction()
        .call_method(escrow_addr, "claim", args![preimage.clone()])
        .put_last_instruction_output_on_workspace("out")
        .call_method(claimant, "deposit", args![Workspace("out")])
        .build_and_seal(&claimant_key);
    let claimed = t.execute_expect_success(tx, vec![claimant_proof]);
    let cdiff = claimed.finalize.result.accept().expect("claim accepted");
    println!("== pl02: substates a claim WRITES ==");
    let mut writes = Vec::new();
    for (id, _) in cdiff.down_iter().map(|(id, v)| (id.clone(), v)) {
        writes.push(id);
    }
    writes.sort_by_key(|id| id.to_string());
    writes.dedup();
    for id in &writes {
        let nameable = entity_prefix(id) == entity_prefix(&escrow);
        println!(
            "  writes {:<14} shard byte {:#04x}  {}  {}",
            kind(id),
            shard_byte(id),
            if nameable { "[escrow entity: the funder knows it]" } else { "[claimant side]" },
            id
        );
    }
    assert!(writes.contains(&escrow), "a claim writes the escrow component");
    assert!(writes.iter().any(|id| *id == *escrow_vaults[0]), "and its vault");
}

fn kind(id: &SubstateId) -> &'static str {
    match id {
        SubstateId::Component(_) => "Component",
        SubstateId::Vault(_) => "Vault",
        SubstateId::Resource(_) => "Resource",
        SubstateId::NonFungible(_) => "NonFungible",
        SubstateId::TransactionReceipt(_) => "Receipt",
        SubstateId::Template(_) => "Template",
        _ => "Other",
    }
}
