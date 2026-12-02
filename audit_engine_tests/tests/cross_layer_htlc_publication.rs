// CrossLayerHtlc publication qualification (no network, no publication).
//
// Everything an operator needs to know about the exact WASM before publishing it, computed by
// the pinned upstream engine itself rather than restated by hand:
//
//   p01 the module passes the engine's PUBLICATION admission path (`prevalidate_code` +
//       `compile_prevalidated`, the same pair `validate_code` runs when a template is
//       registered), not only the lenient load path tests use
//   p02 the ABI is exactly the one Shadow Swap's instruction builders target: names, kinds
//       (function vs method), argument names and argument count — a drift here would make the
//       browser build calls the template rejects
//   p03 the binary hash and, when an author key is supplied, the template address, using the
//       upstream derivation (`calculate_template_binary_hash`,
//       `PublishedTemplateAddress::from_author_and_binary_hash`)
//
// Inputs (environment):
//   CROSS_LAYER_HTLC_WASM            path to the REPRODUCIBLE artifact (tools/build-templates.sh).
//                                    When unset, the template is compiled from source here; that
//                                    build embeds host paths, so its hash is printed but NOT the
//                                    one to publish.
//   CROSS_LAYER_HTLC_EXPECT_SHA256   optional: the sha256 the artifact must have
//                                    (templates/WASM_SHA256SUMS.v0501).
//   TEMPLATE_AUTHOR_PUBLIC_KEY       optional: 64-hex public key of the publishing account; the
//                                    derived template address is printed for protocolDeployment.ts.
use sha2::{Digest, Sha256};
use tari_engine::wasm::WasmModule;
use tari_engine_types::published_template::PublishedTemplateAddress;
use tari_engine_types::template::calculate_template_binary_hash;
use tari_template_abi::FunctionKind;
use tari_template_lib::types::crypto::RistrettoPublicKeyBytes;

const CRATE_PATH: &str = env!("CARGO_MANIFEST_DIR");

fn artifact() -> (Vec<u8>, &'static str) {
    if let Ok(path) = std::env::var("CROSS_LAYER_HTLC_WASM") {
        let code = std::fs::read(&path).unwrap_or_else(|e| panic!("cannot read {path}: {e}"));
        return (code, "reproducible artifact");
    }
    let module = tari_template_test_tooling::compile::compile_template(
        format!("{CRATE_PATH}/../templates/cross_layer_htlc"),
        &[],
    )
    .expect("the template compiles");
    (
        module.code().to_vec(),
        "source build (host paths embedded; not the publication artifact)",
    )
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

#[test]
fn p01_p02_p03_publication_admission_abi_and_address() {
    let (code, origin) = artifact();
    let sha = hex(&Sha256::digest(&code));
    println!("artifact: {origin}");
    println!("size_bytes: {}", code.len());
    println!("sha256: {sha}");
    if let Ok(expected) = std::env::var("CROSS_LAYER_HTLC_EXPECT_SHA256") {
        assert_eq!(
            sha,
            expected.trim().to_lowercase(),
            "the artifact is not the pinned reproducible build"
        );
    }

    // p01: the registration path, which is stricter than `load_template_from_code`.
    let structure =
        WasmModule::prevalidate_code(&code).expect("publication pre-validation must pass");
    let def = WasmModule::compile_prevalidated(&code, structure.shape)
        .expect("publication compile must pass");

    // p02: the ABI the browser targets.
    assert_eq!(def.template_name(), "CrossLayerHtlc");
    println!("abi_version: {}", def.abi_version());
    let expect: &[(&str, bool, &[&str])] = &[
        (
            "fund",
            false,
            &[
                "asset",
                "hash_lock",
                "claimant",
                "expires_at_epoch",
                "counterparty_leg",
            ],
        ),
        ("claim", true, &["preimage"]),
        ("refund", true, &[]),
        ("terms", true, &[]),
        ("revealed_preimage", true, &[]),
    ];
    for (name, is_method, args) in expect {
        let f = def
            .get_function(name)
            .unwrap_or_else(|| panic!("ABI is missing {name}"));
        let method = matches!(f.kind, FunctionKind::Method(_));
        assert_eq!(method, *is_method, "{name}: function/method kind drifted");
        let names: Vec<&str> = f.arguments.iter().map(|a| a.name.as_str()).collect();
        assert_eq!(&names[..], *args, "{name}: arguments drifted");
        println!(
            "abi: {name} {} ({}) -> {:?}",
            if method { "method" } else { "function" },
            f.arguments
                .iter()
                .map(|a| format!("{}: {:?}", a.name, a.arg_type))
                .collect::<Vec<_>>()
                .join(", "),
            f.output
        );
    }
    // No other callable surface: in particular no admin, withdraw or upgrade entry point.
    let mut all: Vec<&str> = def.functions().iter().map(|f| f.name.as_str()).collect();
    all.sort_unstable();
    assert_eq!(
        all,
        vec!["claim", "fund", "refund", "revealed_preimage", "terms"],
        "unexpected callable surface"
    );

    // p03: the hashes an operator records.
    let binary_hash = calculate_template_binary_hash(&code);
    println!("template_binary_hash: {}", hex(binary_hash.as_ref()));
    if let Ok(author) = std::env::var("TEMPLATE_AUTHOR_PUBLIC_KEY") {
        let author = RistrettoPublicKeyBytes::from_hex(author.trim())
            .expect("TEMPLATE_AUTHOR_PUBLIC_KEY must be 64 hex");
        let address = PublishedTemplateAddress::from_author_and_binary_hash(&author, &binary_hash);
        println!(
            "template_address: {}",
            hex(address.as_template_address().as_ref())
        );
    } else {
        println!("template_address: (set TEMPLATE_AUTHOR_PUBLIC_KEY to derive it)");
    }
}
