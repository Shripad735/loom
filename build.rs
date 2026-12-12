fn main() -> std::io::Result<()> {
    println!("cargo:rerun-if-changed=assets/loom.ico");
    winresource::WindowsResource::new()
        .set_icon("assets/loom.ico")
        .set("ProductName", "Loom")
        .set("FileDescription", "Loom Markdown and JSON Editor")
        .set("OriginalFilename", "Loom.exe")
        .compile()
}
