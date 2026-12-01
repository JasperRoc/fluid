fn main() {
    let package = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../package.json");
    println!("cargo:rerun-if-changed={}", package.display());
    let package: serde_json::Value = serde_json::from_slice(&std::fs::read(package).unwrap()).unwrap();
    let version = package["version"]
        .as_str()
        .expect("Missing public release version");
    println!("cargo:rustc-env=FLUID_RELEASE_VERSION={version}");
    #[cfg(feature = "desktop")]
    tauri_build::build()
}
