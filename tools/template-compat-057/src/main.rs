//! template-compat-057 <template.wasm> [author_public_key_hex]
//!
//! Shadow Swap's CrossLayerHtlc artifact is built against the Ootle v0.50.1 cohort. A live
//! network may be running something newer. A successful COMPILE against v0.57.0 says nothing
//! about whether a v0.50.1-built binary would be admitted there, because admission is the
//! engine's own `WasmModule::validate` / `validate_and_load`: custom-section rules, module-structure rules, the
//! branch-table cap added in v0.56, and decoding the embedded template definition.
//!
//! So this runs exactly that, with the v0.57.0 engine, on whatever artifact it is given, and
//! prints the definition it extracted plus the binary hash and template address v0.57.0 derives.
//! Compare those against tools/template-publication's v0.50.1 figures: if the hashes agree, the
//! same artifact publishes to the same address on both cohorts.
use sha2::{Digest, Sha256};
use tari_engine::wasm::WasmModule;
use tari_engine_types::published_template::PublishedTemplateAddress;
use tari_engine_types::template::calculate_template_binary_hash;
use tari_template_abi::FunctionKind;
use tari_template_lib::types::crypto::RistrettoPublicKeyBytes;

fn hex(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let input = args
        .get(1)
        .expect("usage: template-compat-057 <template.wasm> [author_public_key_hex]");
    let code = std::fs::read(input).expect("read wasm");
    println!("engine_cohort: tari-ootle v0.57.0");
    println!("artifact_sha256: {}", hex(&Sha256::digest(&code)));
    println!("artifact_bytes: {}", code.len());

    // v0.57 renamed the admission entry point: `validate` applies the publication rules (custom
    // sections, module structure, the TemplateDef and the exports) and `validate_and_load` then
    // compiles, which is what a publishing validator does. v0.50.1 spelled the same pair
    // `prevalidate_code` + `compile_prevalidated` (exposed as `validate_code`).
    let loaded = WasmModule::validate_and_load(&code)
        .expect("the v0.57.0 engine must admit this artifact for publication");
    let def = loaded.template_def();
    println!("admission: OK");
    println!("template_name: {}", def.template_name());
    println!("abi_version: {}", def.abi_version());
    let mut names: Vec<&str> = def.functions().iter().map(|f| f.name.as_str()).collect();
    names.sort_unstable();
    println!("callable: {}", names.join(", "));
    for f in def.functions() {
        let kind = if matches!(f.kind, FunctionKind::Method(_)) {
            "method"
        } else {
            "function"
        };
        println!(
            "abi: {} {} ({}) -> {:?}",
            f.name,
            kind,
            f.arguments
                .iter()
                .map(|a| format!("{}: {:?}", a.name, a.arg_type))
                .collect::<Vec<_>>()
                .join(", "),
            f.output
        );
    }
    let binary_hash = calculate_template_binary_hash(&code);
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
