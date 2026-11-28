//! Which file of the site answers a path: ProjectMatch's CloudFront
//! viewer-request function (trendmonitor3, `infra/lib/spaFallback.js`) as a
//! pure function. The site's own data (its app routes, the published pages
//! and the hubs of the generated pages) comes in as JSON, written at deploy
//! time, so the same component serves every deploy.
//!
//! - A path with an extension is a file and goes to the Bucket as it is.
//! - A redirect sends its path elsewhere (`/posts` to `/posts/de`).
//! - An app route is served from its file (`/` from `/de/index.html`,
//!   `/profile` from the app shell `/index.html`).
//! - A published page, or a one-segment path below a hub of generated pages,
//!   is served from `<path>/index.html`; the Bucket answers 404 for one that
//!   was never generated.
//! - A trailing slash redirects to the path without it.
//! - Every other path is a real 404 page, never the app shell, which search
//!   engines would count as a soft 404.

use serde::Deserialize;
use std::collections::BTreeMap;

#[derive(Debug, Clone, Default, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Rules {
    /// App paths and the file each one is served from.
    #[serde(default)]
    pub routes: BTreeMap<String, String>,
    /// Paths that redirect (301) to another path.
    #[serde(default)]
    pub redirects: BTreeMap<String, String>,
    /// The published pages grouped by parent folder:
    /// `{"/posts": ["de"], "/posts/a": ["b"]}` for `/posts/de` and `/posts/a/b`.
    #[serde(default)]
    pub pages: BTreeMap<String, Vec<String>>,
    /// Hubs whose one-segment child paths are generated pages.
    #[serde(default)]
    pub hubs: Vec<String>,
    /// The 404 page's link home, by path prefix; the first that matches wins.
    #[serde(default)]
    pub not_found: Vec<NotFoundLink>,
}

#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NotFoundLink {
    pub prefix: String,
    pub href: String,
    pub label: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Decision {
    /// Serve this object of the Bucket.
    Fetch(String),
    /// Answer 301 with this location.
    Redirect(String),
    /// Answer the 404 page, linking here.
    NotFound { href: String, label: String },
}

/// Decides how to answer a request for `uri_path` (the path, no query).
pub fn route(uri_path: &str, rules: &Rules) -> Decision {
    if uri_path.contains('.') {
        return Decision::Fetch(uri_path.to_string());
    }
    let trimmed = uri_path.trim_end_matches('/');
    let path = if trimmed.is_empty() { "/" } else { trimmed };
    let canonical = |file: String| {
        if uri_path == path { Decision::Fetch(file) } else { Decision::Redirect(path.to_string()) }
    };
    if let Some(location) = rules.redirects.get(path) {
        return Decision::Redirect(location.clone());
    }
    if let Some(file) = rules.routes.get(path) {
        return canonical(file.clone());
    }
    if is_published(path, rules) || is_generated(path, rules) {
        return canonical(format!("{path}/index.html"));
    }
    let link = rules.not_found.iter().find(|link| path.starts_with(&link.prefix));
    Decision::NotFound {
        href: link.map_or("/".to_string(), |link| link.href.clone()),
        label: link.map_or("Home".to_string(), |link| link.label.clone()),
    }
}

fn is_published(path: &str, rules: &Rules) -> bool {
    match path.rsplit_once('/') {
        Some((folder, child)) if !folder.is_empty() => {
            rules.pages.get(folder).is_some_and(|children| children.iter().any(|c| c == child))
        }
        _ => false,
    }
}

fn is_generated(path: &str, rules: &Rules) -> bool {
    let (hub, rest) = match path[1..].find('/') {
        Some(slash) => (&path[..slash + 1], Some(&path[slash + 2..])),
        None => (path, None),
    };
    rules.hubs.iter().any(|h| h == hub)
        && rest.is_none_or(|segment| {
            !segment.is_empty() && segment.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        })
}

/// The 404 page's HTML.
pub fn not_found_page(href: &str, label: &str) -> String {
    format!(
        "<!doctype html><html lang=\"en\"><meta charset=\"utf-8\"><title>Not found</title>\
         <p>This page does not exist. <a href=\"{}\">{}</a></p>",
        escape(href),
        escape(label)
    )
}

fn escape(text: &str) -> String {
    text.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;").replace('"', "&quot;")
}

#[cfg(test)]
mod tests {
    use super::*;

    /// ProjectMatch's data, cut down (trendmonitor3 `shared/src/appRoutes.json`).
    fn rules() -> Rules {
        serde_json::from_str(
            r#"{
              "routes": {"/": "/de/index.html", "/en": "/en/index.html",
                         "/projects": "/projects/index.html", "/profile": "/index.html",
                         "/recruiters/app": "/index.html"},
              "redirects": {"/posts": "/posts/de"},
              "pages": {"/posts": ["de", "en", "rust-rates"], "/posts/rust-rates": ["berlin"]},
              "hubs": ["/projekte", "/contracts"],
              "notFound": [{"prefix": "/posts/", "href": "/posts/de", "label": "All analyses"},
                           {"prefix": "/", "href": "/", "label": "Projectmatch"}]
            }"#,
        )
        .unwrap()
    }

    fn fetch(path: &str) -> Decision {
        Decision::Fetch(path.to_string())
    }
    fn redirect(path: &str) -> Decision {
        Decision::Redirect(path.to_string())
    }

    #[test]
    fn passes_files_through() {
        assert_eq!(route("/assets/app-1a2b.js", &rules()), fetch("/assets/app-1a2b.js"));
        assert_eq!(route("/landing-figures.json", &rules()), fetch("/landing-figures.json"));
    }

    #[test]
    fn serves_app_routes_from_their_files() {
        assert_eq!(route("/", &rules()), fetch("/de/index.html"));
        assert_eq!(route("/en", &rules()), fetch("/en/index.html"));
        assert_eq!(route("/projects", &rules()), fetch("/projects/index.html"));
        assert_eq!(route("/profile", &rules()), fetch("/index.html"));
        assert_eq!(route("/recruiters/app", &rules()), fetch("/index.html"));
    }

    #[test]
    fn redirects_trailing_slashes_and_configured_paths() {
        assert_eq!(route("/profile/", &rules()), redirect("/profile"));
        assert_eq!(route("/posts/de/", &rules()), redirect("/posts/de"));
        assert_eq!(route("/posts", &rules()), redirect("/posts/de"));
        assert_eq!(route("/posts/", &rules()), redirect("/posts/de"));
        assert_eq!(route("//", &rules()), redirect("/"));
    }

    #[test]
    fn serves_published_and_generated_pages_from_their_folder() {
        assert_eq!(route("/posts/rust-rates", &rules()), fetch("/posts/rust-rates/index.html"));
        assert_eq!(route("/posts/rust-rates/berlin", &rules()), fetch("/posts/rust-rates/berlin/index.html"));
        assert_eq!(route("/projekte", &rules()), fetch("/projekte/index.html"));
        assert_eq!(route("/projekte/senior-rust-dev-42", &rules()), fetch("/projekte/senior-rust-dev-42/index.html"));
        assert_eq!(route("/contracts/x1", &rules()), fetch("/contracts/x1/index.html"));
    }

    #[test]
    fn answers_404_for_everything_else() {
        let not_found = |href: &str, label: &str| Decision::NotFound { href: href.into(), label: label.into() };
        assert_eq!(route("/posts/unpublished", &rules()), not_found("/posts/de", "All analyses"));
        assert_eq!(route("/nope", &rules()), not_found("/", "Projectmatch"));
        assert_eq!(route("/projekte/a/b", &rules()), not_found("/", "Projectmatch"));
        assert_eq!(route("/projekte/Upper", &rules()), not_found("/", "Projectmatch"));
        assert_eq!(route("/projektex", &rules()), not_found("/", "Projectmatch"));
        assert_eq!(route("/nope", &Rules::default()), not_found("/", "Home"));
    }

    #[test]
    fn escapes_the_404_link() {
        assert!(not_found_page("/a\"b", "<x>").contains("href=\"/a&quot;b\">&lt;x&gt;</a>"));
    }
}
