//! Desktop cards (M4): one small window per card, on the desktop below every window, like the
//! Ubuntu widgets (src/lib/widgets.js). The popover works out which cards show and where (card
//! layout in cardLayout.js) and sends them here; each window loads card.html and draws its card.
//! Dragging a card by its header moves its window; the spot is saved once it stops moving.

use std::collections::{HashMap, HashSet};
use std::sync::Mutex;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, LogicalPosition, LogicalSize, Manager, Runtime, WebviewUrl};

const PREFIX: &str = "card-";
/// How long a card must stay still after a drag before its spot is saved.
const SETTLE: Duration = Duration::from_millis(400);

/// The built-in cards and custom ones (`custom-` and up to 16 letters or digits, as
/// cleanCustomWidget() in model.js checks).
pub fn is_card_id(id: &str) -> bool {
    matches!(id, "summary" | "issues" | "prs" | "boards")
        || id.strip_prefix("custom-").is_some_and(|rest| {
            (1..=16).contains(&rest.len())
                && rest
                    .chars()
                    .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit())
        })
}

/// The card id in a window label, if it's a card's window.
pub fn card_of(label: &str) -> Option<&str> {
    label.strip_prefix(PREFIX).filter(|id| is_card_id(id))
}

/// Where a card goes, in points from the top left of the main display.
#[derive(Debug, Clone, Deserialize)]
pub struct Place {
    pub id: String,
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

#[derive(Debug, Clone, Copy, Serialize)]
pub struct Rect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

/// A display: all of it, and the room the menu bar and the Dock leave (`work`), in points.
#[derive(Debug, Clone, Serialize)]
pub struct Display {
    #[serde(flatten)]
    pub frame: Rect,
    pub work: Rect,
    pub primary: bool,
}

#[derive(Default)]
pub struct Cards {
    /// Cards whose header was pressed: their next moves are a drag, saved once they stop.
    /// Moves made here (placing a card) are never saved.
    dragging: Mutex<HashSet<String>>,
    /// Bumped on every move of a card being dragged, so only the last one is saved.
    moves: Mutex<HashMap<String, u64>>,
}

impl Cards {
    /// Shows exactly these cards, where `places` says; closes the others.
    pub fn set<R: Runtime>(&self, app: &AppHandle<R>, places: Vec<Place>) -> Result<(), String> {
        if places.iter().any(|place| !is_card_id(&place.id)) {
            return Err("not a card".into());
        }
        for (label, window) in app.webview_windows() {
            if card_of(&label).is_some_and(|id| !places.iter().any(|p| p.id == id)) {
                let _ = window.destroy();
                self.dragging.lock().unwrap().remove(&label);
            }
        }
        for place in places {
            let label = format!("{PREFIX}{}", place.id);
            let width = place.width.clamp(160.0, 1200.0);
            let height = place.height.clamp(120.0, 1600.0);
            let window = match app.get_webview_window(&label) {
                Some(window) => window,
                None => {
                    let url = WebviewUrl::App(format!("card.html?id={}", place.id).into());
                    let window = tauri::WebviewWindowBuilder::new(app, &label, url)
                        .title("Source Glance")
                        .decorations(false)
                        .transparent(true)
                        .shadow(false)
                        .resizable(false)
                        .skip_taskbar(true)
                        .focused(false)
                        .visible(false)
                        .visible_on_all_workspaces(true)
                        .accept_first_mouse(true)
                        .inner_size(width, height)
                        .position(place.x, place.y)
                        .build()
                        .map_err(|e| e.to_string())?;
                    #[cfg(target_os = "macos")]
                    crate::macos::put_on_desktop(&window);
                    window
                }
            };
            self.dragging.lock().unwrap().remove(&label);
            let _ = window.set_size(LogicalSize::new(width, height));
            let _ = window.set_position(LogicalPosition::new(place.x, place.y));
            let _ = window.show();
        }
        Ok(())
    }

    /// Closes every card (the Top bar switch off, or quitting).
    pub fn close_all<R: Runtime>(&self, app: &AppHandle<R>) {
        let _ = self.set(app, Vec::new());
    }

    /// The card's header was pressed: it may be dragged now.
    pub fn drag_started(&self, id: &str) {
        if is_card_id(id) {
            self.dragging
                .lock()
                .unwrap()
                .insert(format!("{PREFIX}{id}"));
        }
    }

    /// A card's window moved. If it's being dragged, `save(id, x, y)` keeps the new spot once
    /// it stops.
    pub fn moved<R: Runtime>(
        &self,
        app: &AppHandle<R>,
        label: &str,
        save: impl FnOnce(&AppHandle<R>, &str, i32, i32) + Send + 'static,
    ) {
        let Some(id) = card_of(label).map(String::from) else {
            return;
        };
        if !self.dragging.lock().unwrap().contains(label) {
            return;
        }
        let generation = {
            let mut moves = self.moves.lock().unwrap();
            let n = moves.entry(label.to_string()).or_insert(0);
            *n += 1;
            *n
        };
        let app = app.clone();
        let label = label.to_string();
        std::thread::spawn(move || {
            std::thread::sleep(SETTLE);
            let cards = app.state::<Cards>();
            if cards.moves.lock().unwrap().get(&label) != Some(&generation) {
                return;
            }
            if !cards.dragging.lock().unwrap().remove(&label) {
                return;
            }
            let Some((x, y)) = logical_position(&app, &label) else {
                return;
            };
            save(&app, &id, x, y);
        });
    }
}

/// A window's top-left corner in points.
fn logical_position<R: Runtime>(app: &AppHandle<R>, label: &str) -> Option<(i32, i32)> {
    let window = app.get_webview_window(label)?;
    let scale = window.scale_factor().ok()?;
    let position = window.outer_position().ok()?.to_logical::<f64>(scale);
    Some((position.x.round() as i32, position.y.round() as i32))
}

/// The displays, in points, the main one marked.
pub fn displays<R: Runtime>(app: &AppHandle<R>) -> Vec<Display> {
    let primary = app.primary_monitor().ok().flatten();
    let primary_origin = primary.as_ref().map(|m| *m.position());
    app.available_monitors()
        .unwrap_or_default()
        .into_iter()
        .map(|monitor| {
            let scale = monitor.scale_factor();
            let position = monitor.position();
            let size = monitor.size();
            let work = monitor.work_area();
            Display {
                frame: Rect {
                    x: position.x as f64 / scale,
                    y: position.y as f64 / scale,
                    width: size.width as f64 / scale,
                    height: size.height as f64 / scale,
                },
                work: Rect {
                    x: work.position.x as f64 / scale,
                    y: work.position.y as f64 / scale,
                    width: work.size.width as f64 / scale,
                    height: work.size.height as f64 / scale,
                },
                primary: primary_origin == Some(*position),
            }
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_card_ids_name_card_windows() {
        for id in [
            "summary",
            "issues",
            "prs",
            "boards",
            "custom-a1",
            "custom-0123456789abcdef",
        ] {
            assert!(is_card_id(id), "{id}");
        }
        for id in [
            "",
            "projects",
            "custom-",
            "custom-ABC",
            "custom-0123456789abcdefg",
            "custom-a/../b",
            "summary?x=1",
        ] {
            assert!(!is_card_id(id), "{id}");
        }
        assert_eq!(card_of("card-summary"), Some("summary"));
        assert_eq!(card_of("card-nope"), None);
        assert_eq!(card_of("popover"), None);
    }
}
