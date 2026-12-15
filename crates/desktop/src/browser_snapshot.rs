//! A picture of what a browser pane shows, which Tauri has no way to take:
//! each platform's webview is asked directly. The picture comes back as a
//! PNG no wider than a browser window, whatever the screen's pixel density.

use std::io::Cursor;

use image::imageops::FilterType;
use image::ImageFormat;
use tauri::Webview;
use tokio::sync::oneshot;

/// The widest a picture is handed on: a browser window's width in points. A
/// denser screen's picture is scaled down to it, which keeps it legible and a
/// fraction of the size.
const MAX_WIDTH: u32 = 1280;

type Answer = oneshot::Sender<Result<Vec<u8>, String>>;

/// A PNG of what `webview` shows.
pub(crate) async fn capture(webview: &Webview) -> Result<Vec<u8>, String> {
    let (answer, answered) = oneshot::channel();
    #[cfg(target_os = "macos")]
    macos::capture(webview, answer)?;
    #[cfg(target_os = "linux")]
    gtk::capture(webview, answer)?;
    #[cfg(windows)]
    webview2::capture(webview, answer)?;
    #[cfg(not(any(target_os = "macos", target_os = "linux", windows)))]
    {
        let _ = (webview, answer);
        return Err("Pictures of a page are not supported on this platform".to_string());
    }
    let png = answered
        .await
        .map_err(|_| "The page went away before its picture was taken".to_string())??;
    tokio::task::spawn_blocking(move || fit(&png))
        .await
        .map_err(|e| format!("Could not scale the picture: {e}"))?
}

/// `png`, scaled down to `MAX_WIDTH` if it is wider.
fn fit(png: &[u8]) -> Result<Vec<u8>, String> {
    let picture = image::load_from_memory_with_format(png, ImageFormat::Png)
        .map_err(|e| format!("The page's picture could not be read: {e}"))?;
    if picture.width() <= MAX_WIDTH {
        return Ok(png.to_vec());
    }
    let height = (u64::from(picture.height()) * u64::from(MAX_WIDTH) / u64::from(picture.width()))
        .max(1) as u32;
    let scaled = picture.resize_exact(MAX_WIDTH, height, FilterType::Triangle);
    let mut out = Vec::new();
    scaled
        .write_to(&mut Cursor::new(&mut out), ImageFormat::Png)
        .map_err(|e| format!("The page's picture could not be written: {e}"))?;
    Ok(out)
}

#[cfg(target_os = "macos")]
mod macos {
    use std::cell::Cell;

    use block2::RcBlock;
    use objc2::rc::Retained;
    use objc2::runtime::AnyObject;
    use objc2::{class, msg_send};
    use objc2_foundation::NSString;
    use tauri::Webview;

    use super::Answer;

    /// `NSBitmapImageFileTypePNG`.
    const PNG: usize = 4;

    pub fn capture(webview: &Webview, answer: Answer) -> Result<(), String> {
        webview
            .with_webview(move |platform| {
                // SAFETY: `inner` is the pane's live WKWebView, on the main
                // thread, where `with_webview` calls back.
                let view = unsafe { &*platform.inner().cast::<AnyObject>() };
                // WebKit answers once; the block only has to hand that on.
                let answer = Cell::new(Some(answer));
                let done = RcBlock::new(move |image: *mut AnyObject, error: *mut AnyObject| {
                    // SAFETY: WebKit hands over an NSImage or an NSError, each
                    // live for the call, on the main thread.
                    let outcome = match unsafe { image.as_ref() } {
                        Some(image) => unsafe { png_of(image) },
                        None => Err(unsafe { error.as_ref() }
                            .and_then(|error| {
                                let description: Option<Retained<NSString>> =
                                    unsafe { msg_send![error, localizedDescription] };
                                description
                            })
                            .map_or_else(
                                || "WebKit took no picture of the page".to_string(),
                                |description| description.to_string(),
                            )),
                    };
                    if let Some(answer) = answer.take() {
                        // Nothing is waiting if the caller went meanwhile.
                        answer.send(outcome).ok();
                    }
                });
                // SAFETY: WKWebView's takeSnapshotWithConfiguration:
                // completionHandler:, on the main thread; no configuration
                // takes the whole of the view.
                let _: () = unsafe {
                    msg_send![
                        view,
                        takeSnapshotWithConfiguration: std::ptr::null::<AnyObject>(),
                        completionHandler: &*done
                    ]
                };
            })
            .map_err(|e| e.to_string())
    }

    /// `image`, an NSImage, as PNG.
    ///
    /// # Safety
    /// `image` must be a live NSImage, on the main thread.
    unsafe fn png_of(image: &AnyObject) -> Result<Vec<u8>, String> {
        let tiff: Option<Retained<AnyObject>> = msg_send![image, TIFFRepresentation];
        let tiff = tiff.ok_or("WebKit's picture holds no image")?;
        let bitmap: Option<Retained<AnyObject>> =
            msg_send![class!(NSBitmapImageRep), imageRepWithData: &*tiff];
        let bitmap = bitmap.ok_or("WebKit's picture could not be read")?;
        let properties: Retained<AnyObject> = msg_send![class!(NSDictionary), dictionary];
        let png: Option<Retained<AnyObject>> =
            msg_send![&*bitmap, representationUsingType: PNG, properties: &*properties];
        let png = png.ok_or("WebKit's picture could not be written as PNG")?;
        let length: usize = msg_send![&*png, length];
        let bytes: *const u8 = msg_send![&*png, bytes];
        if bytes.is_null() {
            return Err("WebKit's picture is empty".to_string());
        }
        // SAFETY: NSData's bytes, `length` of them, live while `png` is.
        Ok(std::slice::from_raw_parts(bytes, length).to_vec())
    }
}

#[cfg(target_os = "linux")]
mod gtk {
    use std::io::Cursor;

    use gtk::cairo;
    use tauri::Webview;
    use webkit2gtk::{SnapshotOptions, SnapshotRegion, WebViewExt};

    use super::Answer;

    pub fn capture(webview: &Webview, answer: Answer) -> Result<(), String> {
        webview
            .with_webview(move |platform| {
                platform.inner().snapshot(
                    SnapshotRegion::Visible,
                    SnapshotOptions::NONE,
                    None::<&webkit2gtk::gio::Cancellable>,
                    move |result| {
                        let outcome = result
                            .map_err(|e| e.to_string())
                            .and_then(|surface| png_of(&surface));
                        // Nothing is waiting if the caller went meanwhile.
                        answer.send(outcome).ok();
                    },
                );
            })
            .map_err(|e| e.to_string())
    }

    /// A cairo surface WebKitGTK drew the page on, as PNG.
    fn png_of(surface: &cairo::Surface) -> Result<Vec<u8>, String> {
        let mut surface = cairo::ImageSurface::try_from(surface.clone())
            .map_err(|_| "WebKitGTK's picture is not an image".to_string())?;
        if surface.format() != cairo::Format::ARgb32 && surface.format() != cairo::Format::Rgb24 {
            return Err(format!(
                "WebKitGTK's picture is in a format not read here: {:?}",
                surface.format()
            ));
        }
        let (width, height) = (surface.width(), surface.height());
        let stride = usize::try_from(surface.stride()).map_err(|e| e.to_string())?;
        let opaque = surface.format() == cairo::Format::Rgb24;
        let width_px = usize::try_from(width).map_err(|e| e.to_string())?;
        let data = surface.data().map_err(|e| e.to_string())?;
        let mut rgba = Vec::with_capacity(width_px * data.len() / stride.max(1) * 4);
        for row in data.chunks(stride) {
            // Cairo's 32 bits a pixel, native-endian: B, G, R, A on every
            // platform Wilkes runs on, with colour premultiplied by alpha.
            for pixel in row[..width_px * 4].chunks_exact(4) {
                let alpha = if opaque { 255 } else { pixel[3] };
                let straight = |channel: u8| match alpha {
                    0 => 0,
                    255 => channel,
                    _ => ((u16::from(channel) * 255 + u16::from(alpha) / 2) / u16::from(alpha))
                        .min(255) as u8,
                };
                rgba.extend_from_slice(&[
                    straight(pixel[2]),
                    straight(pixel[1]),
                    straight(pixel[0]),
                    alpha,
                ]);
            }
        }
        drop(data);
        let picture = image::RgbaImage::from_raw(width as u32, height as u32, rgba)
            .ok_or("WebKitGTK's picture is the wrong size")?;
        let mut out = Vec::new();
        picture
            .write_to(&mut Cursor::new(&mut out), image::ImageFormat::Png)
            .map_err(|e| e.to_string())?;
        Ok(out)
    }
}

#[cfg(windows)]
mod webview2 {
    use std::sync::{Arc, Mutex};

    use tauri::Webview;
    use webview2_com::CapturePreviewCompletedHandler;
    use webview2_com::Microsoft::Web::WebView2::Win32::COREWEBVIEW2_CAPTURE_PREVIEW_IMAGE_FORMAT_PNG;
    use windows::Win32::System::Com::{IStream, STATFLAG_NONAME, STATSTG, STREAM_SEEK_SET};
    use windows::Win32::UI::Shell::SHCreateMemStream;

    use super::Answer;

    pub fn capture(webview: &Webview, answer: Answer) -> Result<(), String> {
        let answer = Arc::new(Mutex::new(Some(answer)));
        let send = {
            let answer = Arc::clone(&answer);
            move |outcome: Result<Vec<u8>, String>| {
                if let Some(answer) = answer.lock().unwrap().take() {
                    // Nothing is waiting if the caller went meanwhile.
                    answer.send(outcome).ok();
                }
            }
        };
        webview
            .with_webview(move |platform| {
                let handler_send = send.clone();
                // SAFETY: COM calls on the pane's own live WebView2, on the
                // thread that made it, where `with_webview` calls back.
                let started = unsafe {
                    (|| -> windows_core::Result<()> {
                        let core = platform.controller().CoreWebView2()?;
                        let stream = SHCreateMemStream(None).ok_or_else(|| {
                            windows_core::Error::from(windows::Win32::Foundation::E_OUTOFMEMORY)
                        })?;
                        let written = stream.clone();
                        core.CapturePreview(
                            COREWEBVIEW2_CAPTURE_PREVIEW_IMAGE_FORMAT_PNG,
                            &stream,
                            &CapturePreviewCompletedHandler::create(Box::new(move |status| {
                                let outcome = status
                                    .map_err(|e| e.to_string())
                                    .and_then(|()| read_all(&written).map_err(|e| e.to_string()));
                                handler_send(outcome);
                                Ok(())
                            })),
                        )
                    })()
                };
                if let Err(e) = started {
                    send(Err(e.to_string()));
                }
            })
            .map_err(|e| e.to_string())
    }

    /// Everything `stream` holds, from its start.
    fn read_all(stream: &IStream) -> windows_core::Result<Vec<u8>> {
        // SAFETY: plain calls on a live in-memory stream, into a buffer as
        // large as each call is told.
        unsafe {
            let mut stat = STATSTG::default();
            stream.Stat(&mut stat, STATFLAG_NONAME)?;
            let size = usize::try_from(stat.cbSize).unwrap_or(usize::MAX);
            stream.Seek(0, STREAM_SEEK_SET, None)?;
            let mut bytes = vec![0u8; size];
            let mut filled = 0usize;
            while filled < size {
                let mut read = 0u32;
                let chunk = u32::try_from(size - filled).unwrap_or(u32::MAX);
                stream
                    .Read(bytes[filled..].as_mut_ptr().cast(), chunk, Some(&mut read))
                    .ok()?;
                if read == 0 {
                    break;
                }
                filled += read as usize;
            }
            bytes.truncate(filled);
            Ok(bytes)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn png(width: u32, height: u32) -> Vec<u8> {
        let mut out = Vec::new();
        image::RgbaImage::from_pixel(width, height, image::Rgba([10, 20, 30, 255]))
            .write_to(&mut Cursor::new(&mut out), ImageFormat::Png)
            .unwrap();
        out
    }

    #[test]
    fn a_picture_wider_than_a_browser_window_is_scaled_to_one() {
        let scaled = fit(&png(2560, 1800)).unwrap();
        let scaled = image::load_from_memory(&scaled).unwrap();
        assert_eq!((scaled.width(), scaled.height()), (1280, 900));
    }

    #[test]
    fn a_picture_that_fits_is_handed_on_as_it_is() {
        let small = png(800, 600);
        assert_eq!(fit(&small).unwrap(), small);
    }
}
