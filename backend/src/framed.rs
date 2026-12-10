use std::{
    io::{Read, Write},
    path::Path,
};

use aes_gcm::{Aes256Gcm, KeyInit, Nonce, Tag, aead::AeadInPlace};
use anyhow::{Context, Result, anyhow, ensure};
use axum::{
    body::Body,
    http::{HeaderValue, Method, StatusCode as Status},
    response::IntoResponse,
};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use hkdf::Hkdf;
use rand::{RngCore, rngs::OsRng};
use sha2::Sha256;
use tokio::io::{AsyncReadExt, AsyncSeekExt};

use crate::server::{HttpResult, header_str};

const MAGIC: &[u8; 8] = b"SILOENC2";
pub const FRAME: usize = 1024 * 1024;
const OVERHEAD: usize = 4 + 1 + 12 + 16;
const WRAP_INFO: &[u8] = b"nimbus-blob-key-v1";

pub fn wrap(secret: &str, key: &[u8; 32]) -> Result<String> {
    let mut salt = [0; 16];
    let mut nonce = [0; 12];
    OsRng.fill_bytes(&mut salt);
    OsRng.fill_bytes(&mut nonce);
    let mut data = *key;
    let cipher = wrapping_cipher(secret, &salt)?;
    let tag = cipher
        .encrypt_in_place_detached(Nonce::from_slice(&nonce), WRAP_INFO, &mut data)
        .map_err(|_| anyhow!("could not wrap file key"))?;
    Ok([&salt[..], &nonce[..], tag.as_slice(), &data[..]]
        .map(|part| URL_SAFE_NO_PAD.encode(part))
        .join("."))
}

fn wrapping_cipher(secret: &str, salt: &[u8]) -> Result<Aes256Gcm> {
    let mut key = [0; 32];
    Hkdf::<Sha256>::new(Some(salt), secret.as_bytes())
        .expand(WRAP_INFO, &mut key)
        .map_err(|_| anyhow!("could not derive file wrapping key"))?;
    Ok(Aes256Gcm::new((&key).into()))
}

fn unwrap(secret: &str, wrapped: &str) -> Result<Aes256Gcm> {
    let parts = wrapped
        .split('.')
        .map(|part| URL_SAFE_NO_PAD.decode(part))
        .collect::<std::result::Result<Vec<_>, _>>()?;
    let [salt, nonce, tag, data] = parts.as_slice() else {
        anyhow::bail!("invalid wrapped Nimbus file key")
    };
    ensure!(
        salt.len() == 16 && nonce.len() == 12 && tag.len() == 16 && data.len() == 32,
        "invalid wrapped Nimbus file key"
    );
    let mut data = [0u8; 32];
    data.copy_from_slice(&parts[3]);
    wrapping_cipher(secret, salt)?
        .decrypt_in_place_detached(
            Nonce::from_slice(nonce),
            WRAP_INFO,
            &mut data,
            Tag::from_slice(tag),
        )
        .map_err(|_| anyhow!("could not authenticate wrapped file key"))?;
    Ok(Aes256Gcm::new((&data).into()))
}

fn aad(index: u32, final_frame: bool, plaintext_len: usize) -> [u8; 17] {
    let mut aad = [0u8; 17];
    aad[..8].copy_from_slice(MAGIC);
    aad[8..12].copy_from_slice(&index.to_be_bytes());
    aad[12] = u8::from(final_frame);
    aad[13..].copy_from_slice(&(plaintext_len as u32).to_be_bytes());
    aad
}

pub struct Writer<W> {
    output: W,
    cipher: Aes256Gcm,
    index: u32,
    buffer: Vec<u8>,
}

impl<W: Write> Writer<W> {
    pub fn new(mut output: W, secret: &str) -> Result<(Self, String)> {
        let mut key = [0; 32];
        OsRng.fill_bytes(&mut key);
        output.write_all(MAGIC)?;
        Ok((
            Self {
                output,
                cipher: Aes256Gcm::new((&key).into()),
                index: 0,
                buffer: Vec::with_capacity(FRAME),
            },
            wrap(secret, &key)?,
        ))
    }

    fn emit(&mut self, final_frame: bool) -> std::io::Result<()> {
        let length = self.buffer.len();
        let mut nonce = [0; 12];
        OsRng.fill_bytes(&mut nonce);
        let tag = self
            .cipher
            .encrypt_in_place_detached(
                Nonce::from_slice(&nonce),
                &aad(self.index, final_frame, length),
                &mut self.buffer,
            )
            .map_err(|_| std::io::Error::other("could not encrypt file frame"))?;
        self.output
            .write_all(&((length + OVERHEAD - 4) as u32).to_be_bytes())?;
        self.output.write_all(&[u8::from(final_frame)])?;
        self.output.write_all(&nonce)?;
        self.output.write_all(&tag)?;
        self.output.write_all(&self.buffer)?;
        self.buffer.clear();
        if !final_frame {
            self.index = self
                .index
                .checked_add(1)
                .ok_or_else(|| std::io::Error::other("file has too many frames"))?;
        }
        Ok(())
    }

    pub fn finish(mut self) -> Result<W> {
        self.emit(true)?;
        self.output.flush()?;
        Ok(self.output)
    }
}

impl<W: Write> Write for Writer<W> {
    fn write(&mut self, data: &[u8]) -> std::io::Result<usize> {
        let bytes = data.len().min(FRAME - self.buffer.len());
        self.buffer.extend_from_slice(&data[..bytes]);
        if self.buffer.len() == FRAME {
            self.emit(false)?;
        }
        Ok(bytes)
    }

    fn flush(&mut self) -> std::io::Result<()> {
        self.output.flush()
    }
}

pub fn encrypt_file(source: impl Read, destination: impl Write, secret: &str) -> Result<String> {
    let (mut output, key) = Writer::new(destination, secret)?;
    std::io::copy(&mut std::io::BufReader::new(source), &mut output)?;
    output.finish()?;
    Ok(key)
}

fn parse_range(value: &str, size: u64) -> Result<Option<(u64, u64)>, ()> {
    let Some(value) = value.strip_prefix("bytes=") else {
        return Ok(None);
    };
    if value.contains(',') {
        return Ok(None);
    }
    let Some((a, b)) = value.trim().split_once('-') else {
        return Ok(None);
    };
    if a.is_empty() {
        let Ok(suffix) = b.parse::<u64>() else {
            return Ok(None);
        };
        if size == 0 || suffix == 0 {
            return Err(());
        }
        return Ok(Some((size.saturating_sub(suffix), size - 1)));
    }
    let Ok(start) = a.parse::<u64>() else {
        return Ok(None);
    };
    if start >= size {
        return Err(());
    }
    let end = if b.is_empty() {
        size - 1
    } else {
        let Ok(end) = b.parse::<u64>() else {
            return Ok(None);
        };
        end.min(size - 1)
    };
    if start > end {
        return Err(());
    }
    Ok(Some((start, end)))
}

fn open_frame(
    cipher: &Aes256Gcm,
    data: &mut [u8],
    index: u64,
    len: usize,
    final_frame: bool,
) -> std::io::Result<()> {
    let declared = u32::from_be_bytes(data[..4].try_into().unwrap()) as usize;
    if declared != len + OVERHEAD - 4 || data[4] != u8::from(final_frame) {
        return Err(std::io::Error::other("invalid Nimbus encrypted frame"));
    }
    let (header, payload) = data.split_at_mut(OVERHEAD);
    let index = u32::try_from(index).map_err(std::io::Error::other)?;
    cipher
        .decrypt_in_place_detached(
            Nonce::from_slice(&header[5..17]),
            &aad(index, final_frame, len),
            payload,
            Tag::from_slice(&header[17..]),
        )
        .map_err(|_| std::io::Error::other("could not authenticate file frame"))
}

pub async fn asset(
    request: axum::extract::Request,
    path: &Path,
    size: u64,
    wrapped: &str,
    secret: &str,
    metadata: &std::fs::Metadata,
) -> HttpResult {
    let cipher = unwrap(secret, wrapped)?;
    let mut input = tokio::fs::File::open(path).await?;
    let frame_count = size / FRAME as u64 + 1;
    let expected = frame_count
        .checked_mul(OVERHEAD as u64)
        .and_then(|n| n.checked_add(size))
        .and_then(|n| n.checked_add(8))
        .context("encrypted file size overflow")?;
    if metadata.len() != expected {
        return Err(anyhow!("encrypted file length differs from metadata").into());
    }
    let mut magic = [0; 8];
    input.read_exact(&mut magic).await?;
    if &magic != MAGIC {
        return Err(anyhow!("invalid Nimbus file encryption header").into());
    }
    if size.is_multiple_of(FRAME as u64) {
        input
            .seek(std::io::SeekFrom::Start(expected - OVERHEAD as u64))
            .await?;
        let mut final_frame = [0; OVERHEAD];
        input.read_exact(&mut final_frame).await?;
        open_frame(&cipher, &mut final_frame, frame_count - 1, 0, true)?;
    }
    let modified = metadata.modified().ok();
    let millis = modified
        .and_then(|m| m.duration_since(std::time::UNIX_EPOCH).ok())
        .map_or(0, |d| d.as_millis());
    let etag = format!("W/\"{:x}-{:x}\"", size, millis);
    let h = request.headers();
    let none_match = header_str(h, "if-none-match");
    let matches_none = none_match
        .split(',')
        .map(str::trim)
        .any(|tag| tag == "*" || tag.trim_start_matches("W/") == etag.trim_start_matches("W/"));
    let unmodified = none_match.is_empty()
        && httpdate::parse_http_date(header_str(h, "if-modified-since"))
            .ok()
            .zip(modified)
            .is_some_and(|(date, updated)| {
                updated
                    .duration_since(date)
                    .map_or(true, |d| d.as_secs() == 0)
            });
    let if_range = header_str(h, "if-range");
    let use_range = if_range.is_empty()
        || httpdate::parse_http_date(if_range)
            .ok()
            .zip(modified)
            .is_some_and(|(date, updated)| {
                updated
                    .duration_since(date)
                    .map_or(true, |d| d.as_secs() == 0)
            });
    let range = if matches_none || unmodified || !use_range {
        Ok(None)
    } else {
        parse_range(header_str(h, "range"), size)
    };
    let mut response = if matches_none || unmodified {
        Status::NOT_MODIFIED.into_response()
    } else if range.is_err() {
        let mut response = Status::RANGE_NOT_SATISFIABLE.into_response();
        response.headers_mut().insert(
            "content-range",
            HeaderValue::from_str(&format!("bytes */{size}"))?,
        );
        response
    } else {
        let range = range.unwrap();
        let (start, length) = range.map_or((0, size), |(start, end)| (start, end - start + 1));
        let status = if range.is_some() {
            Status::PARTIAL_CONTENT
        } else {
            Status::OK
        };
        let body = if request.method() == Method::HEAD || length == 0 {
            Body::empty()
        } else {
            let frame = FRAME as u64;
            let first = start / frame;
            let finish = start + length;
            let seek = 8 + first * (frame + OVERHEAD as u64);
            input.seek(std::io::SeekFrom::Start(seek)).await?;
            Body::from_stream(async_stream::stream! {
                for index in first..=(finish-1)/frame {
                    let offset=index*frame;
                    let len=(size-offset).min(frame) as usize;
                    let mut data=vec![0u8;len+OVERHEAD];
                    let result=async {
                        input.read_exact(&mut data).await?;
                        open_frame(&cipher,&mut data,index,len,index==frame_count-1)?;
                        let from=start.saturating_sub(offset) as usize;
                        let till=(finish-offset).min(len as u64) as usize;
                        Ok::<_,std::io::Error>(axum::body::Bytes::from(data).slice(OVERHEAD+from..OVERHEAD+till))
                    }.await;
                    let failed=result.is_err();
                    yield result;
                    if failed { break; }
                }
            })
        };
        let mut response = (status, body).into_response();
        response.headers_mut().insert(
            "content-length",
            HeaderValue::from_str(&length.to_string())?,
        );
        if let Some((start, end)) = range {
            response.headers_mut().insert(
                "content-range",
                HeaderValue::from_str(&format!("bytes {start}-{end}/{size}"))?,
            );
        }
        response
    };
    response
        .headers_mut()
        .insert("accept-ranges", HeaderValue::from_static("bytes"));
    response
        .headers_mut()
        .insert("etag", HeaderValue::from_str(&etag)?);
    if let Some(modified) = modified {
        response.headers_mut().insert(
            "last-modified",
            HeaderValue::from_str(&httpdate::fmt_http_date(modified))?,
        );
    }
    Ok(response)
}
