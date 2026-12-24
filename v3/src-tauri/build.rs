fn main() {
    tauri_build::build();
    // Recent MinGW GCC adds a second manifest after Tauri's own RT_MANIFEST.
    // Retain the toolchain's other end files and scope the change to this binary.
    if std::env::var("TARGET").as_deref() != Ok("x86_64-pc-windows-gnu")
        || std::env::var_os("RUSTC_LINKER").is_some()
    {
        return;
    }
    let Ok(output) = std::process::Command::new("gcc").arg("-dumpspecs").output() else {
        return;
    };
    let specs = String::from_utf8_lossy(&output.stdout);
    let mut lines = specs.lines();
    if lines.find(|line| *line == "*endfile:").is_none() {
        return;
    }
    let Some(end) = lines.next() else { return };
    let extra = "%{!shared:%:if-exists(default-manifest.o%s)}";
    if end.contains(extra) && end.contains("crtend.o") {
        let path = std::path::PathBuf::from(std::env::var_os("OUT_DIR").unwrap())
            .join("tauri-manifest.specs");
        std::fs::write(&path, format!("*endfile:\n{}\n\n", end.replace(extra, ""))).unwrap();
        println!("cargo:rustc-link-arg-bins=-specs={}", path.display());
    }
}
