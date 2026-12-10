use std::{
    fs::File,
    io::{BufReader, Read},
    path::Path,
    process::{Command, Stdio},
    time::{Duration, Instant},
};

use anyhow::{Context, Result};
use axum::http::StatusCode as Status;
use image::{DynamicImage, ImageDecoder, ImageFormat, ImageReader};
use tempfile::NamedTempFile;

use crate::server::{HttpError, error};

#[derive(Default)]
pub struct Details {
    pub width: Option<u32>,
    pub height: Option<u32>,
    pub thumbnail: Option<NamedTempFile>,
    pub sanitized: Option<NamedTempFile>,
}

pub fn inspect(source: &Path, temp: &Path, mime: &str, strip: bool, previews: bool) -> Details {
    if mime.starts_with("image/") {
        return image_details(source, temp, strip, previews).unwrap_or_default();
    }
    let pdf = mime == "application/pdf";
    if previews && (pdf || mime.starts_with("video/")) {
        return external_details(source, temp, pdf).unwrap_or_default();
    }
    Details::default()
}

fn decode(source: &Path) -> Result<(DynamicImage, ImageFormat, bool)> {
    let source = BufReader::new(File::open(source)?);
    let mut reader = ImageReader::new(source).with_guessed_format()?;
    let format = reader.format().context("unknown image format")?;
    let mut limits = image::Limits::default();
    limits.max_image_width = Some(16_384);
    limits.max_image_height = Some(16_384);
    limits.max_alloc = Some(256_000_000);
    reader.limits(limits);
    let mut decoder = reader.into_decoder()?;
    let (width, height) = decoder.dimensions();
    anyhow::ensure!(
        u64::from(width) * u64::from(height) <= 64_000_000,
        "image is too large to process"
    );
    let orientation = decoder.orientation()?;
    let exif = decoder.exif_metadata()?.is_some();
    let mut image = DynamicImage::from_decoder(decoder)?;
    image.apply_orientation(orientation);
    Ok((image, format, exif))
}

fn image_details(source: &Path, temp: &Path, strip: bool, previews: bool) -> Result<Details> {
    let (image, format, exif) = decode(source)?;
    let sanitized = if strip
        && exif
        && matches!(
            format,
            ImageFormat::Jpeg | ImageFormat::Png | ImageFormat::WebP | ImageFormat::Tiff
        ) {
        let mut output = NamedTempFile::new_in(temp)?;
        image.write_to(output.as_file_mut(), format)?;
        Some(output)
    } else {
        None
    };
    let width = Some(image.width());
    let height = Some(image.height());
    let thumbnail = previews.then(|| thumbnail(image, temp)).transpose()?;
    Ok(Details {
        width,
        height,
        thumbnail,
        sanitized,
    })
}

fn thumbnail(image: DynamicImage, temp: &Path) -> Result<NamedTempFile> {
    let image = if image.width() > 900 || image.height() > 900 {
        image.thumbnail(900, 900)
    } else {
        image
    };
    let mut output = NamedTempFile::new_in(temp)?;
    image.write_to(output.as_file_mut(), ImageFormat::WebP)?;
    Ok(output)
}

fn external_details(source: &Path, temp: &Path, pdf: bool) -> Result<Details> {
    let preview = NamedTempFile::new_in(temp)?;
    let mut command;
    if pdf {
        command = Command::new("gs");
        command.args([
            "-q",
            "-dSAFER",
            "-dBATCH",
            "-dNOPAUSE",
            "-dFirstPage=1",
            "-dLastPage=1",
            "-dFIXEDMEDIA",
            "-dPDFFitPage",
            "-sDEVICE=png16m",
            "-r96",
            "-g1000x1000",
        ]);
        command
            .arg(format!("-sOutputFile={}", preview.path().display()))
            .arg(source);
    } else {
        command = Command::new("ffmpeg");
        command
            .args([
                "-nostdin",
                "-max_alloc",
                "268435456",
                "-v",
                "error",
                "-y",
                "-protocol_whitelist",
                "file",
                "-format_whitelist",
                "mov,matroska,avi,mpeg,mpegts,ogg,flv,asf,rm,ivf,mxf",
                "-i",
            ])
            .arg(source)
            .args([
                "-map",
                "0:v:0",
                "-frames:v",
                "1",
                "-threads",
                "1",
                "-f",
                "image2",
                "-c:v",
                "png",
            ])
            .arg(preview.path());
    }
    let mut child = command
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()?;
    let start = Instant::now();
    loop {
        if let Some(status) = child.try_wait()? {
            anyhow::ensure!(status.success(), "preview tool failed");
            break;
        }
        if start.elapsed() > Duration::from_secs(12) {
            let _ = child.kill();
            let _ = child.wait();
            anyhow::bail!("preview tool timed out");
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    let (image, _, _) = decode(preview.path())?;
    let width = Some(image.width());
    let height = Some(image.height());
    Ok(Details {
        width,
        height,
        thumbnail: Some(thumbnail(image, temp)?),
        sanitized: None,
    })
}

pub fn check_blocked(
    path: &Path,
    rules: &str,
    declared: &str,
    extension: &str,
) -> Result<(), HttpError> {
    if rules.is_empty() {
        return Ok(());
    }
    let mut head = Vec::new();
    File::open(path)?.take(4096).read_to_end(&mut head)?;
    let detected = sniff(&head);
    for value in rules
        .split(|ch: char| ch.is_whitespace() || ch == ',')
        .filter(|s| !s.is_empty())
    {
        let value = value.trim_start_matches('.').to_ascii_lowercase();
        let types = [declared, detected.map_or("", |(mime, _)| mime)];
        let extensions = [extension, detected.map_or("", |(_, ext)| ext)];
        if value.contains('/') {
            let matches = types.into_iter().find(|mime| {
                value
                    .strip_suffix('*')
                    .map_or(*mime == value, |prefix| mime.starts_with(prefix))
            });
            if let Some(mime) = matches {
                return Err(error(
                    Status::UNSUPPORTED_MEDIA_TYPE,
                    format!("file type {mime} is blocked by the administrator"),
                ));
            }
        } else if extensions.contains(&value.as_str())
            || (value == "exe" && declared == "application/vnd.microsoft.portable-executable")
        {
            return Err(error(
                Status::UNSUPPORTED_MEDIA_TYPE,
                format!(".{value} files are blocked by the administrator"),
            ));
        }
    }
    Ok(())
}

pub fn sniff(head: &[u8]) -> Option<(&'static str, &'static str)> {
    for (magic, mime, ext) in [
        (b"\x89PNG\r\n\x1a\n".as_slice(), "image/png", "png"),
        (b"\xff\xd8\xff", "image/jpeg", "jpg"),
        (b"GIF87a", "image/gif", "gif"),
        (b"GIF89a", "image/gif", "gif"),
        (b"%PDF-", "application/pdf", "pdf"),
        (b"PK\x03\x04", "application/zip", "zip"),
        (b"PK\x05\x06", "application/zip", "zip"),
        (b"PK\x07\x08", "application/zip", "zip"),
        (b"\x7fELF", "application/x-executable", "elf"),
        (b"MZ", "application/x-msdownload", "exe"),
        (b"\xfe\xed\xfa\xce", "application/x-mach-binary", "macho"),
        (b"\xce\xfa\xed\xfe", "application/x-mach-binary", "macho"),
        (b"\xfe\xed\xfa\xcf", "application/x-mach-binary", "macho"),
        (b"\xcf\xfa\xed\xfe", "application/x-mach-binary", "macho"),
        (b"\x1a\x45\xdf\xa3", "video/webm", "webm"),
    ] {
        if head.starts_with(magic) {
            return Some((mime, ext));
        }
    }
    if head.starts_with(b"RIFF") && head.get(8..12) == Some(b"WEBP") {
        return Some(("image/webp", "webp"));
    }
    if head.get(4..8) == Some(b"ftyp") {
        return Some(("video/mp4", "mp4"));
    }
    let text = String::from_utf8_lossy(&head[..head.len().min(1024)])
        .trim_start_matches('\u{feff}')
        .trim_start()
        .to_ascii_lowercase();
    if text.contains("<svg") {
        return Some(("image/svg+xml", "svg"));
    }
    if [
        "<!doctype html",
        "<html",
        "<head",
        "<body",
        "<script",
        "<iframe",
        "<div",
    ]
    .iter()
    .any(|tag| text.starts_with(tag))
    {
        return Some(("text/html", "html"));
    }
    if text.starts_with("<?xml") {
        return Some(("application/xml", "xml"));
    }
    None
}
