//! Remove history navigation only; keep WebKit's copy, link and editing menus.
use block2::RcBlock;
use objc2::rc::Retained;
use objc2::runtime::ProtocolObject;
use objc2_app_kit::{NSMenu, NSMenuDidBeginTrackingNotification, NSUserInterfaceItemIdentification};
use objc2_foundation::{NSNotification, NSNotificationCenter, NSObjectProtocol};
use std::{cell::RefCell, ptr::NonNull};

thread_local! {
    static OBSERVER: RefCell<Option<Retained<ProtocolObject<dyn NSObjectProtocol>>>> = const { RefCell::new(None) };
}

fn remove_history_items(menu: &NSMenu) {
    for item in menu.itemArray() {
        // These are WebKit's identifiers, not localized menu titles. No private API is called.
        if item.identifier().is_some_and(|id| matches!(id.to_string().as_str(),
            "WKMenuItemIdentifierGoBack" | "WKMenuItemIdentifierGoForward")) {
            menu.removeItem(&item);
        }
    }
}

pub fn init() {
    let block = RcBlock::new(|notification: NonNull<NSNotification>| {
        // AppKit posts menu tracking notifications on the main thread, with the menu as object.
        let notification = unsafe { notification.as_ref() };
        if let Some(menu) = notification.object().and_then(|o| o.downcast::<NSMenu>().ok()) {
            remove_history_items(&menu);
        }
    });
    // Observe synchronously so filtering finishes before the menu tracks user input.
    let observer = unsafe {
        NSNotificationCenter::defaultCenter().addObserverForName_object_queue_usingBlock(
            Some(NSMenuDidBeginTrackingNotification), None, None, &block)
    };
    OBSERVER.with(|slot| *slot.borrow_mut() = Some(observer));
}
