//! A directory known by what it is rather than where it is.
//!
//! A library root is configured as a path, but the person thinks of it as a
//! folder: renaming it in the file manager, or moving it somewhere else on the
//! same disk, does not make it a different folder. The path alone cannot tell
//! a renamed folder from a deleted one. The filesystem's own identity for the
//! directory — the volume it lives on and its file number there — survives
//! both, and the creation time recorded beside them keeps a number the volume
//! has since handed to some other directory from being taken for the same one.
//!
//! Finding a directory again from that identity is the operating system's
//! answer, not a search: macOS resolves `/.vol/<device>/<inode>` to the
//! directory wherever it now is, and `F_GETPATH` names its current path. Other
//! platforms have no such lookup, so there [`DirectoryIdentity::of`] records
//! nothing and nothing is followed.

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct DirectoryIdentity {
    pub device: u64,
    pub inode: u64,
    /// Creation time in milliseconds since the epoch: unchanged by a rename or
    /// a move within the volume, and different for a later directory that was
    /// given the same file number.
    pub created_ms: i64,
}

impl DirectoryIdentity {
    /// The identity of the directory at `path`, or `None` on a platform that
    /// cannot find a directory again by its identity.
    #[cfg(target_os = "macos")]
    pub fn of(path: &Path) -> std::io::Result<Option<Self>> {
        use std::os::unix::fs::MetadataExt;
        let metadata = std::fs::metadata(path)?;
        if !metadata.is_dir() {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                format!("{} is not a directory", path.display()),
            ));
        }
        let created = metadata
            .created()?
            .duration_since(std::time::UNIX_EPOCH)
            .map_err(|error| std::io::Error::new(std::io::ErrorKind::InvalidData, error))?;
        let created_ms = i64::try_from(created.as_millis())
            .map_err(|error| std::io::Error::new(std::io::ErrorKind::InvalidData, error))?;
        Ok(Some(Self {
            device: metadata.dev(),
            inode: metadata.ino(),
            created_ms,
        }))
    }

    #[cfg(not(target_os = "macos"))]
    pub fn of(_path: &Path) -> std::io::Result<Option<Self>> {
        Ok(None)
    }

    /// Where this directory is now, if it still exists on its volume.
    ///
    /// `Ok(None)` when the volume holds no directory by that number, or holds
    /// one created at a different time: the directory this identity named was
    /// deleted, or left the volume, and no other directory is offered in its
    /// place.
    #[cfg(target_os = "macos")]
    pub fn current_path(&self) -> std::io::Result<Option<PathBuf>> {
        use std::os::unix::ffi::OsStrExt;
        use std::os::unix::io::AsRawFd;
        let handle = format!("/.vol/{}/{}", self.device, self.inode);
        let directory = match std::fs::File::open(&handle) {
            Ok(directory) => directory,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(error),
        };
        let mut buffer = vec![0u8; libc::PATH_MAX as usize];
        // SAFETY: F_GETPATH writes a NUL-terminated path of at most PATH_MAX
        // bytes into the buffer, which is PATH_MAX bytes long.
        let status = unsafe {
            libc::fcntl(
                directory.as_raw_fd(),
                libc::F_GETPATH,
                buffer.as_mut_ptr() as *mut libc::c_char,
            )
        };
        if status == -1 {
            return Err(std::io::Error::last_os_error());
        }
        let length = buffer.iter().position(|byte| *byte == 0).ok_or_else(|| {
            std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                "F_GETPATH returned an unterminated path",
            )
        })?;
        let path = PathBuf::from(std::ffi::OsStr::from_bytes(&buffer[..length]));
        // The handle names a number, not a directory: confirm the one found is
        // the one recorded before offering its path.
        match Self::of(&path)? {
            Some(found) if found == *self => Ok(Some(path)),
            _ => Ok(None),
        }
    }

    #[cfg(not(target_os = "macos"))]
    pub fn current_path(&self) -> std::io::Result<Option<PathBuf>> {
        Ok(None)
    }
}

/// Whether `path` lies in a Trash folder. A folder moved to the Trash has been
/// thrown away, not moved: following it there would keep a discarded folder in
/// the library.
pub fn is_in_trash(path: &Path) -> bool {
    path.components().any(|component| {
        matches!(
            component.as_os_str().to_str(),
            Some(".Trash" | ".Trashes" | "$RECYCLE.BIN")
        )
    })
}

#[cfg(all(test, target_os = "macos"))]
mod tests {
    use super::*;

    #[test]
    fn a_renamed_directory_is_found_at_its_new_path() {
        let dir = tempfile::tempdir().unwrap();
        let before = dir.path().join("before");
        std::fs::create_dir(&before).unwrap();
        let identity = DirectoryIdentity::of(&before).unwrap().unwrap();
        let after = dir.path().join("elsewhere").join("after");
        std::fs::create_dir(after.parent().unwrap()).unwrap();
        std::fs::rename(&before, &after).unwrap();

        let found = identity.current_path().unwrap().unwrap();
        assert_eq!(found, after.canonicalize().unwrap());
        assert_eq!(DirectoryIdentity::of(&found).unwrap(), Some(identity));
    }

    #[test]
    fn a_deleted_directory_is_not_found() {
        let dir = tempfile::tempdir().unwrap();
        let gone = dir.path().join("gone");
        std::fs::create_dir(&gone).unwrap();
        let identity = DirectoryIdentity::of(&gone).unwrap().unwrap();
        std::fs::remove_dir(&gone).unwrap();
        assert_eq!(identity.current_path().unwrap(), None);
    }

    #[test]
    fn a_recorded_number_with_another_creation_time_is_not_the_same_directory() {
        let dir = tempfile::tempdir().unwrap();
        let identity = DirectoryIdentity::of(dir.path()).unwrap().unwrap();
        let impostor = DirectoryIdentity {
            created_ms: identity.created_ms - 1,
            ..identity
        };
        assert_eq!(impostor.current_path().unwrap(), None);
    }

    #[test]
    fn trash_folders_are_recognised() {
        assert!(is_in_trash(Path::new("/Users/me/.Trash/Papers")));
        assert!(is_in_trash(Path::new("/Volumes/Disk/.Trashes/501/Papers")));
        assert!(!is_in_trash(Path::new("/Users/me/Trash notes/Papers")));
    }
}
