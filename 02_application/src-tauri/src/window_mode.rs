//! The frameless main window keeps its normal bounds across view changes.
use serde_json::{Value, json};
use tauri::{LogicalSize, Manager, PhysicalPosition, PhysicalSize, WebviewWindow};

pub struct RestoreBounds {
    position: PhysicalPosition<i32>,
    size: PhysicalSize<u32>,
    maximized: bool,
    fullscreen: bool,
}

fn err(e: tauri::Error) -> String {
    e.to_string()
}

pub fn status(window: &WebviewWindow) -> Result<Value, String> {
    Ok(json!({
        "maximized": window.is_maximized().map_err(err)?,
        "fullscreen": window.is_fullscreen().map_err(err)?,
    }))
}

pub fn toggle(window: &WebviewWindow, fullscreen: bool) -> Result<Value, String> {
    let active = window.is_fullscreen().map_err(err)?;
    if fullscreen || active {
        window.set_fullscreen(!active).map_err(err)?;
    } else if window.is_maximized().map_err(err)? {
        window.unmaximize().map_err(err)?;
    } else {
        window.maximize().map_err(err)?;
    }
    status(window)
}

impl RestoreBounds {
    fn restore(&self, window: &WebviewWindow) -> Result<(), String> {
        let config = window
            .config()
            .app
            .windows
            .iter()
            .find(|w| w.label == window.label())
            .ok_or("Missing main window configuration")?;
        window
            .set_min_size(
                config
                    .min_width
                    .zip(config.min_height)
                    .map(|(w, h)| LogicalSize::new(w, h)),
            )
            .map_err(err)?;
        window.set_position(self.position).map_err(err)?;
        window.set_size(self.size).map_err(err)?;
        if self.maximized {
            window.maximize().map_err(err)?;
        }
        if self.fullscreen {
            window.set_fullscreen(true).map_err(err)?;
        }
        Ok(())
    }
}

pub fn compact(
    window: &WebviewWindow,
    saved: &mut Option<RestoreBounds>,
    payload: &Value,
) -> Result<(), String> {
    if !payload["compact"].as_bool().ok_or("Invalid compact mode")? {
        if let Some(bounds) = saved.as_ref() {
            bounds.restore(window)?;
            *saved = None;
        }
        return Ok(());
    }
    if saved.is_some() {
        return Ok(());
    }
    let number = |name: &str, min: f64| {
        payload[name]
            .as_f64()
            .filter(|n| (min..=16384.).contains(n))
            .ok_or_else(|| format!("Invalid {name}"))
    };
    let width = number("width", 120.)?;
    let height = number("height", 60.)?;
    let dx = number("offsetX", 0.)?;
    let dy = number("offsetY", 0.)?;
    // Measure against the visible client origin. Maximized windows can have
    // invisible resize borders outside the work area on Windows.
    let origin = window.inner_position().map_err(err)?;
    let scale = window.scale_factor().map_err(err)?;
    let fullscreen = window.is_fullscreen().map_err(err)?;
    if fullscreen {
        window.set_fullscreen(false).map_err(err)?;
    }
    let maximized = window.is_maximized().map_err(err)?;
    if maximized {
        window.unmaximize().map_err(err)?;
    }
    let bounds = RestoreBounds {
        position: window.outer_position().map_err(err)?,
        size: window.inner_size().map_err(err)?,
        maximized,
        fullscreen,
    };
    let result = (|| {
        window.set_min_size(Some(LogicalSize::new(width.min(620.), height.min(360.))))?;
        window.set_size(LogicalSize::new(width, height))?;
        window.set_position(PhysicalPosition::new(
            origin.x + (dx * scale).round() as i32,
            origin.y + (dy * scale).round() as i32,
        ))
    })();
    if let Err(error) = result {
        let _ = bounds.restore(window);
        return Err(err(error));
    }
    *saved = Some(bounds);
    Ok(())
}
