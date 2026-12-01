fn main() {
    // Cargo uses SemVer build metadata for the public fourth version component.
    let version = std::env::var("CARGO_PKG_VERSION").unwrap().replace('+', ".");
    println!("cargo:rustc-env=FLUID_RELEASE_VERSION={version}");
    #[cfg(feature = "desktop")]
    tauri_build::build()
}
