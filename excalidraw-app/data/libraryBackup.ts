/**
 * 素材库备份与恢复
 *
 * 服务器每次覆盖素材库文件前，都会把旧版本复制到
 *   data/_upload-backups/<日期>/<库名>.excalidrawlib.<时分秒>.<毫秒>.bak
 *
 * 这里只读取这些备份文件，并把选中的备份重新上传为正式库文件。
 * 上传仍然走 /api/upload：服务器会先校验 JSON、再备份当前版本、最后原子替换，
 * 所以恢复本身也是可回滚的。
 */

const LIBRARIES_DIR = "data/libraries";
const BACKUP_DIR = "data/_upload-backups";
const MAX_BACKUP_DATES = 7;
const MAX_TRIES_PER_LIBRARY = 5;
const STATUS_CACHE_MS = 30_000;

type DirectoryEntry = {
  name: string;
  isDir: boolean;
  size: number;
};

export type LibraryBackup = {
  libraryId: string;
  /** 备份日期，如 2026-12-03 */
  date: string;
  /** 备份时间，如 18:21:37 */
  time: string;
  url: string;
  bytes: number;
  /** 备份里的素材数量；未能解析时为 -1 */
  items: number;
};

export type LibraryRestoreStatus = {
  libraryId: string;
  /** 当前正式库里的素材数量；文件不存在或无法解析时为 -1 */
  currentItems: number;
  /** 最近一个可用的、至少有 1 个素材的备份 */
  backup: LibraryBackup | null;
};

const encodePath = (path: string) =>
  path
    .split("/")
    .filter(Boolean)
    .map((segment) => encodeURIComponent(segment))
    .join("/");

const listDirectory = async (path: string): Promise<DirectoryEntry[]> => {
  const response = await fetch(`/api/list?path=${encodePath(path)}`, {
    cache: "no-cache",
  });
  if (!response.ok) {
    throw new Error(`${path} 读取失败（${response.status}）`);
  }
  const data = await response.json();
  return Array.isArray(data.files) ? (data.files as DirectoryEntry[]) : [];
};

/** 从备份文件名解析出库名和时间。 */
const parseBackupName = (fileName: string) => {
  const match =
    /^(.*)\.excalidrawlib\.(\d{2})(\d{2})(\d{2})\.(\d{3})\.bak$/.exec(fileName);
  if (!match) {
    return null;
  }
  return {
    libraryId: match[1],
    time: `${match[2]}:${match[3]}:${match[4]}`,
  };
};

const sortKey = (backup: LibraryBackup) => `${backup.date} ${backup.time}`;

/** 列出备份目录里的所有备份（只扫描最近 7 天，避免文件太多时太慢）。 */
const listLibraryBackups = async (): Promise<LibraryBackup[]> => {
  const dates = (await listDirectory(BACKUP_DIR))
    .filter((entry) => entry.isDir && /^\d{4}-\d{2}-\d{2}$/.test(entry.name))
    .map((entry) => entry.name)
    .sort()
    .reverse()
    .slice(0, MAX_BACKUP_DATES);

  const backups: LibraryBackup[] = [];
  for (const date of dates) {
    let files: DirectoryEntry[] = [];
    try {
      files = await listDirectory(`${BACKUP_DIR}/${date}`);
    } catch {
      continue;
    }
    for (const file of files) {
      if (file.isDir) {
        continue;
      }
      const parsed = parseBackupName(file.name);
      if (!parsed) {
        continue;
      }
      backups.push({
        libraryId: parsed.libraryId,
        date,
        time: parsed.time,
        url: `/${BACKUP_DIR}/${date}/${encodeURIComponent(file.name)}`,
        bytes: file.size,
        items: -1,
      });
    }
  }

  return backups.sort((left, right) =>
    sortKey(right).localeCompare(sortKey(left)),
  );
};

/** 读取一个备份，返回其中的素材数量；解析失败抛错。 */
const countBackupItems = async (backup: LibraryBackup): Promise<number> => {
  const response = await fetch(backup.url, { cache: "no-cache" });
  if (!response.ok) {
    throw new Error(`备份读取失败（${response.status}）`);
  }
  const data = await response.json();
  if (!Array.isArray(data?.libraryItems)) {
    throw new Error("备份内容不完整");
  }
  return data.libraryItems.length;
};

/** 读取当前正式库里的素材数量；文件不存在或解析失败返回 -1。 */
const countCurrentItems = async (fileName: string): Promise<number> => {
  try {
    const response = await fetch(
      `/${LIBRARIES_DIR}/${encodeURIComponent(fileName)}`,
      {
        cache: "no-cache",
      },
    );
    if (!response.ok) {
      return -1;
    }
    const data = await response.json();
    return Array.isArray(data?.libraryItems) ? data.libraryItems.length : -1;
  } catch {
    return -1;
  }
};

let statusCache: { at: number; value: LibraryRestoreStatus[] } | null = null;

export const clearLibraryRestoreCache = () => {
  statusCache = null;
};

/**
 * 便宜的预检：正式库文件小于 200 字节基本就是空的（空库约 85 字节）。
 * 只有发现空库时才去扫描备份，避免每次打开面板都下载一堆文件。
 */
export const hasEmptyLibrary = async (): Promise<boolean> => {
  try {
    const entries = await listDirectory(LIBRARIES_DIR);
    return entries.some(
      (entry) =>
        !entry.isDir &&
        entry.name.endsWith(".excalidrawlib") &&
        entry.size < 200,
    );
  } catch {
    return false;
  }
};

/**
 * 每个库当前的状态：现在有多少素材，以及最近一个可用的备份。
 * 结果缓存 30 秒，避免每次打开面板都重复下载备份文件。
 */
export const getLibraryRestoreStatus = async (
  force = false,
): Promise<LibraryRestoreStatus[]> => {
  if (!force && statusCache && Date.now() - statusCache.at < STATUS_CACHE_MS) {
    return statusCache.value;
  }

  const [liveEntries, backups] = await Promise.all([
    listDirectory(LIBRARIES_DIR),
    listLibraryBackups(),
  ]);

  const liveFiles = liveEntries.filter(
    (entry) => !entry.isDir && entry.name.endsWith(".excalidrawlib"),
  );

  const backupsByLibrary = new Map<string, LibraryBackup[]>();
  for (const backup of backups) {
    const list = backupsByLibrary.get(backup.libraryId) ?? [];
    list.push(backup);
    backupsByLibrary.set(backup.libraryId, list);
  }

  const libraryIds: string[] = [];
  for (const file of liveFiles) {
    const id = file.name.replace(/\.excalidrawlib$/i, "");
    if (!libraryIds.includes(id)) {
      libraryIds.push(id);
    }
  }
  for (const id of backupsByLibrary.keys()) {
    if (!libraryIds.includes(id)) {
      libraryIds.push(id);
    }
  }

  const statuses = await Promise.all(
    libraryIds.map(async (libraryId): Promise<LibraryRestoreStatus> => {
      const liveFile = liveFiles.find(
        (file) => file.name.replace(/\.excalidrawlib$/i, "") === libraryId,
      );
      const currentItems = liveFile
        ? await countCurrentItems(liveFile.name)
        : -1;

      let best: LibraryBackup | null = null;
      const candidates = (backupsByLibrary.get(libraryId) ?? []).slice(
        0,
        MAX_TRIES_PER_LIBRARY,
      );
      for (const candidate of candidates) {
        try {
          const items = await countBackupItems(candidate);
          if (items > 0) {
            best = { ...candidate, items };
            break;
          }
        } catch {
          // 备份本身损坏，继续看更早的一份
        }
      }

      return { libraryId, currentItems, backup: best };
    }),
  );

  statusCache = { at: Date.now(), value: statuses };
  return statuses;
};

/** 用指定备份覆盖正式库文件。 */
export const restoreLibraryBackup = async (
  backup: LibraryBackup,
): Promise<void> => {
  const response = await fetch(backup.url, { cache: "no-cache" });
  if (!response.ok) {
    throw new Error(`备份读取失败（${response.status}）`);
  }
  const body = await response.text();

  const path = encodeURIComponent(
    `${LIBRARIES_DIR}/${backup.libraryId}.excalidrawlib`,
  );
  const upload = await fetch(`/api/upload?path=${path}`, {
    method: "POST",
    body,
  });
  if (!upload.ok) {
    const message = await upload.text().catch(() => "");
    throw new Error(message || `恢复失败（${upload.status}）`);
  }

  clearLibraryRestoreCache();
};
