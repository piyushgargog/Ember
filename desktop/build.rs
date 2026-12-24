//! The icon and the details Windows shows for ember.exe.
fn main() {
    println!("cargo:rerun-if-changed=installer/ember.ico");
    println!("cargo:rustc-env=EMBER_VERSION={}", env!("CARGO_PKG_VERSION").replace('-', "."));
    #[cfg(windows)]
    {
        let mut about = winresource::WindowsResource::new();
        about.set_icon("installer/ember.ico").set("ProductName", "Ember").set("FileDescription", "Ember").set("LegalCopyright", "© 2026 Piyush Garg. All rights reserved.");
        about.compile().expect("the Windows SDK's rc.exe is needed");
    }
}
