//! The Rust snippet of the README is compiled as written: `docs/snippets/builder.rs` is that snippet, and
//! `test/snippets.test.ts` checks that the README shows exactly this file.

#[allow(dead_code)]
fn readme_builder() -> tauri::Builder<tauri::Wry> {
    include!("../docs/snippets/builder.rs")
}

#[test]
fn the_readme_builder_snippet_compiles() {
    // compiling is the test: building a `tauri::Builder` needs no window system, and the function above is never called
    let _ = readme_builder;
}
