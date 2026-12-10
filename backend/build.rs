// rust-embed reads `../dist` at compile time. A fresh checkout has no Vite
// build, so create a clearly marked placeholder before the macro derives the
// asset table. This keeps `cargo check`, `clippy` and `test` working without a
// prebuilt frontend while never shipping the placeholder in a normal build
// (`npm run build` overwrites it).
use std::{env, fs, path::PathBuf};

fn main() {
    let manifest = PathBuf::from(env::var("CARGO_MANIFEST_DIR").expect("CARGO_MANIFEST_DIR"));
    let dist = manifest.join("../dist");
    let index = dist.join("index.html");
    let placeholder = !index.is_file();
    if placeholder {
        fs::create_dir_all(&dist).expect("create dist directory");
        const PLACEHOLDER: &str = concat!(
            "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\">",
            "<meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">",
            "<title>Nimbus</title></head><body>",
            "<h1>Nimbus frontend is not built</h1>",
            "<p>Run <code>npm ci &amp;&amp; npm run build</code> to generate <code>dist/</code>, then rebuild the Rust binary.</p>",
            "</body></html>"
        );
        fs::write(&index, PLACEHOLDER).expect("write placeholder frontend");
    }
    if placeholder {
        println!("cargo:rustc-env=NIMBUS_FRONTEND_PLACEHOLDER=1");
    }
    println!("cargo:rerun-if-changed=build.rs");
    println!("cargo:rerun-if-changed=../dist");
}
