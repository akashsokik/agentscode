use std::{env, fs, path::PathBuf};
fn main() {
    println!("cargo:rerun-if-changed=tools.json");
    let out = PathBuf::from(env::var_os("OUT_DIR").unwrap()).join("tools.json");
    fs::copy("tools.json", out).unwrap();
}
