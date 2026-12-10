use aes_gcm::{Aes256Gcm, KeyInit, Nonce, Tag, aead::AeadInPlace};
use anyhow::{Context, Result, anyhow, ensure};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use sha2::{Digest, Sha256};

pub fn verify_legacy_secret(envelope: &str, secret: &str) -> Result<()> {
    decrypt_secret(envelope, secret).map(|_| ())
}

pub fn decrypt_secret(envelope: &str, secret: &str) -> Result<String> {
    if !envelope.starts_with("enc:v1:") {
        return Ok(envelope.to_owned());
    }
    let envelope = envelope
        .strip_prefix("enc:v1:")
        .context("invalid Nimbus secret envelope")?;
    let mut parts = envelope.split(':');
    let iv = URL_SAFE_NO_PAD.decode(parts.next().context("missing secret IV")?)?;
    let tag = URL_SAFE_NO_PAD.decode(parts.next().context("missing secret tag")?)?;
    let mut data =
        URL_SAFE_NO_PAD.decode(parts.next().context("missing encrypted secret data")?)?;
    ensure!(
        iv.len() == 12 && tag.len() == 16 && !data.is_empty() && parts.next().is_none(),
        "invalid Nimbus secret envelope"
    );

    let cipher = Aes256Gcm::new(&Sha256::digest(secret.as_bytes()));
    cipher
        .decrypt_in_place_detached(
            Nonce::from_slice(&iv),
            b"",
            &mut data,
            Tag::from_slice(&tag),
        )
        .map_err(|_| anyhow!("could not authenticate encrypted Nimbus secret"))?;
    String::from_utf8(data).context("Nimbus secret is not valid UTF-8")
}

use hmac::{Hmac, Mac};
use rand::{RngCore, rngs::OsRng};
use scrypt::{Params, scrypt};
use subtle::ConstantTimeEq;

pub const MAX_PASSWORD: usize = 128;

fn scrypt_output(password: &str, salt: &str) -> [u8; 64] {
    let mut output = [0; 64];
    // Node passes the hex salt as UTF-8 rather than decoding it first.
    scrypt(
        password.as_bytes(),
        salt.as_bytes(),
        &Params::new(14, 8, 1, 64).unwrap(),
        &mut output,
    )
    .unwrap();
    output
}

pub fn verify_password(password: &str, hash: &str) -> bool {
    if password.encode_utf16().count() > MAX_PASSWORD {
        return false;
    }
    let mut parts = hash.split('$');
    let valid = parts.next() == Some("scrypt");
    let salt = parts
        .next()
        .filter(|salt| salt.len() == 32)
        .unwrap_or("00000000000000000000000000000000");
    let expected = parts.next().unwrap_or("");
    let actual = data_encoding::HEXLOWER.encode(&scrypt_output(password, salt));
    valid && parts.next().is_none() && bool::from(actual.as_bytes().ct_eq(expected.as_bytes()))
}

pub fn hash_password(password: &str) -> String {
    let mut salt = [0; 16];
    OsRng.fill_bytes(&mut salt);
    let salt = data_encoding::HEXLOWER.encode(&salt);
    format!(
        "scrypt${salt}${}",
        data_encoding::HEXLOWER.encode(&scrypt_output(password, &salt))
    )
}

pub fn random_id(bytes: usize) -> String {
    let mut value = vec![0; bytes];
    OsRng.fill_bytes(&mut value);
    URL_SAFE_NO_PAD.encode(value)
}

pub fn hash_token(token: &str) -> String {
    format!("{:x}", Sha256::digest(token.as_bytes()))
}

pub fn hmac_bytes(secret: &str, value: &str) -> [u8; 32] {
    let mut mac = <Hmac<Sha256> as Mac>::new_from_slice(secret.as_bytes()).unwrap();
    mac.update(value.as_bytes());
    mac.finalize().into_bytes().into()
}

pub fn unlock_token(secret: &str, id: &str, password_hash: &str) -> String {
    URL_SAFE_NO_PAD.encode(hmac_bytes(secret, &format!("{id}:{password_hash}")))
}

pub fn totp_step(secret: &str, submitted: &str, now: i64) -> Option<i64> {
    use sha1::Sha1;
    let normalized: String = secret
        .bytes()
        .map(|byte| byte.to_ascii_uppercase())
        .filter(|byte| matches!(byte, b'A'..=b'Z' | b'2'..=b'7'))
        .map(char::from)
        .collect();
    let mut encoding = data_encoding::BASE32_NOPAD.specification();
    encoding.check_trailing_bits = false;
    let key = encoding
        .encoding()
        .ok()?
        .decode(normalized.as_bytes())
        .ok()?;
    let submitted: Vec<u8> = submitted.bytes().filter(u8::is_ascii_digit).collect();
    if submitted.len() != 6 || key.is_empty() {
        return None;
    }
    let current = now / 30;
    (current - 1..=current + 1).find(|step| {
        let mut mac = <Hmac<Sha1> as Mac>::new_from_slice(&key).unwrap();
        mac.update(&step.to_be_bytes());
        let hash = mac.finalize().into_bytes();
        let offset = usize::from(hash[19] & 15);
        let value = u32::from_be_bytes(hash[offset..offset + 4].try_into().unwrap()) & 0x7fff_ffff;
        bool::from(
            format!("{:06}", value % 1_000_000)
                .as_bytes()
                .ct_eq(&submitted),
        )
    })
}

pub fn encrypt_secret(value: &str, secret: &str) -> Result<String> {
    let cipher = Aes256Gcm::new(&Sha256::digest(secret.as_bytes()));
    let mut nonce = [0; 12];
    OsRng.fill_bytes(&mut nonce);
    let mut data = value.as_bytes().to_vec();
    let tag = cipher
        .encrypt_in_place_detached(Nonce::from_slice(&nonce), b"", &mut data)
        .map_err(|_| anyhow!("encrypt Nimbus secret"))?;
    Ok(format!(
        "enc:v1:{}:{}:{}",
        URL_SAFE_NO_PAD.encode(nonce),
        URL_SAFE_NO_PAD.encode(tag),
        URL_SAFE_NO_PAD.encode(data)
    ))
}

pub fn new_totp_secret() -> String {
    let mut key = [0; 20];
    OsRng.fill_bytes(&mut key);
    data_encoding::BASE32_NOPAD.encode(&key)
}

pub fn new_recovery_code() -> (String, String) {
    let mut key = [0; 16];
    OsRng.fill_bytes(&mut key);
    let normalized = data_encoding::HEXUPPER.encode(&key);
    let formatted = normalized
        .as_bytes()
        .as_chunks::<4>()
        .0
        .iter()
        .map(|part| std::str::from_utf8(part).unwrap())
        .collect::<Vec<_>>()
        .join("-");
    (normalized, formatted)
}
