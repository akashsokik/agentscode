fn main() {
    if let Err(error) = podcode_mcp::run() {
        eprintln!("podcode-mcp: {error}");
        std::process::exit(1);
    }
}
