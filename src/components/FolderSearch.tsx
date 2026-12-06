import { useEffect, useRef, useState } from "react";
import { CaseSensitive, ChevronDown, ChevronRight, Regex, X } from "lucide-react";
import { cancelFolderSearch, MAX_SEARCH_RESULTS, mergeSearchResults, searchChangePaths, searchFolder, splitMatch, withoutSearchPaths, type FolderSearchResults, type SearchLocation } from "../lib/folderSearch";
import { FILES_CHANGED } from "../lib/liveReload";

type Props = {
  root: string | null;
  onClose: () => void;
  onOpen: (path: string, location: Omit<SearchLocation, "nonce">, otherPane: boolean) => void;
};

export default function FolderSearch({ root, onClose, onOpen }: Props) {
  const [query, setQuery] = useState("");
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [regex, setRegex] = useState(false);
  const [response, setResponse] = useState<{ key: string; results?: FolderSearchResults; error?: string }>();
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set());
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const runNow = useRef<() => void>(undefined);
  const key = JSON.stringify([root, query, caseSensitive, regex]);

  useEffect(() => {
    if (!root || !query) return;
    let active = true;
    let running = false;
    let rescan = true;
    let results: FolderSearchResults | undefined;
    let inFlight: string[] = [];
    const pending = new Set<string>();

    const publish = () => {
      // 読み直しが終わるまで、行番号が古い可能性のある結果からは開けないようにする。
      setResponse({ key, results: results && !rescan ? withoutSearchPaths(results, [...inFlight, ...pending]) : undefined });
    };
    const run = async () => {
      if (running) return;
      running = true;
      // 検索中に届いた変更は、結果が返ったあとにまとめて読み直す。
      while (active && (rescan || pending.size)) {
        const previous = rescan ? undefined : results;
        inFlight = previous ? [...pending] : [];
        results = previous;
        rescan = false;
        pending.clear();
        try {
          const update = await searchFolder(root, query, caseSensitive, regex, previous ? inFlight : undefined);
          if (!active) break;
          results = previous ? mergeSearchResults(previous, inFlight, update) : update;
          inFlight = [];
          if (!results) rescan = true;
          publish();
        } catch (error) {
          if (!active) break;
          inFlight = [];
          results = undefined;
          if (!rescan && !pending.size) setResponse({ key, error: String(error) });
        }
      }
      running = false;
    };

    publish();
    let timer: number | undefined = window.setTimeout(() => {
      timer = undefined;
      void run();
    }, 250);
    runNow.current = () => {
      window.clearTimeout(timer);
      timer = undefined;
      rescan = true;
      publish();
      void run();
    };
    const onChange = ({ detail }: WindowEventMap[typeof FILES_CHANGED]) => {
      const paths = searchChangePaths(root, detail.paths);
      if (!detail.rescan && !paths.length) return;
      rescan ||= detail.rescan || paths.includes(root);
      for (const path of paths) pending.add(path);
      publish();
      if (timer === undefined) void run();
    };
    window.addEventListener(FILES_CHANGED, onChange);
    return () => {
      active = false;
      runNow.current = undefined;
      window.clearTimeout(timer);
      window.removeEventListener(FILES_CHANGED, onChange);
    };
  }, [root, query, caseSensitive, regex, key]);

  useEffect(() => {
    input.current?.focus();
    return () => { void cancelFolderSearch().catch(() => {}); };
  }, []);

  const current = root && query && response?.key === key ? response : undefined;
  const results = current?.results;
  const error = current?.error;

  return (
    <section className="folder-search" aria-label="検索">
      <div className="sidebar-head">
        <h2 className="sidebar-label">検索</h2>
        <div className="explorer-actions">
          <button className="icon-btn" type="button" onClick={onClose} title="検索を閉じる (Esc)" aria-label="検索を閉じる">
            <X size={14} />
          </button>
        </div>
      </div>
      <div className="folder-search-controls">
        <input ref={input} type="text" aria-label="フォルダ内を検索" placeholder="フォルダ内を検索"
          value={query} spellCheck={false} autoComplete="off" aria-invalid={error ? true : undefined}
          onChange={(e) => {
            const value = e.target.value;
            if (!value) void cancelFolderSearch().catch(() => {});
            setQuery(value);
          }}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return;
            if (e.key === "Enter") {
              e.preventDefault();
              runNow.current?.();
            } else if (e.key === "ArrowDown") {
              const first = list.current?.querySelector<HTMLButtonElement>(".folder-search-match");
              if (first) {
                e.preventDefault();
                first.focus();
              }
            }
          }}
        />
        <button className="icon-btn" type="button" onClick={() => setCaseSensitive(!caseSensitive)}
          aria-pressed={caseSensitive} title="大文字と小文字を区別" aria-label="大文字と小文字を区別">
          <CaseSensitive size={17} />
        </button>
        <button className="icon-btn" type="button" onClick={() => setRegex(!regex)}
          aria-pressed={regex} title="正規表現" aria-label="正規表現">
          <Regex size={16} />
        </button>
      </div>
      <div className="folder-search-status" role={error ? "alert" : "status"}>
        {!root ? "フォルダを開くと検索できます" : error || (results ? (
          <>
            <div>{results.files.length} ファイル、{results.count} 件の一致</div>
            {results.truncated && <div>最初の {MAX_SEARCH_RESULTS} 件を表示</div>}
          </>
        ) : query ? "検索中…" : null)}
      </div>
      <div className="folder-search-results" ref={list} onKeyDown={(e) => {
        if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
        const rows = Array.from(e.currentTarget.querySelectorAll<HTMLButtonElement>(".folder-search-match"));
        const index = rows.indexOf(e.target as HTMLButtonElement);
        if (index < 0) return;
        e.preventDefault();
        if (index === 0 && e.key === "ArrowUp") input.current?.focus();
        else rows[index + (e.key === "ArrowUp" ? -1 : 1)]?.focus();
      }}>
        {results?.files.map(({ path, relativePath, matches }) => {
          const folded = collapsed.has(path);
          const Chevron = folded ? ChevronRight : ChevronDown;
          const filename = relativePath.slice(relativePath.lastIndexOf("/") + 1);
          return (
            <div className="folder-search-group" key={path}>
              <button className="folder-search-file" type="button" aria-expanded={!folded}
                title={relativePath} onClick={() => setCollapsed((prev) => {
                  const next = new Set(prev);
                  if (!next.delete(path)) next.add(path);
                  return next;
                })}>
                <Chevron size={14} />
                <span className="folder-search-filename">{filename}</span>
                {relativePath !== filename && <span className="folder-search-path">{relativePath}</span>}
                <span className="folder-search-count">{matches.length}</span>
              </button>
              {!folded && matches.map((hit) => {
                const { before, match, after } = splitMatch(hit);
                // 右から左の省略表示では末尾の空白が消えるので、空白は外に出す
                const gap = /\s*$/.exec(before)?.[0] ?? "";
                return (
                  <button className="folder-search-match" type="button" key={`${hit.line}:${hit.column}`}
                    title={hit.text} onClick={(e) => onOpen(path, {
                      line: hit.line, column: hit.column, length: hit.length, query, matchText: match,
                      ...(regex ? { regex: true } : {}),
                    }, e.metaKey)}>
                    <span className="folder-search-before"><bdi>{before.slice(0, before.length - gap.length)}</bdi></span>
                    {gap && <span className="folder-search-gap">{gap}</span>}
                    <mark>{match}</mark>
                    <span className="folder-search-after">{after}</span>
                  </button>
                );
              })}
            </div>
          );
        })}
      </div>
    </section>
  );
}
