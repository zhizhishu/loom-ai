use std::ffi::OsString;
use std::path::Path;

/// Node's Windows main-module loader rejects the Win32 verbatim prefix even
/// though Rust canonicalization returns it. Only translate spelling AFTER the
/// canonical inside-root checks; never change containment or accept device paths.
pub(crate) fn node_script_argument(path: &Path) -> OsString {
    #[cfg(windows)]
    {
        use std::os::windows::ffi::{OsStrExt, OsStringExt};
        let units: Vec<u16> = path.as_os_str().encode_wide().collect();
        let prefix: Vec<u16> = r"\\?\".encode_utf16().collect();
        let unc: Vec<u16> = r"\\?\UNC\".encode_utf16().collect();
        if units.starts_with(&unc) {
            let mut normal: Vec<u16> = r"\\".encode_utf16().collect();
            normal.extend_from_slice(&units[unc.len()..]);
            return OsString::from_wide(&normal);
        }
        if units.starts_with(&prefix) && units.get(5) == Some(&(b':' as u16)) {
            return OsString::from_wide(&units[prefix.len()..]);
        }
    }
    path.as_os_str().to_owned()
}
