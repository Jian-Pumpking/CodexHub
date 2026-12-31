//! Only protect Codex Hub drafts and relay records, scoped to the Windows user and
//! verified profile fingerprint. This is not an arbitrary DPAPI interface.
use base64::{engine::general_purpose::STANDARD, Engine as _};
use std::ptr::{null, null_mut};
use windows_sys::Win32::{
    Foundation::LocalFree,
    Security::Cryptography::{
        CryptProtectData, CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
    },
};

const MAX: usize = 2 * 1024 * 1024;
const PREFIX: &str = "hub20.";
const ERROR: &str = "Windows 本机草稿保护失败，请核对 Windows 用户和本机存储。";

fn valid_row(data: &str) -> bool {
    if data.len() > MAX {
        return false;
    }
    let Ok(row) = serde_json::from_str::<serde_json::Value>(data) else {
        return false;
    };
    ["id", "dir", "draft"].iter().all(|k| row[*k].is_string())
        && row.as_object().is_some_and(|obj| {
            obj.keys().all(|k| {
                matches!(
                    k.as_str(),
                    "id" | "dir"
                        | "draft"
                        | "submitted"
                        | "turnId"
                        | "boundary"
                        | "submittedAt"
                        | "returned"
                )
            })
        })
}

fn crypt(owner: &str, data: &[u8], seal: bool, kind: &str) -> Result<Vec<u8>, String> {
    if owner.len() != 64
        || !owner.bytes().all(|c| c.is_ascii_hexdigit())
        || data.is_empty()
        || data.len() > MAX * 2
    {
        return Err(ERROR.into());
    }
    let label = format!("com.codexhub.desktop3/{kind}/1/{owner}");
    let blob = |b: &[u8]| CRYPT_INTEGER_BLOB {
        cbData: b.len() as u32,
        pbData: b.as_ptr().cast_mut(),
    };
    let input = blob(data);
    let entropy = blob(label.as_bytes());
    let mut result = CRYPT_INTEGER_BLOB {
        cbData: 0,
        pbData: null_mut(),
    };
    // SAFETY: input and entropy are bounded and live until the synchronous
    // call returns. DPAPI owns the output allocation and specifies LocalFree.
    unsafe {
        let ok = if seal {
            CryptProtectData(
                &input,
                null(),
                &entropy,
                null(),
                null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut result,
            )
        } else {
            CryptUnprotectData(
                &input,
                null_mut(),
                &entropy,
                null(),
                null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut result,
            )
        };
        if ok == 0 || result.pbData.is_null() {
            return Err(ERROR.into());
        }
        let out = std::slice::from_raw_parts(result.pbData, result.cbData as usize).to_vec();
        LocalFree(result.pbData.cast());
        Ok(out)
    }
}

#[tauri::command]
pub fn protect_draft(owner: String, data: String) -> Result<String, String> {
    if !valid_row(&data) {
        return Err(ERROR.into());
    }
    let bytes = crypt(&owner, data.as_bytes(), true, "draft")?;
    Ok(format!("{PREFIX}{}", STANDARD.encode(bytes)))
}

#[tauri::command]
pub fn restore_draft(owner: String, sealed: String) -> Result<String, String> {
    if sealed.len() > MAX * 3 {
        return Err(ERROR.into());
    }
    let bytes = STANDARD
        .decode(sealed.strip_prefix(PREFIX).ok_or(ERROR)?)
        .map_err(|_| ERROR)?;
    let raw = String::from_utf8(crypt(&owner, &bytes, false, "draft")?).map_err(|_| ERROR)?;
    if !valid_row(&raw) {
        return Err(ERROR.into());
    }
    Ok(raw)
}

const RELAY_PREFIX: &str = "hub26.";
fn valid_relay(data: &str) -> bool {
    if data.len() > MAX {
        return false;
    }
    let Ok(v) = serde_json::from_str::<serde_json::Value>(data) else {
        return false;
    };
    v.as_object().is_some_and(|obj| obj.len() == 3)
        && v["thread"].as_str().is_some_and(|s| !s.is_empty())
        && v["dir"].as_str().is_some_and(|s| !s.is_empty())
        && v["rows"].as_array().is_some_and(|rows| {
            !rows.is_empty()
                && rows.iter().all(|row| {
                    row.as_object().is_some_and(|obj| obj.len() == 6)
                        && ["id", "after", "source", "question", "answer"]
                            .iter()
                            .all(|k| row[*k].is_string())
                        && row["at"].is_u64()
                })
        })
}

#[tauri::command]
pub fn protect_relay(owner: String, data: String) -> Result<String, String> {
    if !valid_relay(&data) {
        return Err(ERROR.into());
    }
    let bytes = crypt(&owner, data.as_bytes(), true, "relay")?;
    Ok(format!("{RELAY_PREFIX}{}", STANDARD.encode(bytes)))
}

#[tauri::command]
pub fn restore_relay(owner: String, sealed: String) -> Result<String, String> {
    if sealed.len() > MAX * 3 {
        return Err(ERROR.into());
    }
    let bytes = STANDARD
        .decode(sealed.strip_prefix(RELAY_PREFIX).ok_or(ERROR)?)
        .map_err(|_| ERROR)?;
    let raw = String::from_utf8(crypt(&owner, &bytes, false, "relay")?).map_err(|_| ERROR)?;
    if !valid_relay(&raw) {
        return Err(ERROR.into());
    }
    Ok(raw)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn relay_records_are_separate_from_drafts_and_other_owners() {
        let owner = "ab".repeat(32);
        let data=serde_json::json!({"thread":"origin","dir":"work","rows":[{"id":"run","after":"first","at":101,"question":"接力问题","answer":"答复","source":"B"}]}).to_string();
        let sealed = protect_relay(owner.clone(), data.clone()).unwrap();
        assert!(!sealed.contains("接力问题"));
        assert!(restore_relay("de".repeat(32), sealed.clone()).is_err());
        assert!(restore_draft(owner.clone(), sealed.replace(RELAY_PREFIX, PREFIX)).is_err());
        assert_eq!(restore_relay(owner.clone(), sealed).unwrap(), data);
        assert!(protect_relay(owner, "{}".into()).is_err());
    }
    #[test]
    fn drafts_round_trip_only_with_the_same_owner() {
        let a = "ab".repeat(32);
        let b = "bc".repeat(32);
        let text=serde_json::json!({"id":"sample","draft":"临时测试\n继续","dir":"D:/sandbox","submitted":"sample","turnId":"one"}).to_string();
        let sealed = protect_draft(a.clone(), text.clone()).unwrap();
        assert!(!sealed.contains("临时测试"));
        assert_eq!(restore_draft(a.clone(), sealed.clone()).unwrap(), text);
        assert!(restore_draft(b, sealed.clone()).is_err());
        assert!(restore_draft(a, sealed[..sealed.len() - 5].to_owned()).is_err());
    }
    #[test]
    fn refuse_non_draft_payloads_and_invalid_owners() {
        let a = "ab".repeat(32);
        assert!(protect_draft(a.clone(), "{}".into()).is_err());
        assert!(protect_draft(
            "bad".into(),
            serde_json::json!({"id":"x","dir":"","draft":""}).to_string()
        )
        .is_err());
        assert!(protect_draft(
            a.clone(),
            serde_json::json!({"id":"","dir":"","draft":"","other":"value"}).to_string()
        )
        .is_err());
        assert!(restore_draft(a, "invalid".into()).is_err());
    }
}
