fn main() {
    tauri_plugin::Builder::new(&["pick_images"])
        .android_path("android")
        .ios_path("ios")
        .build();
}
