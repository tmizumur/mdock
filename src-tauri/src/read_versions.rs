use std::fs::{File, OpenOptions};
use std::io::{self, ErrorKind, Read, Write};
use std::path::Path;

#[cfg(unix)]
use std::os::fd::AsRawFd;
#[cfg(unix)]
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};

use tauri::AppHandle;

use crate::{config_dir, text_file::create_save_temp};

const FILE: &str = "read-versions.json";
const CORRUPT_FILE: &str = "read-versions.corrupt.json";
const MAX_VERSION_BYTES: usize = 1024 * 1024;
const MAX_STORE_BYTES: usize = 8 * 1024 * 1024;
const MAX_FILES: usize = 64;
const READ_FAILED: &str = "前回読んだ版を読み込めませんでした。";

#[derive(serde::Deserialize, serde::Serialize)]
struct Version {
    path: String,
    text: String,
    viewed_at: u64,
}

#[derive(Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "snake_case")]
enum WriteStatus {
    Stored,
    TooLarge,
    WriteFailed,
}

#[derive(Debug, serde::Serialize)]
pub(super) struct ReadVersionWrite {
    previous: Option<String>,
    status: WriteStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    notice: Option<String>,
}

#[derive(Clone, Copy)]
enum StoreProblem {
    InvalidJson,
    TooLarge,
}

impl StoreProblem {
    fn message(self) -> &'static str {
        match self {
            Self::InvalidJson => "前回読んだ版の履歴が壊れています。",
            Self::TooLarge => "前回読んだ版の履歴が上限（8 MiB）を超えています。",
        }
    }

    fn preserved(self) -> &'static str {
        match self {
            Self::InvalidJson => "元の履歴を read-versions.corrupt.json に退避しました。",
            Self::TooLarge => "元の履歴の先頭 8 MiB を read-versions.corrupt.json に退避しました。",
        }
    }
}

enum Store {
    Valid(Vec<Version>),
    Damaged(StoreProblem, Vec<u8>),
}

fn private_options() -> OpenOptions {
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    options
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    options
}

fn open_store_lock(file: &Path) -> io::Result<File> {
    // 置き換わる履歴ファイルではなく、同じ inode を使い続けるロックファイルで排他する。
    let lock = private_options()
        .write(true)
        .create(true)
        .truncate(false)
        .open(file.with_extension("lock"))?;
    if !lock.metadata()?.is_file() {
        return Err(ErrorKind::InvalidInput.into());
    }
    Ok(lock)
}

fn lock_store(file: &Path) -> io::Result<File> {
    let lock = open_store_lock(file)?;
    #[cfg(unix)]
    loop {
        // SAFETY: lock が開いている間だけ、そのファイル記述子を使う。
        if unsafe { libc::flock(lock.as_raw_fd(), libc::LOCK_EX) } == 0 {
            break;
        }
        let error = io::Error::last_os_error();
        if error.kind() != ErrorKind::Interrupted {
            return Err(error);
        }
    }
    #[cfg(not(unix))]
    lock.lock()?;
    Ok(lock)
}

fn load(file: &Path) -> io::Result<Store> {
    let reader = match private_options().open(file) {
        Ok(reader) => reader,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(Store::Valid(Vec::new())),
        Err(error) => return Err(error),
    };
    let metadata = reader.metadata()?;
    if !metadata.is_file() {
        return Err(ErrorKind::InvalidInput.into());
    }
    // 以前の版で作られた履歴も、次に開いたときに権限を絞る。
    #[cfg(unix)]
    if metadata.permissions().mode() & 0o777 != 0o600 {
        reader.set_permissions(std::fs::Permissions::from_mode(0o600))?;
    }
    let mut json = Vec::new();
    reader
        .take(MAX_STORE_BYTES as u64 + 1)
        .read_to_end(&mut json)?;
    if json.len() > MAX_STORE_BYTES {
        json.truncate(MAX_STORE_BYTES);
        return Ok(Store::Damaged(StoreProblem::TooLarge, json));
    }
    match serde_json::from_slice(&json) {
        Ok(versions) => Ok(Store::Valid(versions)),
        Err(_) => Ok(Store::Damaged(StoreProblem::InvalidJson, json)),
    }
}

fn write_private_atomic(file: &Path, bytes: &[u8]) -> io::Result<()> {
    let (mut temp, mut writer) =
        create_save_temp(file, private_options().write(true).create_new(true))?;
    writer.write_all(bytes)?;
    writer.sync_all()?;
    drop(writer);
    temp.rename_to(file)?;
    if let Some(parent) = file.parent() {
        let _ = File::open(parent).and_then(|dir| dir.sync_all());
    }
    Ok(())
}

fn save(file: &Path, versions: &[Version]) -> io::Result<()> {
    let mut json = String::from("[");
    for version in versions.iter().take(MAX_FILES) {
        let entry = serde_json::to_string(version)?;
        // 区切りと閉じ括弧を含む実際の書き出しサイズで制限する。
        if json.len() + entry.len() + 2 > MAX_STORE_BYTES {
            break;
        }
        if json.len() > 1 {
            json.push(',');
        }
        json.push_str(&entry);
    }
    json.push(']');
    write_private_atomic(file, json.as_bytes())
}

fn previous_version(file: &Path, path: &str) -> Result<Option<String>, String> {
    let read_failed = |_| READ_FAILED.to_string();
    let _lock = lock_store(file).map_err(read_failed)?;
    match load(file).map_err(read_failed)? {
        Store::Valid(versions) => Ok(versions
            .into_iter()
            .find(|version| version.path == path)
            .map(|version| version.text)),
        Store::Damaged(problem, _) => Err(problem.message().into()),
    }
}

fn remember(
    file: &Path,
    path: String,
    text: String,
    viewed_at: u64,
) -> io::Result<ReadVersionWrite> {
    let _lock = lock_store(file)?;
    let too_large = text.len() > MAX_VERSION_BYTES;
    let (mut versions, problem) = match load(file)? {
        Store::Valid(versions) => (versions, None),
        Store::Damaged(problem, bytes) => {
            if too_large {
                return Ok(ReadVersionWrite {
                    previous: None,
                    status: WriteStatus::TooLarge,
                    notice: Some(problem.message().into()),
                });
            }
            // 退避できなければ元の履歴をそのまま残す。退避先は 1 ファイル分に制限する。
            if write_private_atomic(&file.with_file_name(CORRUPT_FILE), &bytes).is_err() {
                return Ok(ReadVersionWrite {
                    previous: None,
                    status: WriteStatus::WriteFailed,
                    notice: Some(format!(
                        "{} 元の履歴を退避できませんでした。",
                        problem.message()
                    )),
                });
            }
            (Vec::new(), Some(problem))
        }
    };
    let found = versions.iter().position(|version| version.path == path);
    if too_large || found.is_some_and(|i| versions[i].viewed_at > viewed_at) {
        return Ok(ReadVersionWrite {
            previous: found.map(|i| versions.swap_remove(i).text),
            status: if too_large {
                WriteStatus::TooLarge
            } else {
                WriteStatus::Stored
            },
            notice: None,
        });
    }
    let previous = found.map(|i| versions.remove(i).text);
    versions.insert(
        0,
        Version {
            path,
            text,
            viewed_at,
        },
    );
    let saved = save(file, &versions).is_ok();
    let status = if saved {
        WriteStatus::Stored
    } else {
        WriteStatus::WriteFailed
    };
    let notice = problem.map(|problem| {
        let result = if saved {
            "履歴を作り直しました。"
        } else {
            "履歴を作り直せませんでした。"
        };
        format!("{} {} {result}", problem.message(), problem.preserved())
    });
    Ok(ReadVersionWrite {
        previous,
        status,
        notice,
    })
}

#[tauri::command]
pub(super) async fn load_read_version(
    app: AppHandle,
    path: String,
) -> Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let file = config_dir(&app).map_err(|_| READ_FAILED)?.join(FILE);
        previous_version(&file, &path)
    })
    .await
    .map_err(|_| READ_FAILED.to_string())?
}

#[tauri::command]
pub(super) async fn remember_read_version(
    app: AppHandle,
    path: String,
    text: String,
    viewed_at: u64,
) -> Result<ReadVersionWrite, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let file = config_dir(&app)?.join(FILE);
        remember(&file, path, text, viewed_at).map_err(|error| error.to_string())
    })
    .await
    .map_err(|error| error.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::text_file::tests::TempDir;
    use std::fs;

    fn stored(file: &Path) -> Vec<Version> {
        let Store::Valid(versions) = load(file).unwrap() else {
            panic!("履歴が壊れています");
        };
        versions
    }

    #[test]
    fn remembers_the_last_read_version_across_loads_and_ignores_older_writes() {
        let file = TempDir::new();
        let file = file.0.join(FILE);
        let put = |text: &str, at| {
            remember(&file, "/文書.md".into(), text.into(), at)
                .unwrap()
                .previous
        };

        assert_eq!(put("最初の版", 1), None);
        assert_eq!(put("次の版", 3).as_deref(), Some("最初の版"));
        assert_eq!(put("古い版", 2).as_deref(), Some("次の版"));
        assert_eq!(
            previous_version(&file, "/文書.md").unwrap().as_deref(),
            Some("次の版")
        );
        assert_eq!(put("", 4).as_deref(), Some("次の版"));
        assert_eq!(stored(&file)[0].text, "");
    }

    #[test]
    fn bounds_individual_versions_and_the_serialized_store() {
        let dir = TempDir::new();
        let file = dir.0.join(FILE);
        let oversized = "あ".repeat(MAX_VERSION_BYTES / 3 + 1);
        let skipped = remember(&file, "/large.md".into(), oversized.clone(), 1).unwrap();
        assert_eq!(skipped.status, WriteStatus::TooLarge);
        assert_eq!(skipped.previous, None);
        assert!(stored(&file).is_empty());

        remember(&file, "/large.md".into(), "過去の版".into(), 2).unwrap();
        let skipped = remember(&file, "/large.md".into(), oversized, 3).unwrap();
        assert_eq!(skipped.status, WriteStatus::TooLarge);
        assert_eq!(skipped.previous.as_deref(), Some("過去の版"));
        assert_eq!(stored(&file)[0].text, "過去の版");

        let entry = |i, text: String| Version {
            path: format!("/{i}.md"),
            text,
            viewed_at: 0,
        };
        let many: Vec<_> = (0..MAX_FILES + 1)
            .map(|i| entry(i, "本文".into()))
            .collect();
        save(&file, &many).unwrap();
        assert_eq!(stored(&file).len(), MAX_FILES);

        // JSON でエスケープすると UTF-8 の本文より大きくなる。
        let versions = [
            entry(2, "\u{0001}".repeat(MAX_VERSION_BYTES)),
            entry(1, "\u{0001}".repeat(MAX_VERSION_BYTES)),
        ];
        save(&file, &versions).unwrap();
        assert!(fs::metadata(&file).unwrap().len() <= MAX_STORE_BYTES as u64);
        let stored = stored(&file);
        assert_eq!(stored.len(), 1);
        assert_eq!(stored[0].path, "/2.md");
    }

    #[test]
    fn preserves_truncated_json_before_recreating_the_store() {
        let dir = TempDir::new();
        let file = dir.0.join(FILE);
        let original = br#"[{"path":"/old.md","text":"incomplete"#;
        fs::write(&file, original).unwrap();
        assert!(
            previous_version(&file, "/old.md")
                .unwrap_err()
                .contains("壊れています")
        );

        let result = remember(&file, "/new.md".into(), "新しい本文".into(), 1).unwrap();
        assert_eq!(result.status, WriteStatus::Stored);
        assert_eq!(result.previous, None);
        assert!(
            result
                .notice
                .unwrap()
                .contains("元の履歴を read-versions.corrupt.json に退避")
        );
        assert_eq!(fs::read(dir.0.join(CORRUPT_FILE)).unwrap(), original);
        assert_eq!(stored(&file)[0].text, "新しい本文");
    }

    #[test]
    fn preserves_only_the_bounded_prefix_of_an_oversized_store() {
        let dir = TempDir::new();
        let file = dir.0.join(FILE);
        let mut original = vec![b' '; MAX_STORE_BYTES + 2];
        original[0] = b'[';
        original[MAX_STORE_BYTES + 1] = b']';
        fs::write(&file, &original).unwrap();
        assert!(
            previous_version(&file, "/note.md")
                .unwrap_err()
                .contains("上限")
        );

        let result = remember(&file, "/note.md".into(), "新しい本文".into(), 1).unwrap();
        assert_eq!(result.status, WriteStatus::Stored);
        assert!(result.notice.unwrap().contains("先頭 8 MiB"));
        assert_eq!(
            fs::read(dir.0.join(CORRUPT_FILE)).unwrap(),
            original[..MAX_STORE_BYTES]
        );
        assert_eq!(stored(&file)[0].text, "新しい本文");
    }

    #[test]
    fn keeps_the_original_if_preserving_it_fails() {
        let dir = TempDir::new();
        let file = dir.0.join(FILE);
        let original = b"[broken";
        fs::write(&file, original).unwrap();
        fs::create_dir(dir.0.join(CORRUPT_FILE)).unwrap();

        let result = remember(&file, "/note.md".into(), "本文".into(), 1).unwrap();
        assert_eq!(result.status, WriteStatus::WriteFailed);
        assert!(result.notice.unwrap().contains("退避できませんでした"));
        assert_eq!(fs::read(&file).unwrap(), original);
    }

    #[cfg(unix)]
    #[test]
    fn concurrent_processes_keep_their_entries() {
        use std::path::PathBuf;
        use std::process::Command;
        use std::time::{Duration, Instant};

        const PATH: &str = "MDOCK_TEST_READ_VERSIONS_PATH";
        const WRITER: &str = "MDOCK_TEST_READ_VERSIONS_WRITER";
        if let Some(file) = std::env::var_os(PATH) {
            let file = PathBuf::from(file);
            let writer = std::env::var(WRITER).unwrap();
            let lock = open_store_lock(&file).unwrap();
            // SAFETY: このハンドルから取得した有効なファイル記述子を使う。
            assert_eq!(
                unsafe { libc::flock(lock.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) },
                -1
            );
            assert_eq!(io::Error::last_os_error().kind(), ErrorKind::WouldBlock);
            fs::write(file.with_file_name(&writer), b"").unwrap();
            let result = remember(&file, format!("/{writer}.md"), writer, 1).unwrap();
            assert_eq!(result.status, WriteStatus::Stored);
            return;
        }

        let dir = TempDir::new();
        let file = dir.0.join(FILE);
        let lock = lock_store(&file).unwrap();
        let writers = ["first", "second"];
        let children = writers.map(|writer| {
            Command::new(std::env::current_exe().unwrap())
                .args([
                    "--exact",
                    "read_versions::tests::concurrent_processes_keep_their_entries",
                ])
                .env(PATH, &file)
                .env(WRITER, writer)
                .spawn()
                .unwrap()
        });
        let start = Instant::now();
        let both_ready = loop {
            if writers.iter().all(|writer| dir.0.join(writer).is_file()) {
                break true;
            }
            if start.elapsed() >= Duration::from_secs(5) {
                break false;
            }
            std::thread::sleep(Duration::from_millis(5));
        };
        drop(lock);
        for mut child in children {
            assert!(child.wait().unwrap().success());
        }
        assert!(both_ready);
        for writer in writers {
            assert_eq!(
                previous_version(&file, &format!("/{writer}.md"))
                    .unwrap()
                    .as_deref(),
                Some(writer)
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn history_and_unique_temporary_files_are_private_from_creation() {
        let dir = TempDir::new();
        let file = dir.0.join(FILE);
        let options = || {
            let mut options = private_options();
            options.write(true).create_new(true);
            options
        };
        let (first, first_file) = create_save_temp(&file, &options()).unwrap();
        let (second, second_file) = create_save_temp(&file, &options()).unwrap();
        for temporary in [first_file, second_file] {
            assert_eq!(
                temporary.metadata().unwrap().permissions().mode() & 0o777,
                0o600
            );
        }
        assert_eq!(fs::read_dir(&dir.0).unwrap().count(), 2);
        drop((first, second));
        assert_eq!(fs::read_dir(&dir.0).unwrap().count(), 0);

        fs::write(&file, "[").unwrap();
        fs::set_permissions(&file, fs::Permissions::from_mode(0o644)).unwrap();
        assert!(previous_version(&file, "/note.md").is_err());
        assert_eq!(
            fs::metadata(&file).unwrap().permissions().mode() & 0o777,
            0o600
        );
        remember(&file, "/note.md".into(), "本文".into(), 1).unwrap();
        for name in [FILE, CORRUPT_FILE] {
            assert_eq!(
                fs::metadata(dir.0.join(name)).unwrap().permissions().mode() & 0o777,
                0o600
            );
        }
    }
}
