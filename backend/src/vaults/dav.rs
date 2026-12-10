use axum::{
    Extension, Router,
    body::to_bytes,
    extract::{Request, State},
    http::{HeaderValue, StatusCode as Status, Uri},
    response::{IntoResponse, Response},
    routing::any,
};

use super::{
    access::{self, Action, Credential},
    ops,
};
use rusqlite::{Connection, TransactionBehavior, params};
use serde_json::json;

use crate::{
    public::encode,
    server::{App, HttpError, HttpResult, RequestInfo, error, header_str, parse_date},
};

const ALLOW: &str = "OPTIONS, PROPFIND, PROPPATCH, GET, HEAD, PUT, MKCOL, MOVE, COPY, DELETE";
const DAV: &str = "DAV:";

pub fn routes() -> Router<App> {
    Router::new()
        .route("/dav/{vault}", any(dispatch))
        .route("/dav/{vault}/", any(dispatch))
        .route("/dav/{vault}/{*path}", any(dispatch))
}

fn decode(value: &str) -> Result<String, HttpError> {
    let path = percent_encoding::percent_decode_str(value)
        .decode_utf8()
        .map_err(|_| error(Status::BAD_REQUEST, "invalid WebDAV path encoding"))?;
    if path.contains('/')
        || path.contains('\\')
        || path.chars().any(char::is_control)
        || matches!(path.as_ref(), "." | "..")
    {
        return Err(error(Status::BAD_REQUEST, "invalid WebDAV path segment"));
    }
    Ok(path.into_owned())
}

fn resource(uri: &str) -> Result<(String, String), HttpError> {
    let rest = uri
        .strip_prefix("/dav/")
        .ok_or_else(|| error(Status::BAD_REQUEST, "invalid WebDAV path"))?;
    let (vault, path) = rest.split_once('/').unwrap_or((rest, ""));
    let vault = decode(vault)?;
    if vault.is_empty() || vault.len() > 120 {
        return Err(error(Status::BAD_REQUEST, "invalid WebDAV Vault"));
    }
    let path = path.strip_suffix('/').unwrap_or(path);
    let path = if path.is_empty() {
        String::new()
    } else {
        path.split('/')
            .map(decode)
            .collect::<Result<Vec<_>, _>>()?
            .join("/")
    };
    ops::validate(&path, true)?;
    Ok((vault, path))
}

fn location(
    req: &RequestInfo,
    app: &App,
    headers: &axum::http::HeaderMap,
    vault: &str,
) -> Result<String, HttpError> {
    let value = header_str(headers, "destination");
    let uri = value
        .parse::<Uri>()
        .map_err(|_| error(Status::BAD_REQUEST, "invalid WebDAV Destination header"))?;
    if uri.query().is_some() {
        return Err(error(
            Status::BAD_REQUEST,
            "invalid WebDAV Destination header",
        ));
    }
    if let Some(authority) = uri.authority() {
        let configured = app
            .public_url
            .parse::<Uri>()
            .ok()
            .and_then(|u| u.authority().cloned());
        let local = authority.as_str().eq_ignore_ascii_case(&req.host);
        let expected = configured.is_some_and(|expected| authority == &expected);
        if (!local && !expected) || !matches!(uri.scheme_str(), Some("http" | "https")) {
            return Err(error(
                Status::BAD_GATEWAY,
                "WebDAV Destination must be on this server",
            ));
        }
    }
    let (target, path) = resource(uri.path())?;
    if target != vault {
        return Err(error(
            Status::BAD_GATEWAY,
            "WebDAV transfers require the same Vault",
        ));
    }
    Ok(path)
}

fn dav_headers(response: &mut Response) {
    let headers = response.headers_mut();
    headers.insert("dav", HeaderValue::from_static("1"));
    headers.insert("allow", HeaderValue::from_static(ALLOW));
    headers.insert(
        "cache-control",
        HeaderValue::from_static("private, no-store"),
    );
    if response.status() == Status::UNAUTHORIZED {
        response.headers_mut().insert(
            "www-authenticate",
            HeaderValue::from_static("Basic realm=\"Nimbus Vaults\", charset=\"UTF-8\""),
        );
    }
}

async fn dispatch(
    State(app): State<App>,
    Extension(info): Extension<RequestInfo>,
    request: Request,
) -> Response {
    let mut response = match handle(app, info, request).await {
        Ok(response) => response,
        Err(error) => error.into_response(),
    };
    dav_headers(&mut response);
    response
}

async fn handle(app: App, info: RequestInfo, request: Request) -> HttpResult {
    let (vault, path) = resource(request.uri().path())?;
    let method = request.method().clone();
    if method == "OPTIONS" {
        return app
            .run(|_, db| {
                super::active(db)?;
                Ok(Status::OK.into_response())
            })
            .await;
    }
    let credential = access::dav(request.headers())?;
    match method.as_str() {
        "PROPFIND" => propfind(app, credential, vault, path, request).await,
        "PROPPATCH" => proppatch(app, info, credential, vault, path, request).await,
        "GET" | "HEAD" => {
            let entry = app
                .run(move |_, db| {
                    let grant = access::grant(db, &credential, &vault)?;
                    let entry = ops::lookup(db, &grant, &path)?.ok_or_else(ops::missing)?;
                    ops::read_check(&grant, &entry)?;
                    Ok(entry)
                })
                .await?;
            if entry.directory {
                return Err(error(
                    Status::METHOD_NOT_ALLOWED,
                    "use PROPFIND to list a Vault folder",
                ));
            }
            ops::serve_blob(&app, entry, request, false).await
        }
        "PUT" => {
            if request.uri().path().ends_with('/') {
                return Err(error(Status::CONFLICT, "PUT requires a file path"));
            }
            let (entry, created) = ops::put(app, info, credential, vault, path, request).await?;
            let mut response = if created {
                Status::CREATED
            } else {
                Status::NO_CONTENT
            }
            .into_response();
            response
                .headers_mut()
                .insert("etag", HeaderValue::from_str(&ops::quoted(&entry.etag))?);
            Ok(response)
        }
        "DELETE" => {
            let conditions = ops::Conditions::read(&request)?;
            ops::remove(app, info, credential, vault, path, conditions).await?;
            Ok(Status::NO_CONTENT.into_response())
        }
        "MKCOL" => {
            if !to_bytes(request.into_body(), 1)
                .await
                .map_err(|_| {
                    error(
                        Status::UNSUPPORTED_MEDIA_TYPE,
                        "MKCOL does not accept a body",
                    )
                })?
                .is_empty()
            {
                return Err(error(
                    Status::UNSUPPORTED_MEDIA_TYPE,
                    "MKCOL does not accept a body",
                ));
            }
            ops::mkdir(app, info, credential, vault, path).await?;
            Ok(Status::CREATED.into_response())
        }
        "MOVE" | "COPY" => {
            // A class-1 server implements Overwrite and Depth without lock tokens.
            if request.headers().contains_key("if") {
                return Err(error(
                    Status::PRECONDITION_FAILED,
                    "WebDAV lock conditions are unavailable",
                ));
            }
            let to = location(&info, &app, request.headers(), &vault)?;
            let depth = header_str(request.headers(), "depth");
            let copy = method == "COPY";
            let shallow = depth == "0";
            if !matches!(depth, "" | "infinity") && !(copy && shallow) {
                return Err(error(Status::BAD_REQUEST, "invalid transfer Depth"));
            }
            let overwrite = match header_str(request.headers(), "overwrite") {
                "" | "T" => true,
                "F" => false,
                _ => return Err(error(Status::BAD_REQUEST, "invalid Overwrite header")),
            };
            let created = ops::transfer(
                app,
                info,
                credential,
                ops::Transfer {
                    vault,
                    from: path,
                    to,
                    copy,
                    overwrite,
                    shallow,
                },
            )
            .await?;
            Ok((if created {
                Status::CREATED
            } else {
                Status::NO_CONTENT
            })
            .into_response())
        }
        _ => Err(error(
            Status::METHOD_NOT_ALLOWED,
            "WebDAV method is unavailable",
        )),
    }
}

const PROPERTIES: &[&str] = &[
    "displayname",
    "resourcetype",
    "getcontentlength",
    "getcontenttype",
    "getetag",
    "getlastmodified",
    "creationdate",
    "supportedlock",
    "lockdiscovery",
];

enum Properties {
    All,
    Names,
    Selected(Vec<(String, String)>),
}

fn properties(body: &[u8]) -> Result<Properties, HttpError> {
    if body.is_empty() || body.iter().all(u8::is_ascii_whitespace) {
        return Ok(Properties::All);
    }
    let invalid = || error(Status::BAD_REQUEST, "invalid WebDAV PROPFIND body");
    let source = std::str::from_utf8(body).map_err(|_| invalid())?;
    let document = roxmltree::Document::parse(source).map_err(|_| invalid())?;
    let root = document.root_element();
    let mut elements = root.children().filter(roxmltree::Node::is_element);
    let child = elements.next().ok_or_else(invalid)?;
    if root.tag_name().namespace() != Some(DAV)
        || root.tag_name().name() != "propfind"
        || child.tag_name().namespace() != Some(DAV)
        || elements.next().is_some()
    {
        return Err(invalid());
    }
    Ok(match child.tag_name().name() {
        "allprop" => Properties::All,
        "propname" => Properties::Names,
        "prop" => Properties::Selected(
            child
                .children()
                .filter(roxmltree::Node::is_element)
                .map(|node| {
                    (
                        node.tag_name().namespace().unwrap_or("").into(),
                        node.tag_name().name().into(),
                    )
                })
                .collect(),
        ),
        _ => return Err(invalid()),
    })
}

fn escape(value: &str) -> String {
    value
        .chars()
        .filter(|ch| !ch.is_control() || matches!(ch, '\n' | '\r' | '\t'))
        .collect::<String>()
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&apos;")
}

fn tag(name: &str, value: &str) -> String {
    format!("<D:{name}>{value}</D:{name}>")
}

fn property(name: &str, entry: &ops::Entry, vault: &str) -> Option<String> {
    let value = match name {
        "displayname" => escape(if entry.path.is_empty() {
            vault
        } else {
            entry.name()
        }),
        "resourcetype" => {
            if entry.directory {
                "<D:collection/>".into()
            } else {
                String::new()
            }
        }
        "getcontentlength" if !entry.directory => entry.size.to_string(),
        "getcontenttype" if !entry.directory => escape(&entry.content_type),
        "getetag" if !entry.etag.is_empty() => escape(&ops::quoted(&entry.etag)),
        "getlastmodified" => parse_date(&entry.updated_at)
            .and_then(|millis| {
                std::time::UNIX_EPOCH.checked_add(std::time::Duration::from_millis(
                    u64::try_from(millis).ok()?,
                ))
            })
            .map(httpdate::fmt_http_date)
            .unwrap_or_default(),
        "creationdate" => escape(&entry.created_at),
        "supportedlock" | "lockdiscovery" => String::new(),
        _ => return None,
    };
    Some(value)
}

fn emit(
    output: &mut String,
    vault: &str,
    entry: &ops::Entry,
    props: &Properties,
    dead: Vec<DeadProperty>,
) {
    output.push_str("<D:response>");
    output.push_str(&tag("href", &escape(&href(vault, entry))));
    let mut ok = String::new();
    let mut missing = String::new();
    match props {
        Properties::Selected(names) => {
            for (ns, name) in names {
                if ns == DAV
                    && let Some(value) = property(name, entry, vault)
                {
                    ok.push_str(&tag(name, &value));
                } else if let Some(stored) = dead
                    .iter()
                    .find(|stored| &stored.namespace == ns && &stored.name == name)
                {
                    ok.push_str(&stored.xml);
                } else {
                    missing.push_str(&empty_property(ns, name));
                }
            }
        }
        Properties::All | Properties::Names => {
            for name in PROPERTIES {
                if let Some(value) = property(name, entry, vault) {
                    if matches!(props, Properties::Names) {
                        ok.push_str(&format!("<D:{name}/>"));
                    } else {
                        ok.push_str(&tag(name, &value));
                    }
                }
            }
        }
    }
    for property in &dead {
        match props {
            Properties::All => ok.push_str(&property.xml),
            Properties::Names => ok.push_str(&empty_property(&property.namespace, &property.name)),
            Properties::Selected(_) => {}
        }
    }
    if !ok.is_empty() || missing.is_empty() {
        output.push_str(&format!(
            "<D:propstat><D:prop>{ok}</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat>"
        ));
    }
    if !missing.is_empty() {
        output.push_str(&format!("<D:propstat><D:prop>{missing}</D:prop><D:status>HTTP/1.1 404 Not Found</D:status></D:propstat>"));
    }
    output.push_str("</D:response>");
}

async fn propfind(
    app: App,
    credential: Credential,
    vault: String,
    path: String,
    request: Request,
) -> HttpResult {
    let depth = match header_str(request.headers(), "depth") {
        "0" => false,
        "1" => true,
        "" | "infinity" => return Ok((
            Status::FORBIDDEN,
            [("content-type", "application/xml; charset=utf-8")],
            "<?xml version=\"1.0\"?><D:error xmlns:D=\"DAV:\"><D:propfind-finite-depth/></D:error>",
        )
            .into_response()),
        _ => return Err(error(Status::BAD_REQUEST, "invalid PROPFIND Depth")),
    };
    let body = to_bytes(request.into_body(), 64 * 1024)
        .await
        .map_err(|_| error(Status::PAYLOAD_TOO_LARGE, "PROPFIND body is too large"))?;
    let props = properties(&body)?;
    app.run(move |_, db| {
        let grant = access::grant(db, &credential, &vault)?;
        let entry = ops::lookup(db, &grant, &path)?.ok_or_else(ops::missing)?;
        ops::read_check(&grant, &entry)?;
        let mut output = String::from(
            "<?xml version=\"1.0\" encoding=\"utf-8\"?><D:multistatus xmlns:D=\"DAV:\">",
        );
        emit(
            &mut output,
            &vault,
            &entry,
            &props,
            dead_properties(db, &entry)?,
        );
        if entry.directory && depth {
            for child in ops::children(db, &grant, &path, "", 1000, "")? {
                emit(
                    &mut output,
                    &vault,
                    &child,
                    &props,
                    dead_properties(db, &child)?,
                );
            }
        }
        output.push_str("</D:multistatus>");
        Ok((
            Status::MULTI_STATUS,
            [("content-type", "application/xml; charset=utf-8")],
            output,
        )
            .into_response())
    })
    .await
}

fn href(vault: &str, entry: &ops::Entry) -> String {
    let mut href = format!("/dav/{}", encode(vault));
    for part in entry.path.split('/').filter(|part| !part.is_empty()) {
        href.push('/');
        href.push_str(&encode(part));
    }
    if entry.directory {
        href.push('/');
    }
    href
}

fn empty_property(namespace: &str, name: &str) -> String {
    if namespace == DAV {
        format!("<D:{name}/>")
    } else if namespace.is_empty() {
        format!("<{name}/>")
    } else {
        format!("<N:{name} xmlns:N=\"{}\"/>", escape(namespace))
    }
}

struct DeadProperty {
    namespace: String,
    name: String,
    xml: String,
}

fn dead_properties(db: &Connection, entry: &ops::Entry) -> Result<Vec<DeadProperty>, HttpError> {
    let Some(id) = &entry.id else {
        return Ok(Vec::new());
    };
    let mut stmt=db.prepare("SELECT namespace,name,xml FROM storage_dav_props WHERE entry_id=?1 ORDER BY namespace,name")?;
    Ok(stmt
        .query_map([id], |r| {
            Ok(DeadProperty {
                namespace: r.get(0)?,
                name: r.get(1)?,
                xml: r.get(2)?,
            })
        })?
        .collect::<rusqlite::Result<_>>()?)
}

// Serialize parsed XML with self-contained namespaces. Request bodies never
// become raw response XML, and the parser rejects document types.
fn serialize_property(
    node: roxmltree::Node<'_, '_>,
    depth: usize,
    xml: &mut String,
) -> Result<(), HttpError> {
    if depth > 20 || xml.len() > 64 * 1024 {
        return Err(error(
            Status::PAYLOAD_TOO_LARGE,
            "WebDAV property XML exceeds the limit",
        ));
    }
    if node.is_text() {
        xml.push_str(&escape(node.text().unwrap_or_default()));
        return Ok(());
    }
    if !node.is_element() {
        return Ok(());
    }
    let qualified = node.tag_name();
    let raw = qualified.name();
    let name = if qualified.namespace().is_some() {
        format!("P:{raw}")
    } else {
        raw.into()
    };
    xml.push_str(&format!("<{name}"));
    if let Some(ns) = qualified.namespace() {
        xml.push_str(&format!(" xmlns:P=\"{}\"", escape(ns)));
    }
    for (index, attribute) in node.attributes().enumerate() {
        let local = attribute.name();
        let value = escape(attribute.value());
        match attribute.namespace() {
            Some("http://www.w3.org/XML/1998/namespace") => {
                xml.push_str(&format!(" xml:{local}=\"{value}\""))
            }
            Some(ns) => xml.push_str(&format!(
                " xmlns:A{index}=\"{}\" A{index}:{local}=\"{value}\"",
                escape(ns)
            )),
            None => xml.push_str(&format!(" {local}=\"{value}\"")),
        }
    }
    xml.push('>');
    for child in node.children() {
        serialize_property(child, depth + 1, xml)?;
    }
    xml.push_str(&format!("</{name}>"));
    Ok(())
}

struct Patch {
    namespace: String,
    name: String,
    value: Option<String>,
}

fn parse_patch(body: &[u8]) -> Result<Vec<Patch>, HttpError> {
    let invalid = || error(Status::BAD_REQUEST, "invalid WebDAV PROPPATCH body");
    let source = std::str::from_utf8(body).map_err(|_| invalid())?;
    let parsed = roxmltree::Document::parse(source).map_err(|_| invalid())?;
    let root = parsed.root_element();
    if root.tag_name().namespace() != Some(DAV) || root.tag_name().name() != "propertyupdate" {
        return Err(invalid());
    }
    let mut patches = Vec::new();
    for change in root.children().filter(roxmltree::Node::is_element) {
        if change.tag_name().namespace() != Some(DAV) {
            return Err(invalid());
        }
        let set = match change.tag_name().name() {
            "set" => true,
            "remove" => false,
            _ => return Err(invalid()),
        };
        let mut elements = change.children().filter(roxmltree::Node::is_element);
        let prop = elements.next().ok_or_else(invalid)?;
        if prop.tag_name().namespace() != Some(DAV)
            || prop.tag_name().name() != "prop"
            || elements.next().is_some()
        {
            return Err(invalid());
        }
        for item in prop.children().filter(roxmltree::Node::is_element) {
            let value = if set {
                let mut xml = String::new();
                serialize_property(item, 0, &mut xml)?;
                if xml.len() > 64 * 1024 {
                    return Err(error(
                        Status::PAYLOAD_TOO_LARGE,
                        "WebDAV property XML exceeds the limit",
                    ));
                }
                Some(xml)
            } else {
                None
            };
            patches.push(Patch {
                namespace: item.tag_name().namespace().unwrap_or_default().into(),
                name: item.tag_name().name().into(),
                value,
            });
        }
    }
    if patches.is_empty() {
        return Err(invalid());
    }
    Ok(patches)
}

fn patch_reply(vault: &str, entry: &ops::Entry, patches: &[Patch], protected: bool) -> Response {
    let href = escape(&href(vault, entry));
    let mut xml = format!(
        "<?xml version=\"1.0\" encoding=\"utf-8\"?><D:multistatus xmlns:D=\"DAV:\"><D:response><D:href>{href}</D:href>"
    );
    for patch in patches {
        let sensitive = patch.namespace == DAV;
        let (status, detail) = if !protected {
            ("200 OK", "")
        } else if sensitive {
            (
                "403 Forbidden",
                "<D:error><D:cannot-modify-protected-property/></D:error>",
            )
        } else {
            ("424 Failed Dependency", "")
        };
        let name = empty_property(&patch.namespace, &patch.name);
        xml.push_str(&format!("<D:propstat><D:prop>{name}</D:prop><D:status>HTTP/1.1 {status}</D:status>{detail}</D:propstat>"));
    }
    xml.push_str("</D:response></D:multistatus>");
    (
        Status::MULTI_STATUS,
        [("content-type", "application/xml; charset=utf-8")],
        xml,
    )
        .into_response()
}

async fn proppatch(
    app: App,
    info: RequestInfo,
    credential: Credential,
    vault: String,
    path: String,
    request: Request,
) -> HttpResult {
    ops::validate(&path, false)?;
    let conditions = ops::Conditions::read(&request)?;
    let bytes = to_bytes(request.into_body(), 64 * 1024)
        .await
        .map_err(|_| error(Status::PAYLOAD_TOO_LARGE, "PROPPATCH body is too large"))?;
    let patches = parse_patch(&bytes)?;
    app.run(move |_,db| {
        let tx=db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let grant=access::grant(&tx,&credential,&vault)?;
        grant.check(&path,Action::Write)?;
        let entry=ops::lookup(&tx,&grant,&path)?.ok_or_else(ops::missing)?;
        conditions.check(Some(&entry))?;
        let protected=patches.iter().any(|patch|patch.namespace==DAV);
        if protected {return Ok(patch_reply(&vault,&entry,&patches,true));}
        let id=if let Some(id)=&entry.id {id.clone()} else {
            // Imported objects can imply a collection even without an explicit directory marker.
            let id=ops::hex_id();
            tx.execute("INSERT INTO storage_entries (id,vault_id,path,is_dir,size,etag,content_type,uploaded_by,created_at,updated_at)
                VALUES (?1,?2,?3,1,0,'','httpd/unix-directory',?4,?5,?5)",
                params![id,vault,path,grant.actor,crate::server::iso_now()])?;
            id
        };
        for patch in &patches {
            if let Some(value)=&patch.value {
                tx.execute("INSERT INTO storage_dav_props (entry_id,namespace,name,xml) VALUES (?1,?2,?3,?4)
                    ON CONFLICT(entry_id,namespace,name) DO UPDATE SET xml=excluded.xml",
                    params![id,patch.namespace,patch.name,value])?;
            } else {
                tx.execute("DELETE FROM storage_dav_props WHERE entry_id=?1 AND namespace=?2 AND name=?3",
                    params![id,patch.namespace,patch.name])?;
            }
        }
        let (count,bytes):(i64,i64)=tx.query_row("SELECT count(*),coalesce(sum(length(CAST(xml AS BLOB))),0) FROM storage_dav_props WHERE entry_id=?1",[id],
            |r|Ok((r.get(0)?,r.get(1)?)))?;
        if count>64 || bytes>64*1024 {return Err(error(Status::INSUFFICIENT_STORAGE,"WebDAV property storage is full"));}
        access::audit(&tx,&grant,&info,"vault.proppatch",&path,json!({"count":patches.len()}))?;
        tx.commit()?;
        Ok(patch_reply(&vault,&entry,&patches,false))
    }).await
}
