use std::{
    ffi::{OsStr, OsString},
    fs::{File, OpenOptions},
    io,
    os::windows::{
        ffi::{OsStrExt, OsStringExt},
        fs::OpenOptionsExt,
        io::{AsRawHandle, FromRawHandle},
    },
    path::Path,
};
use windows::{
    core::{PCWSTR, PWSTR},
    Wdk::{
        Foundation::OBJECT_ATTRIBUTES,
        Storage::FileSystem::{
            FileRenameInformation, NtCreateFile, NtSetInformationFile, FILE_CREATE,
            FILE_DIRECTORY_FILE, FILE_NON_DIRECTORY_FILE, FILE_OPEN, FILE_OPEN_REPARSE_POINT,
            FILE_SYNCHRONOUS_IO_NONALERT, NTCREATEFILE_CREATE_DISPOSITION,
            NTCREATEFILE_CREATE_OPTIONS,
        },
        System::SystemServices::RtlUpcaseUnicodeChar,
    },
    Win32::{
        Foundation::{
            RtlNtStatusToDosError, GENERIC_READ, GENERIC_WRITE, HANDLE, NTSTATUS,
            OBJECT_ATTRIBUTE_FLAGS, OBJ_CASE_INSENSITIVE, UNICODE_STRING,
        },
        Globalization::{CompareStringOrdinal, CSTR_EQUAL},
        Storage::FileSystem::{
            FileCaseSensitiveInfo, FileDispositionInfo, FileNormalizedNameInfo, FindClose,
            FindFirstStreamW, FindNextStreamW, FindStreamInfoStandard, GetFileInformationByHandle,
            GetFileInformationByHandleEx, GetFinalPathNameByHandleW, SetFileInformationByHandle,
            BY_HANDLE_FILE_INFORMATION, DELETE, FILE_ACCESS_RIGHTS, FILE_ATTRIBUTE_DIRECTORY,
            FILE_ATTRIBUTE_NORMAL, FILE_CASE_SENSITIVE_INFO, FILE_DISPOSITION_INFO,
            FILE_FLAGS_AND_ATTRIBUTES, FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT,
            FILE_NAME_INFO, FILE_NAME_NORMALIZED, FILE_READ_ATTRIBUTES, FILE_RENAME_INFO,
            FILE_SHARE_DELETE, FILE_SHARE_MODE, FILE_SHARE_READ, FILE_SHARE_WRITE, SYNCHRONIZE,
            WIN32_FIND_STREAM_DATA,
        },
        System::IO::IO_STATUS_BLOCK,
    },
};

const FILE_CS_FLAG_CASE_SENSITIVE_DIR: u32 = 1;
const ERROR_INVALID_FUNCTION: i32 = 1;
const ERROR_NOT_SUPPORTED: i32 = 50;
const ERROR_INVALID_PARAMETER: i32 = 87;
const ERROR_CALL_NOT_IMPLEMENTED: i32 = 120;
const ERROR_MORE_DATA: i32 = 234;

#[cfg(test)]
pub(super) mod test_hooks {
    use super::*;
    use std::cell::RefCell;

    thread_local! {
        static FAIL_LONG_NAME_SUFFIX: RefCell<Option<String>> = const { RefCell::new(None) };
    }

    pub(crate) struct Guard;

    impl Drop for Guard {
        fn drop(&mut self) {
            FAIL_LONG_NAME_SUFFIX.with(|cell| {
                *cell.borrow_mut() = None;
            });
        }
    }

    pub(crate) fn fail_long_name_for_suffix(suffix: impl Into<String>) -> Guard {
        FAIL_LONG_NAME_SUFFIX.with(|cell| {
            *cell.borrow_mut() = Some(suffix.into());
        });
        Guard
    }

    pub(super) fn should_fail_long_name(path: &OsStr) -> bool {
        FAIL_LONG_NAME_SUFFIX.with(|cell| {
            cell.borrow().as_ref().is_some_and(|suffix| {
                path.to_string_lossy()
                    .to_ascii_lowercase()
                    .ends_with(&suffix.to_ascii_lowercase())
            })
        })
    }
}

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
    // Allow child creation and handle-relative rename while preventing directory removal/rename.
    OpenOptions::new()
        .access_mode(GENERIC_READ.0)
        .share_mode((FILE_SHARE_READ | FILE_SHARE_WRITE).0)
        .custom_flags((FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS).0)
        .open(path)
}

fn encode_relative_segment(name: &OsStr) -> io::Result<Vec<u16>> {
    let wide: Vec<u16> = name.encode_wide().collect();
    if wide.is_empty()
        || wide.len() > (u16::MAX as usize / size_of::<u16>())
        || wide
            .iter()
            .any(|&unit| unit == 0 || unit == b'\\' as u16 || unit == b'/' as u16)
    {
        return Err(io::Error::other("相对路径分段无效"));
    }
    Ok(wide)
}

fn ntstatus_error(status: NTSTATUS) -> io::Error {
    let dos = unsafe { RtlNtStatusToDosError(status) };
    if dos != 0 {
        io::Error::from_raw_os_error(dos as i32)
    } else {
        io::Error::other(format!("NTSTATUS 0x{:08x}", status.0 as u32))
    }
}

fn nt_create_relative(
    parent: &File,
    name: &OsStr,
    access: FILE_ACCESS_RIGHTS,
    file_attributes: FILE_FLAGS_AND_ATTRIBUTES,
    share: FILE_SHARE_MODE,
    disposition: NTCREATEFILE_CREATE_DISPOSITION,
    options: NTCREATEFILE_CREATE_OPTIONS,
) -> io::Result<File> {
    let mut wide = encode_relative_segment(name)?;
    let byte_len = (wide.len() * size_of::<u16>()) as u16;
    let object_name = UNICODE_STRING {
        Length: byte_len,
        MaximumLength: byte_len,
        Buffer: PWSTR(wide.as_mut_ptr()),
    };
    let attributes = if handle_case_sensitive(parent)? {
        OBJECT_ATTRIBUTE_FLAGS(0)
    } else {
        OBJ_CASE_INSENSITIVE
    };
    let object_attributes = OBJECT_ATTRIBUTES {
        Length: size_of::<OBJECT_ATTRIBUTES>() as u32,
        RootDirectory: handle(parent),
        ObjectName: std::ptr::from_ref(&object_name),
        Attributes: attributes,
        SecurityDescriptor: std::ptr::null(),
        SecurityQualityOfService: std::ptr::null(),
    };
    let mut raw = HANDLE::default();
    let mut status_block = IO_STATUS_BLOCK::default();
    let status = unsafe {
        NtCreateFile(
            &mut raw,
            access,
            &object_attributes,
            &mut status_block,
            None,
            file_attributes,
            share,
            disposition,
            options,
            None,
            0,
        )
    };
    if status.0 < 0 {
        return Err(ntstatus_error(status));
    }
    Ok(unsafe { File::from_raw_handle(raw.0) })
}

pub(super) fn open_subdir_relative(parent: &File, name: &OsStr) -> io::Result<File> {
    nt_create_relative(
        parent,
        name,
        FILE_ACCESS_RIGHTS(GENERIC_READ.0 | SYNCHRONIZE.0),
        FILE_ATTRIBUTE_DIRECTORY,
        FILE_SHARE_READ | FILE_SHARE_WRITE,
        FILE_OPEN,
        FILE_DIRECTORY_FILE | FILE_OPEN_REPARSE_POINT | FILE_SYNCHRONOUS_IO_NONALERT,
    )
}

pub(super) fn create_subdir_relative(parent: &File, name: &OsStr) -> io::Result<File> {
    nt_create_relative(
        parent,
        name,
        FILE_ACCESS_RIGHTS(GENERIC_READ.0 | SYNCHRONIZE.0),
        FILE_ATTRIBUTE_DIRECTORY,
        FILE_SHARE_READ | FILE_SHARE_WRITE,
        FILE_CREATE,
        FILE_DIRECTORY_FILE | FILE_OPEN_REPARSE_POINT | FILE_SYNCHRONOUS_IO_NONALERT,
    )
}

pub(super) fn create_file_relative(parent: &File, name: &OsStr) -> io::Result<File> {
    nt_create_relative(
        parent,
        name,
        FILE_ACCESS_RIGHTS(GENERIC_READ.0 | GENERIC_WRITE.0 | DELETE.0 | SYNCHRONIZE.0),
        FILE_ATTRIBUTE_NORMAL,
        FILE_SHARE_READ,
        FILE_CREATE,
        FILE_NON_DIRECTORY_FILE | FILE_OPEN_REPARSE_POINT | FILE_SYNCHRONOUS_IO_NONALERT,
    )
}

pub(super) fn open_file_relative(
    parent: &File,
    name: &OsStr,
    read: bool,
    delete: bool,
    protected: bool,
) -> io::Result<File> {
    let access = FILE_ACCESS_RIGHTS(
        FILE_READ_ATTRIBUTES.0
            | SYNCHRONIZE.0
            | if read { GENERIC_READ.0 } else { 0 }
            | if delete { DELETE.0 } else { 0 },
    );
    let share = if protected {
        FILE_SHARE_READ
    } else {
        FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE
    };
    nt_create_relative(
        parent,
        name,
        access,
        FILE_ATTRIBUTE_NORMAL,
        share,
        FILE_OPEN,
        FILE_NON_DIRECTORY_FILE | FILE_OPEN_REPARSE_POINT | FILE_SYNCHRONOUS_IO_NONALERT,
    )
}

pub(super) fn exists_relative(parent: &File, name: &OsStr) -> io::Result<bool> {
    match nt_create_relative(
        parent,
        name,
        FILE_ACCESS_RIGHTS(FILE_READ_ATTRIBUTES.0 | SYNCHRONIZE.0),
        FILE_ATTRIBUTE_NORMAL,
        FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
        FILE_OPEN,
        FILE_OPEN_REPARSE_POINT | FILE_SYNCHRONOUS_IO_NONALERT,
    ) {
        Ok(_) => Ok(true),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(error),
    }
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

pub(super) fn rename_relative(
    file: &File,
    target_parent: &File,
    target_name: &OsStr,
) -> io::Result<()> {
    // Bind the rename directly to the verified target directory handle with no replacement.
    let name = encode_relative_segment(target_name)?;
    let name_offset = std::mem::offset_of!(FILE_RENAME_INFO, FileName);
    let name_bytes = name.len() * size_of::<u16>();
    let total_bytes = (name_offset + name_bytes).max(size_of::<FILE_RENAME_INFO>());
    let mut buffer = vec![0_usize; total_bytes.div_ceil(size_of::<usize>()).max(4)];
    let info = buffer.as_mut_ptr().cast::<FILE_RENAME_INFO>();
    let mut status_block = IO_STATUS_BLOCK::default();
    let status = unsafe {
        (*info).Anonymous.ReplaceIfExists = false;
        (*info).RootDirectory = handle(target_parent);
        (*info).FileNameLength = name_bytes as u32;
        buffer
            .as_mut_ptr()
            .cast::<u8>()
            .add(name_offset)
            .cast::<u16>()
            .copy_from_nonoverlapping(name.as_ptr(), name.len());
        NtSetInformationFile(
            handle(file),
            &mut status_block,
            info.cast(),
            total_bytes as u32,
            FileRenameInformation,
        )
    };
    if status.0 < 0 {
        return Err(ntstatus_error(status));
    }
    Ok(())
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

pub(super) fn normalized_path(file: &File) -> io::Result<OsString> {
    let path = match query_normalized_name_info(file) {
        Ok(path) => path,
        Err(error) if is_query_unsupported(&error) => query_final_normalized_path(file)?,
        Err(error) => return Err(error),
    };
    if path.is_empty() {
        return Err(io::Error::other("无法确认文件的规范长名称"));
    }
    #[cfg(test)]
    if test_hooks::should_fail_long_name(&path) {
        return Err(io::Error::other("无法确认文件的规范长名称"));
    }
    Ok(path)
}

fn query_normalized_name_info(file: &File) -> io::Result<OsString> {
    let name_offset = std::mem::offset_of!(FILE_NAME_INFO, FileName);
    let mut bytes = 1024_usize;
    loop {
        let mut buffer = vec![0_u32; bytes.div_ceil(size_of::<u32>())];
        let result = unsafe {
            GetFileInformationByHandleEx(
                handle(file),
                FileNormalizedNameInfo,
                buffer.as_mut_ptr().cast(),
                (buffer.len() * size_of::<u32>()) as u32,
            )
        };
        match result {
            Ok(()) => {
                let info = buffer.as_ptr().cast::<FILE_NAME_INFO>();
                let byte_len = unsafe { (*info).FileNameLength } as usize;
                let units = byte_len / size_of::<u16>();
                if byte_len == 0
                    || byte_len % size_of::<u16>() != 0
                    || name_offset + byte_len > buffer.len() * size_of::<u32>()
                {
                    return Err(io::Error::other("无法确认文件的规范长名称"));
                }
                let slice = unsafe {
                    std::slice::from_raw_parts(
                        buffer.as_ptr().cast::<u8>().add(name_offset).cast::<u16>(),
                        units,
                    )
                };
                return Ok(OsString::from_wide(slice));
            }
            Err(error) => {
                let io_error = winerror(error);
                if io_error.raw_os_error() == Some(ERROR_MORE_DATA) && bytes < 65_536 {
                    bytes *= 2;
                    continue;
                }
                return Err(io_error);
            }
        }
    }
}

fn query_final_normalized_path(file: &File) -> io::Result<OsString> {
    let mut buffer = vec![0_u16; 512];
    loop {
        let written =
            unsafe { GetFinalPathNameByHandleW(handle(file), &mut buffer, FILE_NAME_NORMALIZED) }
                as usize;
        if written == 0 {
            return Err(io::Error::last_os_error());
        }
        if written < buffer.len() {
            return Ok(OsString::from_wide(&buffer[..written]));
        }
        if written > 65_536 {
            return Err(io::Error::other("无法确认文件的规范长名称"));
        }
        buffer.resize(written + 1, 0);
    }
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

pub(super) fn is_query_unsupported(error: &io::Error) -> bool {
    matches!(
        error.raw_os_error(),
        Some(
            ERROR_INVALID_FUNCTION
                | ERROR_NOT_SUPPORTED
                | ERROR_INVALID_PARAMETER
                | ERROR_CALL_NOT_IMPLEMENTED
        )
    )
}

pub(super) fn directory_case_sensitive_from_result(
    result: Result<u32, io::Error>,
) -> io::Result<bool> {
    match result {
        Ok(flags) => Ok(flags & FILE_CS_FLAG_CASE_SENSITIVE_DIR != 0),
        // Explicitly fall back to standard Windows case-insensitive semantics only when
        // the filesystem or OS reports that per-directory case sensitivity is unsupported.
        Err(error) if is_query_unsupported(&error) => Ok(false),
        Err(error) => Err(error),
    }
}

pub(super) fn handle_case_sensitive(file: &File) -> io::Result<bool> {
    let mut info = FILE_CASE_SENSITIVE_INFO::default();
    let result = unsafe {
        GetFileInformationByHandleEx(
            handle(file),
            FileCaseSensitiveInfo,
            std::ptr::from_mut(&mut info).cast(),
            size_of::<FILE_CASE_SENSITIVE_INFO>() as u32,
        )
    }
    .map(|()| info.Flags)
    .map_err(winerror);
    directory_case_sensitive_from_result(result)
}

pub(super) fn directory_case_sensitive(path: &Path) -> io::Result<bool> {
    let file = open(path, false, false, false)?;
    handle_case_sensitive(&file)
}

pub(super) fn fold_ordinal_wide(wide: &[u16]) -> Vec<u16> {
    wide.iter()
        .map(|&unit| unsafe { RtlUpcaseUnicodeChar(unit) })
        .collect()
}

pub(super) fn ordinal_eq_ignore_case(left: &[u16], right: &[u16]) -> bool {
    unsafe { CompareStringOrdinal(left, right, true) == CSTR_EQUAL }
}
