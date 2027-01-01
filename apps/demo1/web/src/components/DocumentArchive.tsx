import type { FormEvent } from "react";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  copyEntry,
  createDirectory,
  listDocuments,
  moveEntry,
  removeEntry,
  searchDocuments,
  uploadDocument,
  setDocumentMimeType,
  createDownload,
  getDocumentContent,
  publishDocument,
  unpublishDocument,
} from "../api/client";
import type { DemoUser, FileEntry, PublicLink } from "../api/types";
import { useErrorReporter } from "../error/use-error-reporter";
import { joinPath } from "../utils/path";
import { EntryList } from "./EntryList";
import { FolderTree } from "./FolderTree";
import { ResumableUpload } from "./ResumableUpload";

export interface DocumentArchiveProps {
  readonly user: DemoUser;
}

function splitBreadcrumb(path: string): string[] {
  return path.split("/").filter((segment) => segment.length > 0);
}

export function DocumentArchive({ user }: DocumentArchiveProps) {
  return <DocumentArchiveForUser key={user} user={user} />;
}

function DocumentArchiveForUser({ user }: DocumentArchiveProps) {
  const [currentPath, setCurrentPath] = useState("/");
  const [backend, setBackend] = useState<"legacy" | "rust">();
  const [items, setItems] = useState<FileEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [searchName, setSearchName] = useState("");
  const [searchResults, setSearchResults] = useState<FileEntry[] | null>(null);
  const [uploadStatus, setUploadStatus] = useState<
    "idle" | "uploading" | "success" | "error"
  >("idle");
  const [newFolderName, setNewFolderName] = useState("");
  const [publishedLinks, setPublishedLinks] = useState<
    Record<string, PublicLink>
  >({});
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [treeRefreshKey, setTreeRefreshKey] = useState(0);
  const [listRefreshKey, setListRefreshKey] = useState(0);
  const [listCursor, setListCursor] = useState<string | null>(null);
  const [searchCursor, setSearchCursor] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const { reportError, clearError } = useErrorReporter();

  // 응답이 돌아왔을 때 그 응답을 요청한 시점의 화면(목록 경로·재로드, 검색)이
  // 그대로인지 판별하는 번호. 바뀌었으면 응답을 버린다.
  const listEpochRef = useRef(0);
  const searchEpochRef = useRef(0);
  const searchedNameRef = useRef("");
  const activeDownloads = useRef(new Set<AbortController>());

  useEffect(() => {
    const downloads = activeDownloads.current;
    return () => {
      for (const download of downloads) {
        download.abort();
      }
    };
  }, []);

  // 현재 경로 목록을 첫 페이지부터 다시 불러온다. 응답 처리는 아래 effect가 맡아
  // 늦은 응답 폐기 로직이 한 곳에만 있다.
  const reloadList = useCallback(() => {
    setLoading(true);
    setListRefreshKey((key) => key + 1);
  }, []);

  useEffect(() => {
    let cancelled = false;
    listEpochRef.current += 1;
    void listDocuments(user, currentPath)
      .then((pageResult) => {
        if (cancelled) {
          return;
        }
        setBackend(pageResult.mode ?? "legacy");
        setItems(pageResult.items);
        setListCursor(pageResult.nextCursor);
        clearError();
      })
      .catch((cause) => {
        if (!cancelled) {
          reportError(cause);
        }
      })
      .finally(() => {
        if (!cancelled) {
          setLoading(false);
          setLoadingMore(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [user, currentPath, listRefreshKey, clearError, reportError]);

  const handleNavigate = useCallback(
    (path: string) => {
      searchEpochRef.current += 1;
      setSearchResults(null);
      setSearchCursor(null);
      setLoadingMore(false);
      setSelectedPath(null);
      if (path !== currentPath) {
        setLoading(true);
      }
      setCurrentPath(path);
    },
    [currentPath],
  );

  async function handleSearch() {
    const epoch = (searchEpochRef.current += 1);
    const name = searchName;
    setLoading(true);
    setLoadingMore(false);
    try {
      const pageResult = await searchDocuments(user, "/", name);
      if (epoch !== searchEpochRef.current) {
        return;
      }
      searchedNameRef.current = name;
      setSearchResults(pageResult.items);
      setSearchCursor(pageResult.nextCursor);
      setSelectedPath(null);
      clearError();
    } catch (cause) {
      if (epoch === searchEpochRef.current) {
        reportError(cause);
      }
    } finally {
      if (epoch === searchEpochRef.current) {
        setLoading(false);
      }
    }
  }

  function handleBackToList() {
    searchEpochRef.current += 1;
    setSearchResults(null);
    setSearchCursor(null);
    setLoadingMore(false);
  }

  async function handleLoadMore() {
    if (loadingMore) {
      return;
    }
    const inSearch = searchResults !== null;
    const cursor = inSearch ? searchCursor : listCursor;
    if (cursor === null) {
      return;
    }
    const epochRef = inSearch ? searchEpochRef : listEpochRef;
    const epoch = epochRef.current;
    setLoadingMore(true);
    try {
      const pageResult = inSearch
        ? await searchDocuments(user, "/", searchedNameRef.current, cursor)
        : await listDocuments(user, currentPath, cursor);
      if (epoch !== epochRef.current) {
        return;
      }
      if (inSearch) {
        setSearchResults((current) => [
          ...(current ?? []),
          ...pageResult.items,
        ]);
        setSearchCursor(pageResult.nextCursor);
      } else {
        setItems((current) => [...current, ...pageResult.items]);
        setListCursor(pageResult.nextCursor);
      }
      clearError();
    } catch (cause) {
      if (epoch === epochRef.current) {
        reportError(cause);
      }
    } finally {
      if (epoch === epochRef.current) {
        setLoadingMore(false);
      }
    }
  }

  async function handleUpload(file: File) {
    setUploadStatus("uploading");
    try {
      await uploadDocument(user, joinPath(currentPath, file.name), file);
      setUploadStatus("success");
      clearError();
      reloadList();
    } catch (cause) {
      setUploadStatus("error");
      reportError(cause);
    }
  }

  async function handleCreateDirectory(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const name = newFolderName.trim();
    if (!name) {
      return;
    }
    try {
      await createDirectory(user, joinPath(currentPath, name));
      setNewFolderName("");
      clearError();
      setTreeRefreshKey((key) => key + 1);
      reloadList();
    } catch (cause) {
      reportError(cause);
    }
  }

  async function handleMove(item: FileEntry) {
    const destination = window.prompt("이동할 대상 경로", item.path);
    if (!destination) {
      return;
    }
    try {
      await moveEntry(user, item.path, destination);
      clearError();
      setSelectedPath(null);
      setTreeRefreshKey((key) => key + 1);
      reloadList();
    } catch (cause) {
      reportError(cause);
    }
  }

  async function handleCopy(item: FileEntry) {
    const destination = window.prompt("복사할 대상 경로", item.path);
    if (!destination) {
      return;
    }
    try {
      await copyEntry(user, item.path, destination);
      clearError();
      setSelectedPath(null);
      setTreeRefreshKey((key) => key + 1);
      reloadList();
    } catch (cause) {
      reportError(cause);
    }
  }

  async function handleRemove(item: FileEntry) {
    if (!window.confirm(`${item.name}을(를) 삭제할까요?`)) {
      return;
    }
    try {
      await removeEntry(user, item.path, item.type === "DIRECTORY");
      clearError();
      setSelectedPath(null);
      setTreeRefreshKey((key) => key + 1);
      reloadList();
    } catch (cause) {
      reportError(cause);
    }
  }

  async function handleDownload(item: FileEntry) {
    const downloadRequest = new AbortController();
    const { signal } = downloadRequest;
    activeDownloads.current.add(downloadRequest);
    try {
      if (backend === "rust") {
        const contents = await getDocumentContent(user, item.path, signal);
        if (signal.aborted) return;
        const url = URL.createObjectURL(contents);
        const link = document.createElement("a");
        link.href = url;
        link.download = item.path.split("/").at(-1) ?? item.name;
        link.click();
        window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      } else {
        const download = await createDownload(user, item.path, signal);
        if (signal.aborted) return;
        window.open(download.url, "_blank");
      }
      clearError();
    } catch (cause) {
      if (!signal.aborted) reportError(cause);
    } finally {
      activeDownloads.current.delete(downloadRequest);
    }
  }

  async function handleSetMimeType(item: FileEntry, mimeType: string) {
    try {
      const updated = await setDocumentMimeType(user, item.path, mimeType);
      const replace = (entries: FileEntry[]) =>
        entries.map((entry) => (entry.path === updated.path ? updated : entry));
      setItems(replace);
      setSearchResults((current) =>
        current === null ? null : replace(current),
      );
      clearError();
    } catch (cause) {
      reportError(cause);
    }
  }

  async function handlePublish(item: FileEntry) {
    if (
      !window.confirm(
        "공개 발행은 되돌릴 수 없습니다(발행 취소해도 이미 공유된 링크는 회수되지 않습니다). 계속할까요?",
      )
    ) {
      return;
    }
    try {
      const link = await publishDocument(user, item.path);
      setPublishedLinks((prev) => ({ ...prev, [item.path]: link }));
      clearError();
    } catch (cause) {
      reportError(cause);
    }
  }

  async function handleUnpublish(item: FileEntry) {
    try {
      await unpublishDocument(user, item.path);
      setPublishedLinks((prev) => {
        const next = { ...prev };
        delete next[item.path];
        return next;
      });
      clearError();
    } catch (cause) {
      reportError(cause);
    }
  }

  function copyToClipboard(url: string) {
    void navigator.clipboard?.writeText(url);
  }

  const breadcrumbSegments = splitBreadcrumb(currentPath);
  const visibleItems = searchResults ?? items;
  const showArchiveTools = backend === "legacy";

  return (
    <section aria-label="문서 아카이브" className="archive-layout">
      {showArchiveTools && (
        <aside className="archive-sidebar">
          <FolderTree
            user={user}
            selectedPath={currentPath}
            onNavigate={handleNavigate}
            refreshKey={treeRefreshKey}
          />
        </aside>
      )}

      <div className="archive-main">
        {showArchiveTools && (
          <nav aria-label="현재 위치">
            <button type="button" onClick={() => handleNavigate("/")}>
              root
            </button>
            {breadcrumbSegments.map((segment, index) => {
              const path = `/${breadcrumbSegments.slice(0, index + 1).join("/")}`;
              return (
                <span key={path}>
                  {" / "}
                  <button type="button" onClick={() => handleNavigate(path)}>
                    {segment}
                  </button>
                </span>
              );
            })}
          </nav>
        )}

        <div className="archive-toolbar">
          {showArchiveTools && (
            <form
              onSubmit={(event) => {
                event.preventDefault();
                void handleSearch();
              }}
            >
              <label>
                검색어
                <input
                  value={searchName}
                  onChange={(event) => setSearchName(event.target.value)}
                />
              </label>
              <button type="submit">검색</button>
              {searchResults !== null && (
                <button type="button" onClick={handleBackToList}>
                  목록으로 돌아가기
                </button>
              )}
              <p className="archive-hint">
                검색은 항상 전체 폴더를 대상으로 합니다.
              </p>
            </form>
          )}

          <div
            className="archive-upload"
            onDragOver={(event) => event.preventDefault()}
            onDrop={(event) => {
              event.preventDefault();
              const file = event.dataTransfer.files[0];
              if (file) {
                void handleUpload(file);
              }
            }}
          >
            <label>
              파일 업로드
              <input
                type="file"
                onChange={(event) => {
                  const file = event.target.files?.[0];
                  if (file) {
                    void handleUpload(file);
                  }
                  event.target.value = "";
                }}
              />
            </label>
            <p role="status">
              {uploadStatus === "uploading" && "업로드중..."}
              {uploadStatus === "success" && "업로드 완료"}
              {uploadStatus === "error" && "업로드 실패"}
            </p>
          </div>

          {showArchiveTools && (
            <>
              <ResumableUpload
                key={`${user}:${currentPath}`}
                user={user}
                currentPath={currentPath}
                onComplete={async () => {
                  handleBackToList();
                  setTreeRefreshKey((key) => key + 1);
                  reloadList();
                }}
              />

              <form onSubmit={handleCreateDirectory}>
                <label>
                  새 폴더 이름
                  <input
                    value={newFolderName}
                    onChange={(event) => setNewFolderName(event.target.value)}
                  />
                </label>
                <button type="submit">폴더 만들기</button>
              </form>
            </>
          )}
        </div>

        <EntryList
          items={visibleItems}
          selectedPath={selectedPath}
          loading={loading}
          fileOnly={!showArchiveTools}
          publishedLinks={publishedLinks}
          onSelect={(item) => setSelectedPath(item.path)}
          onOpenDirectory={(item) => handleNavigate(item.path)}
          onMove={handleMove}
          onCopy={handleCopy}
          onRemove={handleRemove}
          onDownload={handleDownload}
          onPublish={handlePublish}
          onUnpublish={handleUnpublish}
          onCopyLink={copyToClipboard}
          onSetMimeType={handleSetMimeType}
        />
        {!loading &&
          (searchResults !== null ? searchCursor : listCursor) !== null && (
            <button
              type="button"
              disabled={loadingMore}
              onClick={() => void handleLoadMore()}
            >
              더 보기
            </button>
          )}
      </div>
    </section>
  );
}
