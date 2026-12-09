/** 로컬 폴더 전시 (File System Access API + IndexedDB) */
(function (global) {
  const DB_NAME = "atelier-nord-local-folders";
  const DB_VERSION = 1;
  const STORE = "folders";
  const IMAGE_EXT = /\.(jpe?g|png|gif|webp|avif|bmp)$/i;

  function openDb() {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open(DB_NAME, DB_VERSION);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(STORE)) {
          db.createObjectStore(STORE, { keyPath: "id" });
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }

  async function withStore(mode, fn) {
    const db = await openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, mode);
      const store = tx.objectStore(STORE);
      Promise.resolve(fn(store))
        .then((value) => {
          tx.oncomplete = () => resolve(value);
          tx.onerror = () => reject(tx.error);
        })
        .catch(reject);
    });
  }

  function supportsDirectoryPicker() {
    return typeof window.showDirectoryPicker === "function";
  }

  async function listFolders() {
    return withStore("readonly", (store) => {
      return new Promise((resolve, reject) => {
        const request = store.getAll();
        request.onsuccess = () => resolve(request.result || []);
        request.onerror = () => reject(request.error);
      });
    });
  }

  async function getFolder(id) {
    return withStore("readonly", (store) => {
      return new Promise((resolve, reject) => {
        const request = store.get(id);
        request.onsuccess = () => resolve(request.result || null);
        request.onerror = () => reject(request.error);
      });
    });
  }

  async function saveFolder(record) {
    return withStore("readwrite", (store) => {
      store.put(record);
    });
  }

  async function deleteFolder(id) {
    return withStore("readwrite", (store) => {
      store.delete(id);
    });
  }

  const DIRECTORY_PROBE_MS = 8000;

  function withTimeout(promise, ms, error) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(error), ms);
      promise.then(
        (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        (reason) => {
          clearTimeout(timer);
          reject(reason);
        }
      );
    });
  }

  function stallError() {
    const error = new Error("directory-stall");
    error.name = "TimeoutError";
    return error;
  }

  function isMissingFolderError(error) {
    return (
      error?.name === "NotFoundError" ||
      error?.name === "NotReadableError" ||
      error?.name === "InvalidStateError"
    );
  }

  function missingFolderError(folderName) {
    return new Error(
      `"${folderName}" 폴더를 찾을 수 없습니다. 이동되었거나 삭제된 폴더일 수 있습니다. 목록에서 이 전시를 삭제해 주세요.`
    );
  }

  function emptyFolderError(folderName) {
    return new Error(`"${folderName}" 폴더에 이미지 파일이 없습니다.`);
  }

  async function ensurePermission(handle) {
    if (!handle || typeof handle.queryPermission !== "function") {
      const error = new Error("missing-handle");
      error.name = "NotFoundError";
      throw error;
    }

    const options = { mode: "read" };
    const current = await withTimeout(
      handle.queryPermission(options),
      DIRECTORY_PROBE_MS,
      stallError()
    );
    if (current === "granted") return true;
    if (typeof handle.requestPermission !== "function") return false;

    try {
      const requested = await withTimeout(
        handle.requestPermission(options),
        DIRECTORY_PROBE_MS,
        stallError()
      );
      return requested === "granted";
    } catch (error) {
      if (error?.name === "TimeoutError") {
        const denied = new Error("permission-timeout");
        denied.name = "NotAllowedError";
        throw denied;
      }
      throw error;
    }
  }

  async function pickAndAddFolder() {
    if (!supportsDirectoryPicker()) {
      throw new Error(
        "이 브라우저는 로컬 폴더 선택을 지원하지 않습니다. Chrome 또는 Edge를 사용해 주세요."
      );
    }

    const handle = await window.showDirectoryPicker({ mode: "read" });
    const granted = await ensurePermission(handle);
    if (!granted) {
      throw new Error("폴더 접근 권한이 필요합니다.");
    }

    const id = `local-${Date.now().toString(36)}-${Math.random()
      .toString(36)
      .slice(2, 7)}`;
    const record = {
      id,
      name: handle.name || "Local folder",
      handle,
      addedAt: Date.now(),
    };
    await saveFolder(record);
    return record;
  }

  function shuffle(list) {
    const copy = [...list];
    for (let i = copy.length - 1; i > 0; i -= 1) {
      const j = Math.floor(Math.random() * (i + 1));
      [copy[i], copy[j]] = [copy[j], copy[i]];
    }
    return copy;
  }

  function titleFromFileName(name) {
    return name.replace(/\.[^.]+$/, "") || name;
  }

  function directoryIterator(dirHandle) {
    if (dirHandle && typeof dirHandle.keys === "function") return dirHandle.keys();
    if (dirHandle && typeof dirHandle.values === "function") return dirHandle.values();
    const error = new Error("missing-directory");
    error.name = "NotFoundError";
    throw error;
  }

  function rememberImageName(names, entry) {
    const name = typeof entry === "string" ? entry : entry?.name;
    const kind = typeof entry === "string" ? null : entry?.kind;
    if (!name || (kind && kind !== "file") || !IMAGE_EXT.test(name)) return;
    names.push(name);
  }

  async function nextDirectoryEntry(iterator) {
    try {
      return await withTimeout(iterator.next(), DIRECTORY_PROBE_MS, stallError());
    } catch (error) {
      if (error?.name === "TimeoutError" && typeof iterator.return === "function") {
        iterator.return().catch(() => {});
      }
      throw error;
    }
  }

  async function collectImageNames(dirHandle) {
    const names = [];
    const iterator = directoryIterator(dirHandle);

    // 지워진 폴더는 keys()가 끝나지 않을 수 있다. 항목이 안 오면 중단하고,
    // 이름이 계속 나오면 그 목록만 끝까지 모은다.
    while (true) {
      const step = await nextDirectoryEntry(iterator);
      if (step.done) break;
      rememberImageName(names, step.value);
    }

    return names;
  }

  async function readPickedFile(record, name) {
    const fileHandle = await record.handle.getFileHandle(name);
    const file = await fileHandle.getFile();
    const objectUrl = URL.createObjectURL(file);
    return {
      id: `${record.id}-${file.name}-${file.lastModified}`,
      imageUrl: objectUrl,
      thumbUrl: objectUrl,
      largeUrl: objectUrl,
      title: titleFromFileName(file.name),
      artist: record.name,
      width: 480,
      height: 640,
      isLocalBlob: true,
    };
  }

  async function fetchWorksFromFolder(record, count) {
    const folderName = record.name || "Local folder";

    try {
      const granted = await ensurePermission(record.handle);
      if (!granted) {
        throw new Error(
          `"${folderName}" 폴더 권한이 없습니다. 폴더를 다시 추가해 주세요.`
        );
      }

      const names = await collectImageNames(record.handle);
      if (names.length === 0) {
        throw emptyFolderError(folderName);
      }

      const picked = shuffle(names).slice(0, count);
      const reads = await Promise.all(
        picked.map(async (name) => {
          try {
            return await readPickedFile(record, name);
          } catch (error) {
            if (isMissingFolderError(error)) return null;
            throw error;
          }
        })
      );
      const works = reads.filter(Boolean);
      if (works.length === 0) {
        throw emptyFolderError(folderName);
      }
      return works;
    } catch (error) {
      if (error?.name === "NotAllowedError" || error?.name === "SecurityError") {
        throw new Error(
          `"${folderName}" 폴더 권한이 없습니다. 폴더를 다시 추가해 주세요.`
        );
      }
      if (isMissingFolderError(error) || error?.name === "TimeoutError") {
        throw missingFolderError(folderName);
      }
      throw error;
    }
  }

  function createLocalSource(record) {
    return {
      id: record.id,
      label: `로컬 — ${record.name}`,
      blurb: `이 컴퓨터의 "${record.name}" 폴더에서 고른 이미지 전시입니다.`,
      credit: `Local folder: ${record.name}`,
      hasMetadata: true,
      isLocal: true,
      async fetchWorks(count) {
        return fetchWorksFromFolder(record, count);
      },
      heroUrl() {
        return "";
      },
    };
  }

  global.ExhibitionLocalFolders = {
    supportsDirectoryPicker,
    listFolders,
    getFolder,
    pickAndAddFolder,
    deleteFolder,
    createLocalSource,
    isLocalSourceId(id) {
      return typeof id === "string" && id.startsWith("local-");
    },
  };
})(window);
