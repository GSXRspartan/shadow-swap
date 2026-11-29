// The shared suite (tests/cross_layer_htlc.rs, a symlink) compiles the template from
// CROSS_LAYER_HTLC_TEMPLATE_DIR, resolved against this crate: here, a manifest pinning v0.57.0 whose
// [lib] path is the one lib.rs. `htlc_engine_057` enables the published-artifact harness, which
// needs v0.57.0's `TemplateTest::from_package` and does not exist on v0.50.1.
fn main() {
    println!("cargo:rustc-env=CROSS_LAYER_HTLC_TEMPLATE_DIR=templates/cross_layer_htlc");
    println!("cargo::rustc-check-cfg=cfg(htlc_engine_057)");
    println!("cargo:rustc-cfg=htlc_engine_057");
    println!("cargo:rerun-if-changed=build.rs");
}
