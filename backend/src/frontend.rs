//! Static frontend delivery.
//!
//! Production binaries embed the Vite output from `../dist` with `rust-embed`.
//! During development (and whenever `NIMBUS_DIST_DIR` points at a real build)
//! the same files are read from disk, so `vite build` results can be inspected
//! without recompiling the backend. Vite's HMR server remains the primary
//! development workflow; the backend only needs to serve the SPA fallback.

use std::{
    fs,
    path::{Path, PathBuf},
};

use axum::{
    body::Body,
    http::{Method, StatusCode, header},
    response::{IntoResponse, Response},
};
use percent_encoding::percent_decode_str;
use rust_embed::Embed;

#[derive(Embed)]
#[folder = "../dist"]
struct Assets;

/// Serves the built SPA from disk or from the binary.
#[derive(Clone, Debug)]
pub struct Frontend {
    disk: Option<PathBuf>,
}

impl Frontend {
    /// `configured` is `NIMBUS_DIST_DIR`, defaulting to `dist`.
    pub fn new(configured: PathBuf) -> Self {
        let disk = configured
            .join("index.html")
            .is_file()
            .then_some(configured);
        Self { disk }
    }

    /// Human-readable source used in startup logs.
    pub fn source(&self) -> &'static str {
        if self.use_disk() { "disk" } else { "embedded" }
    }

    fn use_disk(&self) -> bool {
        let Some(_disk) = &self.disk else {
            return false;
        };
        // Release builds prefer the embedded bundle so the binary is
        // self-contained unless the build-time bundle was the placeholder.
        // Debug builds pick up a freshly built `dist/`.
        cfg!(debug_assertions)
            || option_env!("NIMBUS_FRONTEND_PLACEHOLDER") == Some("1")
            || Assets::get("index.html").is_none()
    }

    /// Serve a request that reached the SPA fallback.
    ///
    /// Unknown paths without a file extension fall back to `index.html`.
    /// Missing asset-like paths return 404 instead of an HTML page so that
    /// stale or mistyped script URLs fail loudly.
    pub async fn serve(&self, request: axum::extract::Request) -> Response {
        let head = request.method() == Method::HEAD;
        if !matches!(*request.method(), Method::GET | Method::HEAD) {
            return StatusCode::METHOD_NOT_ALLOWED.into_response();
        }
        let Some(path) = normalize(request.uri().path()) else {
            return StatusCode::NOT_FOUND.into_response();
        };
        let index = path == "index.html";
        let candidate = if path.is_empty() || path.ends_with('/') {
            format!("{path}index.html")
        } else {
            path.clone()
        };

        if let Some(response) = self.load(&candidate, head, index || candidate == "index.html") {
            return response;
        }

        let asset_like = Path::new(&path)
            .extension()
            .is_some_and(|extension| !extension.eq_ignore_ascii_case("html"));
        if asset_like {
            return StatusCode::NOT_FOUND.into_response();
        }

        match self.load("index.html", head, true) {
            Some(response) => response,
            None => (
                StatusCode::SERVICE_UNAVAILABLE,
                [(header::CONTENT_TYPE, "text/plain; charset=utf-8")],
                "Nimbus frontend is not built. Run `npm run build` and rebuild the binary.\n",
            )
                .into_response(),
        }
    }

    fn load(&self, path: &str, head: bool, index: bool) -> Option<Response> {
        if let Some(disk) = self.disk.as_deref().filter(|_| self.use_disk()) {
            let file = safe_join(disk, path)?;
            let bytes = fs::read(file).ok()?;
            return Some(render(path, bytes, head, index));
        }
        let asset = Assets::get(path)?;
        Some(render(path, asset.data.into_owned(), head, index))
    }
}

fn normalize(uri_path: &str) -> Option<String> {
    let decoded = percent_decode_str(uri_path.trim_start_matches('/'))
        .decode_utf8()
        .ok()?;
    if decoded.contains('\0') || decoded.contains('\\') {
        return None;
    }
    let mut parts = Vec::new();
    for part in decoded.split('/') {
        match part {
            "" | "." => {}
            ".." => return None,
            value => parts.push(value),
        }
    }
    Some(parts.join("/"))
}

fn safe_join(root: &Path, path: &str) -> Option<PathBuf> {
    let mut joined = root.to_path_buf();
    for part in path.split('/') {
        if part.is_empty() || part == "." || part == ".." {
            return None;
        }
        joined.push(part);
    }
    if let (Ok(canon_root), Ok(canon_file)) = (root.canonicalize(), joined.canonicalize())
        && !canon_file.starts_with(&canon_root)
    {
        return None;
    }
    Some(joined)
}

fn render(path: &str, bytes: Vec<u8>, head: bool, index: bool) -> Response {
    let mime = mime_guess::from_path(path).first_or_octet_stream();
    let cache = if index {
        "no-cache"
    } else if path.starts_with("assets/") {
        "public, max-age=31536000, immutable"
    } else {
        "public, max-age=3600"
    };
    let length = bytes.len();
    let body = if head {
        Body::empty()
    } else {
        Body::from(bytes)
    };
    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, mime.as_ref())
        .header(header::CACHE_CONTROL, cache)
        .header(header::CONTENT_LENGTH, length)
        .body(body)
        .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_spa_paths_without_traversal() {
        assert_eq!(normalize("/").as_deref(), Some(""));
        assert_eq!(
            normalize("/settings/team").as_deref(),
            Some("settings/team")
        );
        assert_eq!(
            normalize("/assets/index-abc.js").as_deref(),
            Some("assets/index-abc.js")
        );
        assert_eq!(normalize("/a%20b").as_deref(), Some("a b"));
        assert_eq!(normalize("/../secrets"), None);
        assert_eq!(normalize("/a/../../b"), None);
        assert_eq!(normalize("/a%5c..%5cb"), None);
        assert_eq!(normalize("/a%00b"), None);
    }

    #[test]
    fn safe_join_rejects_parent_components() {
        let root = Path::new("/tmp/dist");
        assert_eq!(
            safe_join(root, "assets/app.js").unwrap(),
            PathBuf::from("/tmp/dist/assets/app.js")
        );
        assert!(safe_join(root, "../etc/passwd").is_none());
        assert!(safe_join(root, "assets/../../etc/passwd").is_none());
    }
}
