//! How much memory the machine has.

/// Physical memory, in bytes.
#[cfg(unix)]
pub fn total_bytes() -> anyhow::Result<u64> {
    // SAFETY: `sysconf` takes a constant and touches no memory of ours.
    let (pages, size) = unsafe {
        (
            libc::sysconf(libc::_SC_PHYS_PAGES),
            libc::sysconf(libc::_SC_PAGESIZE),
        )
    };
    match (u64::try_from(pages), u64::try_from(size)) {
        (Ok(pages), Ok(size)) if pages > 0 && size > 0 => Ok(pages * size),
        _ => anyhow::bail!("The system does not say how much memory it has"),
    }
}

/// Physical memory, in bytes.
#[cfg(windows)]
pub fn total_bytes() -> anyhow::Result<u64> {
    use windows_sys::Win32::System::SystemInformation::{GlobalMemoryStatusEx, MEMORYSTATUSEX};

    let mut status = MEMORYSTATUSEX {
        dwLength: std::mem::size_of::<MEMORYSTATUSEX>() as u32,
        // SAFETY: a plain structure of integers, for which zero is valid.
        ..unsafe { std::mem::zeroed() }
    };
    // SAFETY: `status` is valid for writes and its length is set.
    if unsafe { GlobalMemoryStatusEx(&mut status) } == 0 {
        return Err(std::io::Error::last_os_error().into());
    }
    Ok(status.ullTotalPhys)
}

#[cfg(test)]
mod tests {
    #[test]
    fn the_machine_has_memory() {
        assert!(super::total_bytes().unwrap() > 1 << 30);
    }
}
