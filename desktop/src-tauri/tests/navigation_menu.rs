#[cfg(target_os = "macos")]
#[path = "../src/navigation.rs"]
mod navigation;

#[cfg(target_os = "macos")]
fn main() {
    use objc2::MainThreadMarker;
    use objc2_app_kit::{NSMenu, NSMenuItem, NSMenuDidBeginTrackingNotification, NSUserInterfaceItemIdentification};
    use objc2_foundation::{NSNotificationCenter, NSString};
    let mtm = MainThreadMarker::new().unwrap();
    navigation::init();
    let menu = NSMenu::new(mtm);
    for id in ["WKMenuItemIdentifierGoBack", "WKMenuItemIdentifierCopy", "WKMenuItemIdentifierGoForward", "WKMenuItemIdentifierPaste", "WKMenuItemIdentifierOpenLink"] {
        let item = NSMenuItem::new(mtm);
        item.setIdentifier(Some(&NSString::from_str(id)));
        menu.addItem(&item);
    }
    for _ in 0..2 {
        unsafe { NSNotificationCenter::defaultCenter().postNotificationName_object(NSMenuDidBeginTrackingNotification, Some(&menu)); }
        let ids: Vec<_> = menu.itemArray().iter().map(|item| item.identifier().unwrap().to_string()).collect();
        assert_eq!(ids, ["WKMenuItemIdentifierCopy", "WKMenuItemIdentifierPaste", "WKMenuItemIdentifierOpenLink"]);
    }
    println!("navigation menu: history removed, copy/paste/link preserved, repeated opening stable");
}

#[cfg(not(target_os = "macos"))]
fn main() { println!("AppKit menu regression is macOS-only"); }
