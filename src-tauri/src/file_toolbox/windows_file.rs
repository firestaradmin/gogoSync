use std::{
    ffi::OsStr,
    fs::{File, OpenOptions},
    io,
    os::windows::{ffi::OsStrExt, fs::OpenOptionsExt, io::AsRawHandle},
    path::Path,
};
use windows::{
    core::PCWSTR,
    Win32::{
        Foundation::{GENERIC_READ, HANDLE, LPARAM},
        Globalization::{LCMapStringEx, LCMAP_UPPERCASE, LOCALE_NAME_INVARIANT},
        Storage::FileSystem::{
            FileCaseSensitiveInfo, FileDispositionInfo, FileRenameInfo, FindClose,
            FindFirstStreamW, FindNextStreamW, FindStreamInfoStandard,
            GetFileInformationByHandle, GetFileInformationByHandleEx, SetFileInformationByHandle,
            BY_HANDLE_FILE_INFORMATION, DELETE, FILE_CASE_SENSITIVE_INFO, FILE_DISPOSITION_INFO,
            FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT, FILE_READ_ATTRIBUTES,
            FILE_RENAME_INFO, FILE_SHARE_DELETE, FILE_SHARE_READ, FILE_SHARE_WRITE,
            WIN32_FIND_STREAM_DATA,
        },
    },
};

const FILE_CS_FLAG_CASE_SENSITIVE_DIR: u32 = 1;

pub(super) fn open(path: &Path, read: bool, delete: bool, protected: bool) -> io::Result<File> {
    let access = FILE_READ_ATTRIBUTES.0
        | if read { GENERIC_READ.0 } else { 0 }
        | if delete { DELETE.0 } else { 0 };
    let share = if protected {
        FILE_SHARE_READ
    } else {
        FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE
    };
    OpenOptions::new()
        .access_mode(access)
        .share_mode(share.0)
        .custom_flags((FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS).0)
        .open(path)
}

pub(super) fn pin_directory(path: &Path) -> io::Result<File> {
    // Allow ordinary child creation/rename while preventing directory replacement.
    OpenOptions::new()
        .access_mode(GENERIC_READ.0)
        .share_mode((FILE_SHARE_READ | FILE_SHARE_WRITE).0)
        .custom_flags((FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS).0)
        .open(path)
}

pub(super) fn identity(file: &File) -> io::Result<(u64, u64)> {
    let mut information = BY_HANDLE_FILE_INFORMATION::default();
    unsafe { GetFileInformationByHandle(handle(file), &mut information) }.map_err(winerror)?;
    Ok((
        u64::from(information.dwVolumeSerialNumber),
        (u64::from(information.nFileIndexHigh) << 32) | u64::from(information.nFileIndexLow),
    ))
}

fn handle(file: &File) -> HANDLE {
    HANDLE(file.as_raw_handle())
}

fn winerror(error: windows::core::Error) -> io::Error {
    io::Error::from_raw_os_error(error.code().0 & 0xffff)
}

pub(super) fn rename(file: &File, target: &Path) -> io::Result<()> {
    // The target is a canonical absolute Win32 path. Request no replacement or cross-volume copy.
    let name: Vec<_> = target.as_os_str().encode_wide().chain(Some(0)).collect();
    let name_offset = std::mem::offset_of!(FILE_RENAME_INFO, FileName);
    let bytes = name_offset + name.len() * size_of::<u16>();
    let mut buffer = vec![0_usize; bytes.div_ceil(size_of::<usize>()).max(4)];
    let info = buffer.as_mut_ptr().cast::<FILE_RENAME_INFO>();
    // The allocation is aligned for the structure and includes its variable-length UTF-16 tail.
    unsafe {
        (*info).FileNameLength = ((name.len() - 1) * size_of::<u16>()) as u32;
        buffer
            .as_mut_ptr()
            .cast::<u8>()
            .add(name_offset)
            .cast::<u16>()
            .copy_from_nonoverlapping(name.as_ptr(), name.len());
        SetFileInformationByHandle(
            handle(file),
            FileRenameInfo,
            info.cast(),
            bytes.max(size_of::<FILE_RENAME_INFO>()) as u32,
        )
    }
    .map_err(winerror)
}

pub(super) fn delete(file: &File) -> io::Result<()> {
    let info = FILE_DISPOSITION_INFO { DeleteFile: true };
    unsafe {
        SetFileInformationByHandle(
            handle(file),
            FileDispositionInfo,
            std::ptr::from_ref(&info).cast(),
            size_of::<FILE_DISPOSITION_INFO>() as u32,
        )
    }
    .map_err(winerror)
}

pub(super) fn require_single_stream(path: &Path) -> io::Result<()> {
    let path: Vec<_> = path.as_os_str().encode_wide().chain(Some(0)).collect();
    let mut data = WIN32_FIND_STREAM_DATA::default();
    let pointer = std::ptr::from_mut(&mut data).cast();
    let search = match unsafe {
        FindFirstStreamW(PCWSTR(path.as_ptr()), FindStreamInfoStandard, pointer, None)
    } {
        Ok(search) => search,
        Err(error) if matches!(winerror(error.clone()).raw_os_error(), Some(38)) => return Ok(()),
        Err(error) => {
            return Err(io::Error::other(format!(
                "无法确认文件的附加数据流：{error}"
            )))
        }
    };
    let result = loop {
        let end = data
            .cStreamName
            .iter()
            .position(|&c| c == 0)
            .unwrap_or(data.cStreamName.len());
        if String::from_utf16_lossy(&data.cStreamName[..end]) != "::$DATA" {
            break Err(io::Error::other(
                "文件含有命名数据流。当前复制方式无法保留，源文件已保留",
            ));
        }
        if let Err(error) = unsafe { FindNextStreamW(search, pointer) } {
            let error = winerror(error);
            break if error.raw_os_error() == Some(38) {
                Ok(())
            } else {
                Err(error)
            };
        }
    };
    let _ = unsafe { FindClose(search) };
    result
}

pub(super) fn directory_case_sensitive(path: &Path) -> io::Result<bool> {
    let file = open(path, false, false, false)?;
    let mut info = FILE_CASE_SENSITIVE_INFO::default();
    let result = unsafe {
        GetFileInformationByHandleEx(
            handle(&file),
            FileCaseSensitiveInfo,
            std::ptr::from_mut(&mut info).cast(),
            size_of::<FILE_CASE_SENSITIVE_INFO>() as u32,
        )
    };
    match result {
        Ok(()) => Ok(info.Flags & FILE_CS_FLAG_CASE_SENSITIVE_DIR != 0),
        // Volumes without per-directory case sensitivity (e.g. FAT32/exFAT/SMB)
        // default to standard Windows case-insensitive semantics.
        Err(_) => Ok(false),
    }
}

pub(super) fn fold_case(text: &OsStr) -> Vec<u16> {
    let src: Vec<u16> = text.encode_wide().collect();
    if src.is_empty() {
        return src;
    }
    let mut dst = vec![0_u16; src.len()];
    let written = unsafe {
        LCMapStringEx(
            LOCALE_NAME_INVARIANT,
            LCMAP_UPPERCASE,
            &src,
            Some(&mut dst),
            None,
            None,
            LPARAM(0),
        )
    };
    if written > 0 {
        dst.truncate(written as usize);
        return dst;
    }
    let needed = unsafe {
        LCMapStringEx(
            LOCALE_NAME_INVARIANT,
            LCMAP_UPPERCASE,
            &src,
            None,
            None,
            None,
            LPARAM(0),
        )
    };
    if needed > 0 {
        let mut dst = vec![0_u16; needed as usize];
        let written = unsafe {
            LCMapStringEx(
                LOCALE_NAME_INVARIANT,
                LCMAP_UPPERCASE,
                &src,
                Some(&mut dst),
                None,
                None,
                LPARAM(0),
            )
        };
        if written > 0 {
            dst.truncate(written as usize);
            return dst;
        }
    }
    src
}
