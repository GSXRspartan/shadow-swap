//! template-publication <template.wasm> [author_public_key_hex]
//!
//! tari_walletd's `transactions.publish_template` does not publish the bytes it is given: it
//! first runs wasm-opt (applications/tari_walletd/src/services/wasm_optimizer.rs) and publishes
//! the OUTPUT, falling back to the input only if optimisation fails. The template address is
//! derived from the published bytes, so "this source -> this address" is checkable only by
//! reproducing that step. This tool does, with the same wasm-opt version and passes, then runs
//! the engine's publication admission (`WasmModule::validate_code`) on the result and derives:
//!   template_binary_hash = Blake2b-32(domain "com.tari.ootle.engine", label "Template", bytes)
//!   template_address     = template_hasher32(author_public_key, template_binary_hash)
use sha2::{Digest, Sha256};
use tari_engine::wasm::WasmModule;
use tari_engine_types::published_template::PublishedTemplateAddress;
use tari_engine_types::template::calculate_template_binary_hash;
use tari_template_lib::types::crypto::RistrettoPublicKeyBytes;
use wasm_opt::{Feature, OptimizationOptions, Pass};

fn hex(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let input = args
        .get(1)
        .expect("usage: template-publication <template.wasm> [author_public_key_hex]");
    let original = std::fs::read(input).expect("read wasm");
    let dir = tempfile::tempdir().expect("tempdir");
    let out = dir.path().join("output.wasm");
    // Identical to tari_walletd v0.50.1 optimize_wasm_template.
    OptimizationOptions::new_optimize_for_size()
        .enable_feature(Feature::BulkMemory)
        .enable_feature(Feature::ReferenceTypes)
        .disable_feature(Feature::Simd)
        .disable_feature(Feature::RelaxedSimd)
        .add_pass(Pass::StripDebug)
        .add_pass(Pass::StripProducers)
        .add_pass(Pass::StripTargetFeatuers)
        .run(input, &out)
        .expect("wasm-opt");
    let published = std::fs::read(&out).expect("read optimized");
    // `--out <path>` keeps the exact bytes walletd would publish, so another cohort's engine can
    // be asked whether IT would admit them (tools/template-compat-057).
    if let Some(i) = args.iter().position(|a| a == "--out") {
        let dest = args.get(i + 1).expect("--out needs a path");
        std::fs::write(dest, &published).expect("write optimized");
        println!("published_written_to: {dest}");
    }
    println!("input_sha256: {}", hex(&Sha256::digest(&original)));
    println!("input_bytes: {}", original.len());
    println!("published_sha256: {}", hex(&Sha256::digest(&published)));
    println!("published_bytes: {}", published.len());
    let def = WasmModule::validate_code(&published)
        .expect("the published bytes must pass the engine's publication admission");
    println!(
        "admission: OK ({}), {} callable functions",
        def.template_name(),
        def.functions().len()
    );
    let binary_hash = calculate_template_binary_hash(&published);
    println!("template_binary_hash: {}", hex(binary_hash.as_ref()));
    if let Some(author) = args.get(2) {
        let author = RistrettoPublicKeyBytes::from_hex(author).expect("author key: 64 hex");
        let address = PublishedTemplateAddress::from_author_and_binary_hash(&author, &binary_hash);
        println!(
            "template_address: {}",
            hex(address.as_template_address().as_ref())
        );
    }
}
