//! The key that encrypts saved connection passwords and API keys, kept in the OS keychain:
//! Keychain on macOS, Credential Manager on Windows, the Secret Service on Linux.
//!
//! Before 0.3.1 the key was a `secret.key` file next to the database, so a copy of the data
//! folder could be decrypted on its own. On first launch such a file moves into the keychain and
//! is deleted. Where no keychain is available (Linux without a Secret Service), the file stays
//! and the server keeps using it.

use std::fs;
use std::path::Path;

use base64::engine::general_purpose::STANDARD;
use base64::Engine;

const SERVICE: &str = "app.dbober.desktop";
const ACCOUNT: &str = "connection-encryption-key";
const KEY_FILE: &str = "secret.key";
/// Written once the key lives in the keychain, so a later launch that can't reach the keychain
/// stops instead of letting the server make a new key that can't open the saved passwords.
const MARKER: &str = "key-in-keychain";

/// Where the key came from, for the log.
pub enum Outcome {
    /// The key from the keychain, base64.
    Keychain(String),
    /// A `secret.key` file was moved into the keychain and deleted.
    Migrated(String),
    /// A new key was created in the keychain.
    Created(String),
    /// No keychain: the server keeps using `secret.key`.
    File(String),
}

impl Outcome {
    pub fn key(&self) -> Option<&str> {
        match self {
            Outcome::Keychain(k) | Outcome::Migrated(k) | Outcome::Created(k) => Some(k),
            Outcome::File(_) => None,
        }
    }

    pub fn describe(&self) -> String {
        match self {
            Outcome::Keychain(_) => "encryption key from the OS keychain".into(),
            Outcome::Migrated(_) => "moved secret.key into the OS keychain and deleted the file".into(),
            Outcome::Created(_) => "created a new encryption key in the OS keychain".into(),
            Outcome::File(reason) => format!("OS keychain unavailable ({reason}); using secret.key in the data folder"),
        }
    }
}

/// Reads the key, creating or migrating it as needed. Blocks: call it off the async runtime.
/// Errs when the key is in the keychain but the keychain can't be read now.
pub fn load(data_dir: &Path) -> Result<Outcome, String> {
    let marker = data_dir.join(MARKER);
    let outcome = load_inner(data_dir);
    match &outcome {
        Outcome::File(reason) if marker.exists() && !data_dir.join(KEY_FILE).exists() => {
            return Err(format!(
                "DBober keeps its encryption key in the system keychain, and could not read it: {reason}. \
                 Unlock the keychain (on Linux: the login keyring) and start DBober again."
            ));
        }
        Outcome::Keychain(_) | Outcome::Migrated(_) | Outcome::Created(_) => {
            let _ = fs::write(&marker, "The connection-encryption key is in the OS keychain.\n");
        }
        _ => {}
    }
    Ok(outcome)
}

fn load_inner(data_dir: &Path) -> Outcome {
    let entry = match keyring::Entry::new(SERVICE, ACCOUNT) {
        Ok(entry) => entry,
        Err(e) => return Outcome::File(e.to_string()),
    };
    let file = data_dir.join(KEY_FILE);

    // A key file means this data folder was never migrated (or was restored from an older copy):
    // its database is encrypted with that file's key, so the file wins.
    if file.exists() {
        let Some(key) = fs::read_to_string(&file)
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|k| valid(k))
        else {
            return Outcome::File("secret.key is not a valid key".into());
        };
        return match store(&entry, &key) {
            Ok(()) => {
                // Only once the keychain gives the same key back is the file safe to delete.
                let _ = fs::remove_file(&file);
                Outcome::Migrated(key)
            }
            Err(e) => Outcome::File(e),
        };
    }

    match entry.get_password() {
        Ok(key) if valid(&key) => Outcome::Keychain(key),
        Ok(_) => Outcome::File("the keychain entry is not a valid key".into()),
        Err(keyring::Error::NoEntry) => {
            let mut bytes = [0u8; 32];
            if let Err(e) = getrandom::fill(&mut bytes) {
                return Outcome::File(e.to_string());
            }
            let key = STANDARD.encode(bytes);
            match store(&entry, &key) {
                Ok(()) => Outcome::Created(key),
                Err(e) => Outcome::File(e),
            }
        }
        Err(e) => Outcome::File(e.to_string()),
    }
}

fn store(entry: &keyring::Entry, key: &str) -> Result<(), String> {
    entry.set_password(key).map_err(|e| e.to_string())?;
    match entry.get_password() {
        Ok(back) if back == key => Ok(()),
        Ok(_) => Err("the keychain returned a different key".into()),
        Err(e) => Err(e.to_string()),
    }
}

/// A key is 32 random bytes, base64-encoded, as the server's SecretBox expects.
fn valid(key: &str) -> bool {
    STANDARD.decode(key).map(|b| b.len() == 32).unwrap_or(false)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn checks_key_shape() {
        assert!(valid(&STANDARD.encode([7u8; 32])));
        assert!(!valid(&STANDARD.encode([7u8; 16])));
        assert!(!valid("not base64!"));
    }
}
