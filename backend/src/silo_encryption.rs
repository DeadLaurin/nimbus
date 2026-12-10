use std::io::{Read, Write};

use aes_gcm::{Aes256Gcm, KeyInit, Nonce, Tag, aead::AeadInPlace};
use anyhow::{Context, Result, anyhow, ensure};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use hkdf::Hkdf;
use sha2::{Digest, Sha256};

const MAGIC_V1: &[u8; 8] = b"SILOENC1";
const MAGIC_V2: &[u8; 8] = b"SILOENC2";
const FRAME_LIMIT: usize = 1024 * 1024 + 1024;
const NONCE_LEN: usize = 12;
const TAG_LEN: usize = 16;

pub fn decrypt(
    mut source: impl Read,
    mut destination: impl Write,
    wrapped_key: &str,
    secret: &str,
    expected_size: u64,
) -> Result<()> {
    let cipher = unwrap_key(wrapped_key, secret)?;
    let mut magic = [0; 8];
    source
        .read_exact(&mut magic)
        .context("read Silo encryption header")?;
    let v2 = match &magic {
        MAGIC_V1 => false,
        MAGIC_V2 => true,
        _ => anyhow::bail!("unrecognized Silo encryption header"),
    };

    let flag_bytes = usize::from(v2);
    let overhead = flag_bytes + NONCE_LEN + TAG_LEN;
    let mut frame = Vec::new();
    let mut index = 0u32;
    let mut total = 0u64;
    let mut reached_final = false;
    loop {
        let mut length = [0; 4];
        if source.read(&mut length[..1])? == 0 {
            break;
        }
        ensure!(
            !reached_final,
            "Silo object contains data after the final frame"
        );
        source
            .read_exact(&mut length[1..])
            .context("read Silo frame length")?;
        let length = u32::from_be_bytes(length) as usize;
        ensure!(
            (overhead..=FRAME_LIMIT + overhead).contains(&length),
            "invalid Silo frame length"
        );
        frame.resize(length, 0);
        source.read_exact(&mut frame).context("read Silo frame")?;

        let (header, payload) = frame.split_at_mut(overhead);
        let mut aad = [0; 17];
        let authenticated = if v2 {
            let flags = header[0];
            ensure!(flags <= 1, "invalid Silo frame flags");
            aad[..8].copy_from_slice(MAGIC_V2);
            aad[8..12].copy_from_slice(&index.to_be_bytes());
            aad[12] = flags;
            aad[13..].copy_from_slice(&(payload.len() as u32).to_be_bytes());
            reached_final = flags == 1;
            aad.as_slice()
        } else {
            &[]
        };
        let nonce = &header[flag_bytes..flag_bytes + NONCE_LEN];
        let tag = &header[flag_bytes + NONCE_LEN..];
        open(&cipher, nonce, tag, authenticated, payload).context("verify Silo frame")?;
        total = total
            .checked_add(payload.len() as u64)
            .context("Silo object size overflow")?;
        ensure!(
            total <= expected_size,
            "Silo plaintext exceeds its recorded size"
        );
        destination.write_all(payload)?;
        if v2 && !reached_final {
            index = index.checked_add(1).context("too many Silo frames")?;
        }
    }

    ensure!(
        !v2 || reached_final,
        "Silo object is missing the final frame"
    );
    ensure!(
        total == expected_size,
        "Silo plaintext size differs from metadata"
    );
    Ok(())
}

fn unwrap_key(wrapped: &str, secret: &str) -> Result<Aes256Gcm> {
    let mut master = Sha256::new();
    master.update(b"silo-encryption:");
    master.update(secret.as_bytes());
    let mut key: [u8; 32] = master.finalize().into();
    let parts: Vec<_> = wrapped.split('.').collect();
    let (iv, tag, data) = match parts.as_slice() {
        ["v1", iv, tag, data] => (*iv, *tag, *data),
        ["v2", salt, iv, tag, data] => {
            let salt = URL_SAFE_NO_PAD
                .decode(salt)
                .context("decode Silo key salt")?;
            ensure!(salt.len() == 16, "invalid Silo key salt length");
            Hkdf::<Sha256>::new(Some(&salt), &key)
                .expand(b"silo-data-key-v2", &mut key)
                .map_err(|_| anyhow!("could not derive Silo wrapping key"))?;
            (*iv, *tag, *data)
        }
        _ => anyhow::bail!("invalid Silo wrapped key format"),
    };

    let iv = URL_SAFE_NO_PAD
        .decode(iv)
        .context("decode Silo wrapped key IV")?;
    let tag = URL_SAFE_NO_PAD
        .decode(tag)
        .context("decode Silo wrapped key tag")?;
    let mut data = URL_SAFE_NO_PAD
        .decode(data)
        .context("decode Silo wrapped key data")?;
    ensure!(
        iv.len() == NONCE_LEN && tag.len() == TAG_LEN && data.len() == 32,
        "invalid Silo wrapped key lengths"
    );
    let wrapping_cipher =
        Aes256Gcm::new_from_slice(&key).map_err(|_| anyhow!("invalid Silo wrapping key length"))?;
    open(&wrapping_cipher, &iv, &tag, &[], &mut data).context("unwrap Silo object key")?;
    Aes256Gcm::new_from_slice(&data).map_err(|_| anyhow!("invalid Silo object key length"))
}

fn open(cipher: &Aes256Gcm, iv: &[u8], tag: &[u8], aad: &[u8], data: &mut [u8]) -> Result<()> {
    cipher
        .decrypt_in_place_detached(Nonce::from_slice(iv), aad, data, Tag::from_slice(tag))
        .map_err(|_| anyhow!("authentication failed"))
}
