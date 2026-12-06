//! フォルダの監視。外部（AI・ほかのエディタ・git など）での変更を、なるべく早く画面に知らせる。
//!
//! notify の生のイベントを自前でまとめる（notify-debouncer-mini は使わない）。理由:
//! - debouncer-mini は「取りこぼしたので全体を読み直して」（FSEvents の MustScanSubDirs）を
//!   パスが無いイベントとして捨ててしまい、大量の変更（git checkout など）で反映されないことがあった
//! - 監視のエラー（フォルダが一旦消えた等）で止まったまま戻らなかった
//! - 実体のパス（/private/var/...）で届くので、開いたときのパス（/var/...）と結び付かなかった

use crate::text_file::is_save_temp;
use notify::event::ModifyKind;
use notify::{Event, EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use std::collections::{BTreeMap, BTreeSet, HashSet};
use std::fs;
use std::io;
#[cfg(unix)]
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::sync::mpsc::{Receiver, RecvTimeoutError, Sender, channel};
use std::time::{Duration, Instant, SystemTime};

/// まとめて知らせる変更
#[derive(Debug, Default, Clone)]
pub struct Batch {
    /// 変更のあったパス（開いたときのパスの形に直したもの）
    pub paths: Vec<PathBuf>,
    /// 取りこぼした可能性がある（全体を読み直してほしい）
    pub rescan: bool,
}

/// まとめ方。最後の変更から quiet 待つか、最初の変更から max 経ったら知らせる。
#[derive(Clone, Copy, Debug)]
pub struct Timing {
    pub quiet: Duration,
    pub max: Duration,
    /// フォルダが消えていないかなどを確かめる間隔
    pub health: Duration,
}

impl Default for Timing {
    fn default() -> Self {
        Timing {
            quiet: Duration::from_millis(40),
            max: Duration::from_millis(100),
            health: Duration::from_millis(1000),
        }
    }
}

/// 一度に知らせるパスの上限。これを超えたら「全体を読み直して」にする。
const MAX_PATHS: usize = 3000;

#[derive(Clone, Copy, PartialEq, Eq)]
enum Scope {
    Folder,
    Files,
}

enum Msg {
    Fs(Scope, u64, notify::Result<Event>),
    Files(Vec<PathBuf>),
    Stop,
}

/// 監視の本体。drop すると止まる。
pub struct FolderWatch {
    tx: Sender<Msg>,
}

impl Drop for FolderWatch {
    fn drop(&mut self) {
        let _ = self.tx.send(Msg::Stop);
    }
}

impl FolderWatch {
    /// 監視を始める。root（開いたフォルダ）は再帰的に、extra（上にある .git など）も再帰的に、
    /// files は「その親フォルダ」を再帰せずに監視する（フォルダの外で開いたファイルのため）。
    /// 最初の登録に失敗しても、監視を持ち続けて再接続する。
    pub fn start<F>(
        root: Option<PathBuf>,
        extra: Vec<PathBuf>,
        files: Vec<PathBuf>,
        timing: Timing,
        sink: F,
    ) -> Result<(FolderWatch, Option<String>), String>
    where
        F: Fn(Batch) + Send + 'static,
    {
        let (tx, rx) = channel();
        let mut inner = Inner {
            root,
            extra,
            file_dirs: BTreeSet::new(),
            folder_stream: WatchStream::default(),
            file_stream: WatchStream::default(),
            tx: tx.clone(),
        };
        inner.file_dirs = inner.dirs_for(&files);
        let targets = inner.folder_targets();
        let parent_ignores = inner.parent_ignores(&targets);
        let folder = inner.refresh_folder(targets);
        let files = inner.refresh_files();
        let error = if inner.root.is_some() { folder } else { files }
            .err()
            .map(|e| e.to_string());
        std::thread::Builder::new()
            .name("mdock-watch".into())
            .spawn(move || inner.run(rx, timing, parent_ignores, sink))
            .map_err(|e| e.to_string())?;
        Ok((FolderWatch { tx }, error))
    }

    /// 開いているファイルの一覧を伝える（フォルダの外にあるものも監視するため）
    pub fn set_files(&self, files: Vec<PathBuf>) {
        let _ = self.tx.send(Msg::Files(files));
    }
}

struct Inner {
    root: Option<PathBuf>,
    extra: Vec<PathBuf>,
    /// フォルダの外で開いているファイルの親フォルダ（再帰しない）
    file_dirs: BTreeSet<PathBuf>,
    // 外部ファイルの一覧が変わっても、開いているフォルダの FSEvents ストリームは止めない。
    folder_stream: WatchStream,
    file_stream: WatchStream,
    tx: Sender<Msg>,
}

#[derive(PartialEq, Eq)]
struct DirectoryIdentity {
    path: PathBuf,
    #[cfg(unix)]
    device: u64,
    #[cfg(unix)]
    inode: u64,
    #[cfg(not(unix))]
    created: Option<std::time::SystemTime>,
}

fn directory_identity(path: &Path) -> io::Result<Option<DirectoryIdentity>> {
    let meta = match fs::metadata(path) {
        Ok(meta) if meta.is_dir() => meta,
        Ok(_) => return Err(io::ErrorKind::NotADirectory.into()),
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e),
    };
    Ok(Some(DirectoryIdentity {
        path: fs::canonicalize(path)?,
        #[cfg(unix)]
        device: meta.dev(),
        #[cfg(unix)]
        inode: meta.ino(),
        #[cfg(not(unix))]
        created: meta.created().ok(),
    }))
}

type WatchTargets = BTreeMap<PathBuf, DirectoryIdentity>;

fn existing_directories<'a>(dirs: impl IntoIterator<Item = &'a PathBuf>) -> WatchTargets {
    dirs.into_iter()
        .filter_map(|dir| {
            directory_identity(dir)
                .ok()
                .flatten()
                .map(|id| (dir.clone(), id))
        })
        .collect()
}

#[derive(Debug, PartialEq, Eq)]
struct IgnoreStamp {
    modified: Option<SystemTime>,
    size: u64,
    #[cfg(unix)]
    changed: (i64, i64),
    #[cfg(unix)]
    inode: u64,
}

fn parent_ignore_stamps(root: &Path) -> Vec<Option<IgnoreStamp>> {
    root.ancestors()
        .skip(1)
        .flat_map(|parent| [parent.join(".gitignore"), parent.join(".ignore")])
        .map(|path| {
            let meta = fs::metadata(path).ok()?;
            meta.is_file().then(|| IgnoreStamp {
                modified: meta.modified().ok(),
                size: meta.len(),
                #[cfg(unix)]
                changed: (meta.ctime(), meta.ctime_nsec()),
                #[cfg(unix)]
                inode: meta.ino(),
            })
        })
        .collect()
}

#[derive(Default)]
struct WatchStream {
    watcher: Option<RecommendedWatcher>,
    targets: WatchTargets,
    /// (実体のパス, 開いたときのパス)。長いものから順に当てる
    aliases: Vec<(PathBuf, PathBuf)>,
    generation: u64,
}

impl WatchStream {
    fn refresh(
        &mut self,
        targets: WatchTargets,
        mode: RecursiveMode,
        scope: Scope,
        tx: &Sender<Msg>,
    ) -> notify::Result<bool> {
        if self.watcher.is_some() && self.targets == targets {
            return Ok(false);
        }
        self.watcher = None;
        self.targets = targets;
        self.aliases = self
            .targets
            .iter()
            .filter(|(given, id)| **given != id.path)
            .map(|(given, id)| (id.path.clone(), given.clone()))
            .collect();
        self.aliases
            .sort_by_key(|a| std::cmp::Reverse(a.0.as_os_str().len()));
        self.generation += 1;
        let generation = self.generation;
        let tx = tx.clone();
        let mut watcher = notify::recommended_watcher(move |res| {
            let _ = tx.send(Msg::Fs(scope, generation, res));
        })?;
        let mut paths = watcher.paths_mut();
        for dir in self.targets.keys() {
            paths.add(dir, mode)?;
        }
        paths.commit()?;
        self.watcher = Some(watcher);
        Ok(true)
    }
}

fn real(p: &Path) -> PathBuf {
    fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf())
}

/// 実体のパスを、開いたときのパスの形に直す（/private/var/x → /var/x、シンボリックリンクのフォルダ）
pub fn map_path(aliases: &[(PathBuf, PathBuf)], p: &Path) -> PathBuf {
    for (real, given) in aliases {
        if let Ok(rest) = p.strip_prefix(real) {
            return if rest.as_os_str().is_empty() {
                given.clone()
            } else {
                given.join(rest)
            };
        }
    }
    p.to_path_buf()
}

impl Inner {
    /// フォルダの外にあるファイルの、親フォルダの一覧
    fn dirs_for(&self, files: &[PathBuf]) -> BTreeSet<PathBuf> {
        let root_real = self.root.as_deref().map(real);
        files
            .iter()
            .filter_map(|f| f.parent().map(Path::to_path_buf))
            .filter(|d| match (&self.root, &root_real) {
                (Some(r), Some(rr)) => !d.starts_with(r) && !real(d).starts_with(rr),
                _ => true,
            })
            .collect()
    }

    fn folder_targets(&self) -> WatchTargets {
        existing_directories(self.root.iter().chain(&self.extra))
    }

    fn refresh_folder(&mut self, targets: WatchTargets) -> notify::Result<bool> {
        self.folder_stream
            .refresh(targets, RecursiveMode::Recursive, Scope::Folder, &self.tx)
    }

    fn refresh_files(&mut self) -> notify::Result<bool> {
        self.file_stream.refresh(
            existing_directories(&self.file_dirs),
            RecursiveMode::NonRecursive,
            Scope::Files,
            &self.tx,
        )
    }

    // 検索は実体のパスの親にある除外ルールも読む。親全体を FSEvents に登録せず、対象ファイルだけ確認する。
    fn parent_ignores(&self, targets: &WatchTargets) -> Vec<Option<IgnoreStamp>> {
        self.root
            .as_ref()
            .and_then(|root| targets.get(root))
            .map_or_else(Vec::new, |root| parent_ignore_stamps(&root.path))
    }

    fn run<F: Fn(Batch)>(
        mut self,
        rx: Receiver<Msg>,
        timing: Timing,
        mut parent_ignores: Vec<Option<IgnoreStamp>>,
        sink: F,
    ) {
        let mut pending: HashSet<PathBuf> = HashSet::new();
        let mut rescan = false;
        // まだ知らせていない変更の、最初と最後の時刻
        let mut first: Option<Instant> = None;
        let mut last = Instant::now();
        let mut next_health = Instant::now() + timing.health;
        loop {
            let now = Instant::now();
            let deadline = match first {
                Some(f) => (last + timing.quiet).min(f + timing.max).min(next_health),
                None => next_health,
            };
            let msg = rx.recv_timeout(deadline.saturating_duration_since(now));
            let touched = |first: &mut Option<Instant>, last: &mut Instant| {
                let t = Instant::now();
                first.get_or_insert(t);
                *last = t;
            };
            match msg {
                Ok(Msg::Fs(scope, generation, result)) => {
                    let stream = match scope {
                        Scope::Folder => &mut self.folder_stream,
                        Scope::Files => &mut self.file_stream,
                    };
                    if generation != stream.generation || stream.watcher.is_none() {
                        continue;
                    }
                    if let Ok(mut ev) = result {
                        let root_moved = scope == Scope::Folder
                            && matches!(
                                ev.kind,
                                EventKind::Remove(_) | EventKind::Modify(ModifyKind::Name(_))
                            )
                            && self.root.as_ref().is_some_and(|root| {
                                ev.paths
                                    .iter()
                                    .any(|p| map_path(&stream.aliases, p) == *root)
                            });
                        let needs_rescan = ev.need_rescan() || root_moved;
                        rescan |= needs_rescan;
                        ev.paths
                            .retain(|path| !path.file_name().is_some_and(is_save_temp));
                        if needs_rescan || !ev.paths.is_empty() {
                            for p in ev.paths {
                                if pending.len() >= MAX_PATHS {
                                    rescan = true;
                                    break;
                                }
                                pending.insert(map_path(&stream.aliases, &p));
                            }
                            touched(&mut first, &mut last);
                        }
                        if root_moved {
                            stream.watcher = None;
                            next_health = Instant::now();
                        }
                    } else {
                        // 再接続し、監視が切れていた間の変更を拾い直す。
                        stream.watcher = None;
                        rescan = true;
                        touched(&mut first, &mut last);
                        next_health = Instant::now();
                    }
                }
                Ok(Msg::Files(files)) => {
                    let next = self.dirs_for(&files);
                    if next != self.file_dirs {
                        self.file_dirs = next;
                        let restarted = self.refresh_files();
                        // 外部ファイル用のストリームの再登録中に来た変更を拾い直す。
                        if !matches!(restarted, Ok(false)) && !self.file_dirs.is_empty() {
                            pending.extend(self.file_dirs.iter().cloned());
                            touched(&mut first, &mut last);
                        }
                    }
                }
                Ok(Msg::Stop) | Err(RecvTimeoutError::Disconnected) => return,
                Err(RecvTimeoutError::Timeout) => {}
            }

            let now = Instant::now();
            if let Some(f) = first
                && (now >= last + timing.quiet || now >= f + timing.max)
            {
                rescan |= pending.len() >= MAX_PATHS;
                let mut paths: Vec<PathBuf> = pending.drain().collect();
                paths.sort();
                if rescan {
                    paths.clear();
                }
                sink(Batch { paths, rescan });
                rescan = false;
                first = None;
            }

            if now >= next_health {
                next_health = now + timing.health;
                // 確認の間に同じパスへ別のフォルダが来た場合も検出する。
                let targets = self.folder_targets();
                let rules = self.parent_ignores(&targets);
                if rules != parent_ignores {
                    parent_ignores = rules;
                    pending.extend(self.root.iter().cloned());
                    touched(&mut first, &mut last);
                }
                let folder_connected = self.folder_stream.watcher.is_some();
                let files_connected = self.file_stream.watcher.is_some();
                let folder = self.refresh_folder(targets);
                let files = self.refresh_files();
                if matches!(folder, Ok(true)) || (folder_connected && folder.is_err()) {
                    rescan = true;
                    touched(&mut first, &mut last);
                }
                if (matches!(files, Ok(true)) || (files_connected && files.is_err()))
                    && !self.file_dirs.is_empty()
                {
                    pending.extend(self.file_dirs.iter().cloned());
                    touched(&mut first, &mut last);
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc::Receiver;

    /// 一時フォルダ（/var/folders/... は /private/var/... へのシンボリックリンク）
    struct Tmp(PathBuf);
    impl Tmp {
        fn new(name: &str) -> Tmp {
            let p = std::env::temp_dir().join(format!(
                "mdock-watch-{name}-{}-{}",
                std::process::id(),
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .unwrap()
                    .as_nanos()
            ));
            fs::create_dir_all(&p).unwrap();
            Tmp(p)
        }
    }
    impl Drop for Tmp {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn start(root: Option<&Path>, files: Vec<PathBuf>) -> (FolderWatch, Receiver<Batch>) {
        let (tx, rx) = channel();
        let (w, error) = FolderWatch::start(
            root.map(Path::to_path_buf),
            vec![],
            files,
            Timing::default(),
            move |b| {
                let _ = tx.send(b);
            },
        )
        .unwrap();
        assert!(error.is_none(), "{}", error.unwrap_or_default());
        // FSEvents が動き出すまで少し待ち、始まる前のイベントを捨てる
        std::thread::sleep(Duration::from_millis(300));
        while rx.try_recv().is_ok() {}
        (w, rx)
    }

    /// want がすべて届く（または rescan が届く）まで待つ。かかった時間を返す
    fn wait_for(rx: &Receiver<Batch>, want: &[&Path], timeout: Duration) -> Duration {
        let t0 = Instant::now();
        let mut rest: Vec<PathBuf> = want.iter().map(|p| p.to_path_buf()).collect();
        while !rest.is_empty() {
            let left = timeout
                .checked_sub(t0.elapsed())
                .unwrap_or_else(|| panic!("届かなかった: {rest:?}"));
            let b = rx
                .recv_timeout(left)
                .unwrap_or_else(|_| panic!("届かなかった: {rest:?}"));
            if b.rescan {
                return t0.elapsed();
            }
            rest.retain(|p| !b.paths.contains(p));
        }
        t0.elapsed()
    }

    const LIMIT: Duration = Duration::from_secs(3);
    /// 目標（変更から画面まで 200ms 以内）のうち、監視側で使ってよい時間
    const FAST: Duration = Duration::from_millis(400);

    fn wait_for_batch(rx: &Receiver<Batch>, matches: impl Fn(&Batch) -> bool) {
        let deadline = Instant::now() + LIMIT;
        loop {
            let batch = rx
                .recv_timeout(deadline.saturating_duration_since(Instant::now()))
                .expect("読み直しの通知が届かなかった");
            if matches(&batch) {
                return;
            }
        }
    }

    #[test]
    fn save_notifies_target_without_temporary_paths() {
        let tmp = Tmp::new("save");
        let path = tmp.0.join("note.md");
        fs::write(&path, "original").unwrap();
        let (_watch, rx) = start(Some(&tmp.0), vec![]);

        crate::text_file::write(&path, "saved", None, false, None).unwrap();

        let deadline = Instant::now() + LIMIT;
        let mut saw_target = false;
        while let Ok(batch) = rx.recv_timeout(deadline.saturating_duration_since(Instant::now())) {
            assert!(
                !batch
                    .paths
                    .iter()
                    .any(|p| p.file_name().is_some_and(is_save_temp))
            );
            saw_target |= batch.paths.contains(&path);
            if Instant::now() >= deadline {
                break;
            }
        }
        assert!(saw_target);
    }

    #[test]
    fn maps_real_paths_back() {
        let aliases = vec![(PathBuf::from("/private/var/x"), PathBuf::from("/var/x"))];
        assert_eq!(
            map_path(&aliases, Path::new("/private/var/x/a/b.md")),
            PathBuf::from("/var/x/a/b.md")
        );
        assert_eq!(
            map_path(&aliases, Path::new("/private/var/x")),
            PathBuf::from("/var/x")
        );
        assert_eq!(
            map_path(&aliases, Path::new("/other/c.md")),
            PathBuf::from("/other/c.md")
        );
    }

    #[test]
    fn root_identity_changes_when_the_path_is_reused() {
        let parent = Tmp::new("identity");
        let root = parent.0.join("docs");
        let away = parent.0.join("away");
        fs::create_dir(&root).unwrap();
        let original = directory_identity(&root).unwrap();

        fs::rename(&root, &away).unwrap();
        assert!(directory_identity(&root).unwrap().is_none());
        fs::create_dir(&root).unwrap();
        let replacement = directory_identity(&root).unwrap();
        assert!(replacement.is_some() && replacement != original);
    }

    #[test]
    fn retries_a_failed_registration_for_the_same_directories() {
        let tmp = Tmp::new("failed-registration");
        let path = tmp.0.join("outside");
        fs::create_dir(&path).unwrap();
        let targets = existing_directories([&path]);
        let retry = existing_directories([&path]);
        fs::remove_dir(&path).unwrap();

        let (tx, _rx) = channel();
        let mut stream = WatchStream::default();
        assert!(
            stream
                .refresh(targets, RecursiveMode::NonRecursive, Scope::Files, &tx)
                .is_err()
        );
        assert!(stream.watcher.is_none());
        let generation = stream.generation;
        assert!(
            stream
                .refresh(retry, RecursiveMode::NonRecursive, Scope::Files, &tx)
                .is_err()
        );
        assert!(stream.generation > generation);
    }

    #[test]
    fn parent_ignore_changes_notify_the_open_root() {
        let parent = Tmp::new("parent-ignores");
        let repo = parent.0.join("repo");
        let root = repo.join("docs");
        fs::create_dir_all(&root).unwrap();
        let (tx, rx) = channel();
        // 親の除外ファイルは FSEvents を使わずに確認する。
        let (_watch, _) = FolderWatch::start(
            Some(root.clone()),
            vec![],
            vec![],
            Timing {
                health: Duration::from_millis(30),
                ..Timing::default()
            },
            move |b| {
                let _ = tx.send(b);
            },
        )
        .unwrap();

        for rule in [repo.join(".gitignore"), parent.0.join(".ignore")] {
            fs::write(&rule, "note.md\n").unwrap();
            wait_for_batch(&rx, |b| b.paths.contains(&root));
            fs::write(&rule, "memo.md\n").unwrap();
            wait_for_batch(&rx, |b| b.paths.contains(&root));
            fs::remove_file(rule).unwrap();
            wait_for_batch(&rx, |b| b.paths.contains(&root));
        }
    }

    #[test]
    fn file_changes_arrive_quickly_with_given_paths() {
        let tmp = Tmp::new("files");
        let root = &tmp.0;
        let f = root.join("a.md");
        fs::write(&f, "1").unwrap();
        let (_w, rx) = start(Some(root), vec![]);

        // 追記（echo >>）
        let t = Instant::now();
        use std::io::Write;
        fs::OpenOptions::new()
            .append(true)
            .open(&f)
            .unwrap()
            .write_all(b"2")
            .unwrap();
        let d = wait_for(&rx, &[&f], LIMIT);
        eprintln!("追記: {d:?}");
        assert!(
            d < FAST,
            "追記の通知が遅い: {d:?} (送ってから {:?})",
            t.elapsed()
        );

        // 普通の上書き
        fs::write(&f, "3").unwrap();
        let d = wait_for(&rx, &[&f], LIMIT);
        eprintln!("上書き: {d:?}");
        assert!(d < FAST);

        // atomic write（一時ファイルに書いて rename。VS Code・Claude Code など）
        let tmpf = root.join(".a.md.tmp123");
        fs::write(&tmpf, "4").unwrap();
        fs::rename(&tmpf, &f).unwrap();
        let d = wait_for(&rx, &[&f], LIMIT);
        eprintln!("atomic write: {d:?}");
        assert!(d < FAST);

        // 削除してすぐ同名で作り直す
        fs::remove_file(&f).unwrap();
        fs::write(&f, "5").unwrap();
        wait_for(&rx, &[&f], LIMIT);

        // 名前の変更（両方のパスが届く）
        let g = root.join("b.md");
        fs::rename(&f, &g).unwrap();
        wait_for(&rx, &[&f, &g], LIMIT);
    }

    #[test]
    fn folders_deep_paths_and_bulk_changes() {
        let tmp = Tmp::new("dirs");
        let root = &tmp.0;
        let (_w, rx) = start(Some(root), vec![]);

        // 深い階層
        let deep = root.join("a/b/c/d/e/f/g");
        fs::create_dir_all(&deep).unwrap();
        let df = deep.join("deep.md");
        fs::write(&df, "x").unwrap();
        wait_for(&rx, &[&df], LIMIT);

        // フォルダごとの移動（フォルダのパスだけが届くことがある → 画面側は上のフォルダの変更として扱う）
        let moved = root.join("moved");
        fs::rename(root.join("a"), &moved).unwrap();
        wait_for(&rx, &[&root.join("a"), &moved], LIMIT);

        // フォルダごとの削除
        fs::remove_dir_all(&moved).unwrap();
        wait_for(&rx, &[&moved], LIMIT);

        // 大量のファイルを一度に（git checkout のような変更）
        let bulk = root.join("bulk");
        fs::create_dir(&bulk).unwrap();
        let files: Vec<PathBuf> = (0..500).map(|i| bulk.join(format!("f{i}.md"))).collect();
        for f in &files {
            fs::write(f, "x").unwrap();
        }
        let refs: Vec<&Path> = files.iter().map(PathBuf::as_path).collect();
        wait_for(&rx, &refs, LIMIT);
    }

    #[test]
    fn files_outside_root_are_watched() {
        let tmp = Tmp::new("root");
        let other = Tmp::new("outside");
        let f = other.0.join("note.md");
        fs::write(&f, "1").unwrap();
        let (w, rx) = start(Some(&tmp.0), vec![]);
        w.set_files(vec![f.clone()]);
        // 再登録中の変更に備え、外部ファイルの親だけを確認し直す。
        wait_for_batch(&rx, |b| b.paths.contains(&other.0));
        fs::write(&f, "2").unwrap();
        assert!(wait_for(&rx, &[&f], LIMIT) < FAST);
        w.set_files(vec![]);
        let inside = tmp.0.join("inside.md");
        fs::write(&inside, "開いたフォルダの変更").unwrap();
        wait_for_batch(&rx, |b| b.paths.contains(&inside));

        // フォルダを開いていなくても、開いたファイルは監視する
        let (_w2, rx2) = start(None, vec![f.clone()]);
        fs::write(&f, "3").unwrap();
        wait_for(&rx2, &[&f], LIMIT);
    }

    #[test]
    fn recovers_when_root_disappears_and_returns() {
        let parent = Tmp::new("recover");
        let root = parent.0.join("docs");
        fs::create_dir(&root).unwrap();
        let (_w, rx) = start(Some(&root), vec![]);
        // フォルダを一旦どかして、戻す
        let away = parent.0.join("away");
        fs::rename(&root, &away).unwrap();
        wait_for_batch(&rx, |b| b.rescan);
        fs::rename(&away, &root).unwrap();
        // 戻ったあと（再接続のあと）の変更も届く
        wait_for_batch(&rx, |b| b.rescan);
        let f = root.join("after.md");
        fs::write(&f, "x").unwrap();
        wait_for_batch(&rx, |b| b.paths.contains(&f));
    }

    #[test]
    fn reconnects_when_a_different_folder_replaces_the_root() {
        let parent = Tmp::new("replacement");
        let root = parent.0.join("docs");
        let replacement = parent.0.join("replacement");
        fs::create_dir(&root).unwrap();
        fs::create_dir(&replacement).unwrap();
        fs::write(replacement.join("note.md"), "元の内容").unwrap();
        let (_watch, rx) = start(Some(&root), vec![]);

        // 短時間の入れ替えでも再走査を通知する。
        fs::rename(&root, parent.0.join("away")).unwrap();
        fs::rename(&replacement, &root).unwrap();
        let deadline = Instant::now() + LIMIT;
        loop {
            let batch = rx
                .recv_timeout(deadline.saturating_duration_since(Instant::now()))
                .expect("入れ替え後の読み直しの通知が無い");
            if batch.rescan {
                break;
            }
        }

        let file = root.join("note.md");
        fs::write(&file, "新しい内容").unwrap();
        let deadline = Instant::now() + LIMIT;
        loop {
            let batch = rx
                .recv_timeout(deadline.saturating_duration_since(Instant::now()))
                .expect("入れ替えたフォルダの変更が届かない");
            if batch.paths.contains(&file) {
                break;
            }
        }
    }
}
