use std::collections::HashMap;
use std::fs;
use std::io::{self, ErrorKind};
use std::path::{Path, PathBuf};

use crate::write_atomic;

const APPROVED: &str = "exit-sessions.json";
type Sessions = HashMap<String, ApprovedSession>;

#[derive(Clone, serde::Deserialize, serde::Serialize)]
#[serde(untagged)]
enum ApprovedSession {
    Saved(String),
    Update { version: String, json: String },
}

impl ApprovedSession {
    fn for_version(self, current_version: &str) -> Option<String> {
        match self {
            Self::Saved(json) => Some(json),
            Self::Update { version, json } if version == current_version => Some(json),
            Self::Update { .. } => None,
        }
    }
}

fn read_approved(path: &Path) -> io::Result<Sessions> {
    match fs::read(path) {
        Ok(json) => {
            serde_json::from_slice(&json).map_err(|e| io::Error::new(ErrorKind::InvalidData, e))
        }
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(Sessions::new()),
        Err(e) => Err(e),
    }
}

fn approved_for_write(path: &Path) -> Result<Option<Sessions>, String> {
    match read_approved(path) {
        Ok(sessions) => Ok(Some(sessions)),
        Err(e) if e.kind() == ErrorKind::InvalidData => Ok(None),
        Err(e) => Err(e.to_string()),
    }
}

fn preserve_corrupt(path: &Path) -> io::Result<()> {
    let mut source = fs::File::open(path)?;
    let mut number = 0;
    loop {
        number += 1;
        let backup = path.with_extension(format!("corrupt-{number}.json"));
        let mut copy = match fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&backup)
        {
            Ok(file) => file,
            Err(e) if e.kind() == ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(e),
        };
        let result = io::copy(&mut source, &mut copy).and_then(|_| copy.sync_all());
        if result.is_err() {
            drop(copy);
            let _ = fs::remove_file(backup);
        }
        return result;
    }
}

fn write_sessions(path: &Path, sessions: &Sessions) -> Result<(), String> {
    write_atomic(
        path,
        &serde_json::to_string(sessions).map_err(|e| e.to_string())?,
    )
}

pub(super) fn load(dir: &Path, name: &str, version: &str) -> Result<Option<String>, String> {
    let load_window = || fs::read_to_string(dir.join(name)).ok();
    match read_approved(&dir.join(APPROVED)) {
        Ok(mut approved) => Ok(approved
            .remove(name)
            .and_then(|s| s.for_version(version))
            .or_else(load_window)),
        Err(error) => load_window().map(Some).ok_or_else(|| error.to_string()),
    }
}

pub(super) fn save(dir: &Path, name: &str, version: &str, json: &str) -> Result<(), String> {
    let path = dir.join(name);
    let approved_path = dir.join(APPROVED);
    // 共通ファイルが壊れていればそのまま保全し、個別の書き出しを続ける。
    if let Some(mut approved) = approved_for_write(&approved_path)?
        && let Some(previous) = approved.remove(name)
    {
        // 次の自動保存に失敗しても、承認済みの状態は個別のファイルから復元できる。
        if let Some(previous) = previous.for_version(version) {
            write_atomic(&path, &previous)?;
        }
        write_sessions(&approved_path, &approved)?;
    }
    write_atomic(&path, json)
}

fn scroll_path(dir: &Path, name: &str) -> PathBuf {
    dir.join(name).with_extension("scroll.json")
}

pub(super) fn load_scrolls(dir: &Path, name: &str) -> Option<String> {
    fs::read_to_string(scroll_path(dir, name)).ok()
}

pub(super) fn save_scrolls(dir: &Path, name: &str, json: &str) -> Result<(), String> {
    write_atomic(&scroll_path(dir, name), json)
}

pub(super) fn remove(dir: &Path, name: &str) -> Result<(), String> {
    let approved_path = dir.join(APPROVED);
    if let Some(mut approved) = approved_for_write(&approved_path)?
        && approved.remove(name).is_some()
    {
        write_sessions(&approved_path, &approved)?;
    }
    for path in [dir.join(name), scroll_path(dir, name)] {
        if let Err(e) = fs::remove_file(path)
            && e.kind() != ErrorKind::NotFound
        {
            return Err(e.to_string());
        }
    }
    Ok(())
}

#[derive(Default)]
pub(super) struct StagedSessions {
    path: Option<PathBuf>,
    sessions: Sessions,
}

impl StagedSessions {
    pub(super) fn contains(&self, name: &str) -> bool {
        self.sessions.contains_key(name)
    }

    pub(super) fn save(
        &mut self,
        dir: &Path,
        id: u32,
        name: String,
        json: String,
        update_version: Option<&str>,
    ) -> Result<(), String> {
        approved_for_write(&dir.join(APPROVED))?;
        let path = self.path.get_or_insert_with(|| {
            dir.join(format!("exit-sessions-{}-{id}.pending", std::process::id()))
        });
        // 更新先の版が起動するまでは、下書き入りの個別ファイルが復元元になる。
        let session = match update_version {
            Some(version) => ApprovedSession::Update {
                version: version.into(),
                json,
            },
            None => ApprovedSession::Saved(json),
        };
        let previous = self.sessions.insert(name.clone(), session);
        if let Err(error) = write_sessions(path, &self.sessions) {
            self.sessions.remove(&name);
            self.sessions
                .extend(previous.map(|session| (name, session)));
            return Err(error);
        }
        Ok(())
    }

    pub(super) fn commit(&self) -> Result<(), String> {
        let Some(path) = self.path.as_ref().filter(|_| !self.sessions.is_empty()) else {
            return Ok(());
        };
        let approved_path = path.with_file_name(APPROVED);
        match approved_for_write(&approved_path)? {
            Some(mut approved) if !approved.is_empty() => {
                approved.extend(self.sessions.clone());
                write_sessions(path, &approved)?;
            }
            None => preserve_corrupt(&approved_path).map_err(|e| e.to_string())?,
            _ => {}
        }
        // 一度の置き換えで、全ウインドウの結果が次回の復元対象になる。
        fs::rename(path, approved_path).map_err(|e| e.to_string())
    }
}

impl Drop for StagedSessions {
    fn drop(&mut self) {
        if let Some(path) = &self.path {
            let _ = fs::remove_file(path);
            let _ = fs::remove_file(path.with_extension("json.tmp"));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::text_file::tests::TempDir;

    #[test]
    fn scroll_saves_are_per_window_and_keep_the_draft_file() {
        let dir = TempDir::new();
        let main = "session.json";
        let second = "session-second.json";
        save(&dir.0, main, "0.1.0", "draft").unwrap();
        save_scrolls(&dir.0, main, "10").unwrap();
        save_scrolls(&dir.0, second, "20").unwrap();
        save_scrolls(&dir.0, main, "30").unwrap();

        assert_eq!(fs::read_to_string(dir.0.join(main)).unwrap(), "draft");
        assert_eq!(load_scrolls(&dir.0, main).as_deref(), Some("30"));
        assert_eq!(load_scrolls(&dir.0, second).as_deref(), Some("20"));

        remove(&dir.0, main).unwrap();
        assert!(!dir.0.join(main).exists());
        assert_eq!(load_scrolls(&dir.0, main), None);
        assert_eq!(load_scrolls(&dir.0, second).as_deref(), Some("20"));
    }

    #[test]
    fn corrupt_common_session_does_not_stop_window_autosaves() {
        let dir = TempDir::new();
        let approved = dir.0.join(APPROVED);
        for corrupt in [b"{".as_slice(), b"\xff".as_slice()] {
            fs::write(&approved, corrupt).unwrap();
            save(&dir.0, "session.json", "0.1.0", "first draft").unwrap();
            save(&dir.0, "session-second.json", "0.1.0", "second draft").unwrap();
            assert_eq!(
                load(&dir.0, "session.json", "0.1.0").unwrap().as_deref(),
                Some("first draft")
            );
            assert_eq!(
                load(&dir.0, "session-second.json", "0.1.0")
                    .unwrap()
                    .as_deref(),
                Some("second draft")
            );
            assert_eq!(fs::read(&approved).unwrap(), corrupt);
        }
    }

    #[test]
    fn replacing_a_corrupt_common_session_preserves_both_backups() {
        let dir = TempDir::new();
        let approved = dir.0.join(APPROVED);
        let backup = approved.with_extension("corrupt-1.json");
        fs::write(&approved, "{broken").unwrap();
        fs::write(&backup, "older broken session").unwrap();
        let mut staged = StagedSessions::default();
        staged
            .save(&dir.0, 1, "session.json".into(), "confirmed".into(), None)
            .unwrap();
        staged.commit().unwrap();
        assert_eq!(
            load(&dir.0, "session.json", "0.1.0").unwrap().as_deref(),
            Some("confirmed")
        );
        assert_eq!(fs::read_to_string(&backup).unwrap(), "older broken session");
        assert_eq!(
            fs::read_to_string(approved.with_extension("corrupt-2.json")).unwrap(),
            "{broken"
        );
    }
}
