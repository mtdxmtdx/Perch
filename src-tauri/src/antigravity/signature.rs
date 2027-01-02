//! Check the signer of the actual file being launched, including after an agy update.
use std::fs::File;
use std::os::windows::{ffi::OsStrExt, io::AsRawHandle};
use std::path::Path;
use windows_sys::Win32::{
    Foundation::{HANDLE, INVALID_HANDLE_VALUE},
    Security::{
        Cryptography::{szOID_ORGANIZATION_NAME, CertGetNameStringW, CERT_NAME_ATTR_TYPE},
        WinTrust::*,
    },
};

pub fn verify_google(path: &Path, file: &File) -> Result<(), String> {
    let path: Vec<u16> = path.as_os_str().encode_wide().chain([0]).collect();
    let mut info = WINTRUST_FILE_INFO {
        cbStruct: size_of::<WINTRUST_FILE_INFO>() as u32,
        pcwszFilePath: path.as_ptr(),
        hFile: file.as_raw_handle(),
        ..Default::default()
    };
    let mut trust = WINTRUST_DATA {
        cbStruct: size_of::<WINTRUST_DATA>() as u32,
        dwUIChoice: WTD_UI_NONE,
        dwUnionChoice: WTD_CHOICE_FILE,
        Anonymous: WINTRUST_DATA_0 { pFile: &mut info },
        dwStateAction: WTD_STATEACTION_VERIFY,
        dwProvFlags: WTD_CACHE_ONLY_URL_RETRIEVAL | WTD_DISABLE_MD2_MD4,
        ..Default::default()
    };
    let mut action = WINTRUST_ACTION_GENERIC_VERIFY_V2;
    // SAFETY: file, path and info outlive both calls. Always release the trust
    // provider's state, even after a failed verification.
    unsafe {
        let result = WinVerifyTrustEx(INVALID_HANDLE_VALUE, &mut action, &mut trust);
        let trusted = result == 0 && google_signer(trust.hWVTStateData);
        trust.dwStateAction = WTD_STATEACTION_CLOSE;
        WinVerifyTrustEx(INVALID_HANDLE_VALUE, &mut action, &mut trust);
        if !trusted {
            return Err("无法确认 agy.exe 的 Google 数字签名，请选择官方安装的 CLI".into());
        }
    }
    Ok(())
}

// SAFETY: state belongs to a successful WinVerifyTrust call and has not been closed.
unsafe fn google_signer(state: HANDLE) -> bool {
    if state.is_null() {
        return false;
    }
    let provider = WTHelperProvDataFromStateData(state);
    if provider.is_null() {
        return false;
    }
    let signer = WTHelperGetProvSignerFromChain(provider, 0, 0, 0);
    if signer.is_null() {
        return false;
    }
    let leaf = WTHelperGetProvCertFromChain(signer, 0);
    if leaf.is_null() || (*leaf).pCert.is_null() {
        return false;
    }
    let mut organization = [0u16; 128];
    let length = CertGetNameStringW(
        (*leaf).pCert,
        CERT_NAME_ATTR_TYPE,
        0,
        szOID_ORGANIZATION_NAME.cast(),
        organization.as_mut_ptr(),
        organization.len() as u32,
    );
    length > 1
        && organization[..length as usize - 1]
            .iter()
            .copied()
            .eq("Google LLC".encode_utf16())
}
