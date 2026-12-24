fn main() {
    // 图标文件变更时重跑构建脚本，确保 Windows 资源（resource.lib/exe 图标）与窗口图标同步刷新。
    // 否则 Cargo 会复用旧 resource.lib，编译出的 exe 仍携带旧图标。
    println!("cargo:rerun-if-changed=icons");
    println!("cargo:rerun-if-changed=icons/icon.ico");
    println!("cargo:rerun-if-changed=icons/icon.png");
    println!("cargo:rerun-if-changed=icons/icon.svg");
    tauri_build::build();
}
