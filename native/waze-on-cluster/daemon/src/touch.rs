// SPDX-License-Identifier: GPL-3.0-or-later
use std::fs;
use std::io::{ErrorKind, Read};
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};

use crate::files::{chown_id, uid_of, unit_props};
use crate::json::Json;
use crate::sha256::sha256_hex;
use crate::sys::{env, is_js_space, join, mkdir_one, write_whole};

const FACTORY_SIZE: usize = 3484912;
const FACTORY_SHA256: &str = "ddb33e33161387c6479c391684b3d019b0de54ecfcee8d6877eca94aa62f3e50";

fn runtime(name: &str) -> String {
    join(&env("WOC_PRELOAD_DIR", "/run/woc-preload"), name)
}

fn policy() -> String {
    join(&env("WOC_STATE_DIR", "/var/opt/waze-on-cluster"), "carplay-touch")
}

fn enabled() -> bool {
    match fs::read(policy()) {
        Ok(bytes) => bytes == b"on\n",
        Err(err) => err.kind() == ErrorKind::NotFound,
    }
}

fn valid_run(run: &str) -> bool {
    run.len() == 32
        && run.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        && run.bytes().any(|b| b != b'0')
}

// Read the same GNU note the preload sees in the mapped ELF image.
fn gnu_build_id(elf: &[u8]) -> Option<&[u8]> {
    if !elf.starts_with(b"\x7fELF\x02\x01") {
        return None;
    }

    let start = usize::try_from(u64::from_le_bytes(elf.get(32..40)?.try_into().ok()?)).ok()?;
    let size = usize::from(u16::from_le_bytes(elf.get(54..56)?.try_into().ok()?));
    let count = usize::from(u16::from_le_bytes(elf.get(56..58)?.try_into().ok()?));

    if size < 56 {
        return None;
    }

    let headers = elf.get(start..)?.get(..size.checked_mul(count)?)?;

    for header in headers.chunks_exact(size) {
        if u32::from_le_bytes(header[..4].try_into().ok()?) != 4 {
            continue;
        }

        let offset = usize::try_from(u64::from_le_bytes(header[8..16].try_into().ok()?)).ok()?;
        let length = usize::try_from(u64::from_le_bytes(header[32..40].try_into().ok()?)).ok()?;
        let mut notes = elf.get(offset..)?.get(..length)?;

        while let Some(note) = notes.get(..12) {
            let name_len = u32::from_le_bytes(note[..4].try_into().ok()?) as usize;
            let desc_len = u32::from_le_bytes(note[4..8].try_into().ok()?) as usize;
            let kind = u32::from_le_bytes(note[8..12].try_into().ok()?);
            let payload = notes.get(12..)?;
            let description = payload.get(name_len.checked_add(3)? & !3..)?;

            if kind == 3 && payload.get(..name_len) == Some(b"GNU\0") && (1..=64).contains(&desc_len) {
                return description.get(..desc_len);
            }

            notes = description.get(desc_len.checked_add(3)? & !3..)?;
        }
    }

    None
}

fn verified_build_id() -> Option<String> {
    let path = env("WOC_CARPLAY", "/usr/bin/carplay");
    let file = fs::File::open(path).ok()?;
    let metadata = file.metadata().ok()?;
    let mut bytes = Vec::new();

    if !metadata.is_file() || metadata.len() != FACTORY_SIZE as u64 {
        return None;
    }

    file.take(FACTORY_SIZE as u64 + 1).read_to_end(&mut bytes).ok()?;

    if bytes.len() != FACTORY_SIZE || sha256_hex(&bytes) != FACTORY_SHA256 {
        return None;
    }

    Some(gnu_build_id(&bytes)?.iter().map(|byte| format!("{byte:02x}")).collect())
}

pub fn supported() -> bool {
    verified_build_id().is_some()
}

fn prepare() -> Result<(), String> {
    let dir = env("WOC_PRELOAD_DIR", "/run/woc-preload");
    let launch = runtime("carplay-touch.env");
    let result = runtime("carplay-touch.result");

    mkdir_one(&dir, 0o755).map_err(|e| e.message)?;
    let dir_st = fs::symlink_metadata(&dir).map_err(|e| e.to_string())?;

    if !dir_st.is_dir() || dir_st.uid() != unsafe { libc::getuid() } || dir_st.mode() & 0o022 != 0 {
        return Err("unsafe CarPlay preload directory".into());
    }

    for path in [&launch, &result] {
        match fs::remove_file(path) {
            Ok(()) => {}
            Err(err) if err.kind() == ErrorKind::NotFound => {}
            Err(err) => return Err(format!("cannot clear {path}: {err}")),
        }
    }

    if !enabled() || fs::symlink_metadata(runtime("carplay-touch.failed")).is_ok() {
        return Ok(());
    }

    let Some(build_id) = verified_build_id() else {
        return Ok(());
    };

    if !valid_run(&env("INVOCATION_ID", "")) {
        return Err("CarPlay has no systemd invocation ID".into());
    }

    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let dir_of_exe = exe.parent().ok_or("recovery tool has no containing directory")?;
    let default_lib = dir_of_exe.join("libwocpatch.so");
    let lib = env("WOC_PRELOAD_LIB", &default_lib.to_string_lossy());

    if !fs::metadata(&lib).is_ok_and(|m| m.is_file()) || lib.chars().any(is_js_space) {
        return Err("CarPlay preload library unavailable".into());
    }

    let systemctl = env("WOC_SYSTEMCTL", "systemctl");
    let (pre, user) = unit_props(&systemctl, "carplay.service").ok_or("cannot read CarPlay unit properties")?;
    let passwd = env("WOC_PASSWD", "/etc/passwd");
    let (uid, gid) = user.and_then(|user| uid_of(&passwd, &user)).ok_or("cannot identify the CarPlay user")?;
    let (uid, gid) = (chown_id(uid, "uid")?, chown_id(gid, "gid")?);

    let status = fs::OpenOptions::new().write(true).create_new(true).mode(0o644).open(&result).map_err(|e| e.to_string())?;

    std::os::unix::fs::fchown(&status, Some(uid), Some(gid)).map_err(|e| e.to_string())?;

    let mut pre: Vec<&str> = pre.split(|c: char| c == ':' || is_js_space(c)).filter(|x| !x.is_empty() && *x != lib).collect();
    pre.push(&lib);
    let text = format!("LD_PRELOAD={}\nWOC_TOUCH_RESULT={}\nWOC_TOUCH_BUILD_ID={}\n", pre.join(" "), result, build_id);

    write_whole(&launch, text.as_bytes(), 0o644, false).map_err(|e| e.message)
}

pub fn start() {
    if let Err(why) = prepare() {
        eprintln!("CarPlay multitouch setup: {why}");
    }
}

// systemd runs this before OnFailure or another CarPlay start. Suspend the
// feature before the recovery watcher starts CarPlay with factory touch.
pub fn stop() {
    let reason = env("SERVICE_RESULT", "");
    let run = env("INVOCATION_ID", "");

    if reason.is_empty() || reason == "success" || !valid_run(&run) {
        return;
    }

    let Ok(file) = fs::OpenOptions::new().read(true).custom_flags(libc::O_NOFOLLOW).open(runtime("carplay-touch.result")) else {
        return;
    };
    let mut text = String::new();

    if !file.metadata().is_ok_and(|m| m.is_file() && m.len() <= 256) || file.take(257).read_to_string(&mut text).is_err() {
        return;
    }

    let Some(status) = Json::parse(&text) else {
        return;
    };

    if !status.get("run").str_is(&run)
        || !["applying", "starting", "active", "descriptor-refused"].iter().any(|state| status.get("state").str_is(state))
    {
        return;
    }

    if let Err(err) = write_whole(&runtime("carplay-touch.failed"), run.as_bytes(), 0o644, false) {
        eprintln!("CarPlay multitouch recovery receipt: {}", err.message);
    }

    if enabled() {
        if let Err(err) = write_whole(&policy(), b"suspended\n", 0o644, true) {
            eprintln!("CarPlay multitouch suspension: {}", err.message);
        }
    }
}

pub(crate) fn failed_run(run: &str) -> bool {
    valid_run(run) && fs::read(runtime("carplay-touch.failed")).is_ok_and(|bytes| bytes == run.as_bytes())
}
