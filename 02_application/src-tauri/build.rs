#[path = "src/feedback_config.rs"]
mod feedback_config;

fn main() {
    println!("cargo:rerun-if-changed=feedback-url.txt");
    let config = std::fs::read_to_string("feedback-url.txt").expect("Missing feedback-url.txt");
    let url = feedback_config::public_endpoint(&config).expect(
        "Use one public https://your-domain/v1/feedback line in feedback-url.txt or leave blank. Never enter a webhook or token.",
    );
    println!("cargo:rustc-env=ADJUTANT_PUBLIC_FEEDBACK_URL={url}");
    if std::env::var_os("CARGO_FEATURE_DESKTOP").is_some() {
        tauri_build::build()
    }
}
