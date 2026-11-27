import { useState, useCallback, useRef } from "react";
import type { EditingFile } from "../utils/studioHelpers";
import { FONT_EXT, isMediaFile } from "@hyperframes/core/media-types";
import { fontFamilyFromAssetPath, type ImportedFontAsset } from "../components/editor/fontAssets";
import { findTagByTarget, type PatchTarget } from "../utils/sourcePatcher";
import { StudioFileConflictError } from "../utils/studioSaveDiagnostics";
import { serializeStudioFileMutation } from "../utils/studioFileMutationCoordinator";
import { useFileTree } from "./useFileTree";
import { useEditorSave } from "./useEditorSave";
import { useProjectFileWriter } from "./useProjectFileWriter";
import { fileEditLockReason } from "./fileEditLock";
import { t } from "../i18n";

// ── Types ──

interface RecordEditInput {
  label: string;
  coalesceKey?: string;
  files: Record<string, { before: string; after: string }>;
}

interface UseFileManagerOptions {
  projectId: string | null;
  showToast: (message: string, tone?: "error" | "info") => void;
  recordEdit: (input: RecordEditInput) => Promise<void>;
  setRefreshKey: React.Dispatch<React.SetStateAction<number>>;
}

// ── Hook ──

export function useFileManager({
  projectId,
  showToast,
  recordEdit,
  setRefreshKey,
}: UseFileManagerOptions) {
  // ── Shared refs ──

  const [editingFile, setEditingFile] = useState<EditingFile | null>(null);
  const [revealSourceOffset, setRevealSourceOffset] = useState<number | null>(null);

  const editingPathRef = useRef(editingFile?.path);
  editingPathRef.current = editingFile?.path;

  const projectIdRef = useRef(projectId);
  projectIdRef.current = projectId;

  const importedFontAssetsRef = useRef<ImportedFontAsset[]>([]);
  const {
    fileVersions,
    readProjectFile,
    writeProjectFile: writeProjectFileRaw,
    readOptionalProjectFile,
    observeProjectFileVersion,
  } = useProjectFileWriter({ projectId });

  // ── File tree ──

  const {
    projectDir,
    fileTree,
    fileTreeLoaded,
    refreshFileTree,
    compositions,
    assets,
    fontAssets,
  } = useFileTree({ projectId, projectIdRef });

  const updateEditingFileContent = useCallback((path: string, content: string) => {
    if (editingPathRef.current === path) {
      setEditingFile({ path, content });
    }
  }, []);

  // Studio's own editor tab mirrors whatever it just wrote, on top of the
  // shared writer — a host mounting useProjectFileWriter directly has no
  // editor tab and does not need this.
  const writeProjectFile = useCallback(
    async (path: string, content: string, expectedContent?: string): Promise<void> => {
      const writeProjectId = projectIdRef.current;
      await writeProjectFileRaw(path, content, expectedContent);
      if (projectIdRef.current === writeProjectId && editingPathRef.current === path) {
        setEditingFile({ path, content });
      }
    },
    [writeProjectFileRaw],
  );

  // ── Editor save (debounced content change) ──

  const editorSave = useEditorSave({
    editingPathRef,
    projectIdRef,
    readProjectFile,
    writeProjectFile,
    recordEdit,
    setRefreshKey,
    showToast,
  });
  const { saveRafRef, handleContentChange } = editorSave;

  const overwriteExternalConflict = useCallback(
    async (conflict: StudioFileConflictError) => {
      await serializeStudioFileMutation(writeProjectFile, conflict.filePath, async () => {
        if (conflict.currentContent != null) {
          await writeProjectFile(
            conflict.filePath,
            conflict.attemptedContent,
            conflict.currentContent,
          );
        } else {
          fileVersions.set(conflict.filePath, conflict.currentVersion);
          await writeProjectFile(conflict.filePath, conflict.attemptedContent);
        }
      });
      updateEditingFileContent(conflict.filePath, conflict.attemptedContent);
    },
    [fileVersions, updateEditingFileContent, writeProjectFile],
  );

  // ── File select ──

  const revealRequestIdRef = useRef(0);
  const revealAbortRef = useRef<AbortController | null>(null);

  const handleFileSelect = useCallback(
    (path: string) => {
      const pid = projectIdRef.current;
      if (!pid) return;
      revealAbortRef.current?.abort();
      revealAbortRef.current = null;
      const requestId = ++revealRequestIdRef.current;
      // Skip fetching binary content for media files — just set the path for preview
      if (isMediaFile(path)) {
        setEditingFile({ path, content: null });
        return;
      }
      fetch(`/api/projects/${encodeURIComponent(pid)}/files/${encodeURIComponent(path)}`)
        .then((r) => {
          if (!r.ok)
            throw new Error(t("fileManager.toast.loadFailedStatus", { path, status: r.status }));
          return r.json();
        })
        .then((data: { content?: string; version?: string }) => {
          // A later click (or click-to-source) took over while this file was loading.
          if (requestId !== revealRequestIdRef.current) return;
          if (data.content != null) {
            fileVersions.set(path, data.version ?? null);
            setEditingFile({ path, content: data.content });
          }
        })
        .catch((err: unknown) => {
          if (requestId !== revealRequestIdRef.current) return;
          showToast(
            err instanceof Error ? err.message : t("fileManager.toast.loadFailed", { path }),
            "error",
          );
        });
    },
    [fileVersions, showToast],
  );

  // ── Click-to-source ──

  const openSourceForSelection = useCallback(
    (sourceFile: string, target: PatchTarget) => {
      const pid = projectIdRef.current;
      if (!pid || !sourceFile) return;
      revealAbortRef.current?.abort();
      revealAbortRef.current = null;
      if (editingPathRef.current === sourceFile && editingFile?.content != null) {
        const match = findTagByTarget(editingFile.content, target);
        setRevealSourceOffset(match ? match.start : null);
        return;
      }
      const requestId = ++revealRequestIdRef.current;
      const controller = new AbortController();
      revealAbortRef.current = controller;
      fetch(`/api/projects/${encodeURIComponent(pid)}/files/${encodeURIComponent(sourceFile)}`, {
        signal: controller.signal,
      })
        .then((r) => r.json())
        .then((data: { content?: string; version?: string }) => {
          if (requestId !== revealRequestIdRef.current) return;
          if (data.content != null) {
            fileVersions.set(sourceFile, data.version ?? null);
            setEditingFile({ path: sourceFile, content: data.content });
            const match = findTagByTarget(data.content, target);
            setRevealSourceOffset(match ? match.start : null);
          }
        })
        .catch(() => {});
    },
    [editingFile?.content, fileVersions],
  );

  // ── Upload ──

  const uploadProjectFiles = useCallback(
    async (files: Iterable<File>, dir?: string): Promise<string[]> => {
      const pid = projectIdRef.current;
      const fileList = Array.from(files);
      if (!pid || fileList.length === 0) return [];

      type UploadResponse = {
        files?: string[];
        skipped?: string[];
        invalid?: Array<{ name: string; reason: string }>;
        unchecked?: Array<{ name: string; reason: string }>;
      };
      const uploaded: string[] = [];
      const skipped: string[] = [];
      const invalid: Array<{ name: string; reason: string }> = [];
      const unchecked: Array<{ name: string; reason: string }> = [];
      let tooLarge = false;
      let failedStatus: number | null = null;
      let networkError = false;

      const qs = dir ? `?dir=${encodeURIComponent(dir)}` : "";
      // One file per request: the server's body limit is a per-file ceiling, so a long recording never shares
      // its budget with the rest of the batch, and one failed file does not lose the others.
      for (const file of fileList) {
        const formData = new FormData();
        formData.append("file", file);
        try {
          const res = await fetch(`/api/projects/${encodeURIComponent(pid)}/upload${qs}`, {
            method: "POST",
            body: formData,
          });
          if (!res.ok) {
            if (res.status === 413) tooLarge = true;
            else failedStatus ??= res.status;
            continue;
          }
          const data: UploadResponse = await res.json();
          if (Array.isArray(data.files)) uploaded.push(...data.files);
          if (Array.isArray(data.skipped)) skipped.push(...data.skipped);
          if (Array.isArray(data.invalid)) invalid.push(...data.invalid);
          if (Array.isArray(data.unchecked)) unchecked.push(...data.unchecked);
        } catch {
          networkError = true;
        }
      }

      if (skipped.length) {
        showToast(t("fileManager.toast.skippedTooLarge", { names: skipped.join(", ") }));
      }
      if (invalid.length) {
        const why = invalid.map((entry) => `${entry.name} (${entry.reason})`).join(", ");
        showToast(t("fileManager.toast.notAdded", { why }));
      }
      if (unchecked.length) {
        const names = unchecked.map((entry) => entry.name).join(", ");
        showToast(
          t("fileManager.toast.addedUnchecked", { names, reason: unchecked[0].reason }),
          "info",
        );
      }
      if (tooLarge) showToast(t("fileManager.toast.uploadTooLarge"));
      if (failedStatus !== null) {
        showToast(t("fileManager.toast.uploadFailed", { status: failedStatus }));
      }
      if (networkError) showToast(t("fileManager.toast.uploadNetworkError"));

      if (uploaded.length > 0) {
        await refreshFileTree();
        setRefreshKey((k) => k + 1);
      }
      return uploaded;
    },
    [refreshFileTree, setRefreshKey, showToast],
  );

  // ── File CRUD ──
  // Tree mutations (create / rename / move / duplicate / delete) are refused while an agent turn runs: it may be
  // rewriting the file the user would touch. The file tree disables the same affordances; this stops every other
  // caller (Assets and Media panels) and says why.
  const refuseWhileAgentEdits = useCallback((): boolean => {
    const reason = fileEditLockReason();
    if (reason === null) return false;
    showToast(reason, "error");
    return true;
  }, [showToast]);

  const handleCreateFile = useCallback(
    async (path: string) => {
      const pid = projectIdRef.current;
      if (!pid || refuseWhileAgentEdits()) return;
      let content = "";
      if (path.endsWith(".html")) {
        content =
          '<!DOCTYPE html>\n<html>\n<head>\n  <meta charset="UTF-8">\n</head>\n<body>\n\n</body>\n</html>\n';
      }
      const res = await fetch(
        `/api/projects/${encodeURIComponent(pid)}/files/${encodeURIComponent(path)}`,
        {
          method: "POST",
          headers: { "Content-Type": "text/plain" },
          body: content,
        },
      );
      if (res.ok) {
        await refreshFileTree();
        handleFileSelect(path);
      } else {
        const err = await res.json().catch(() => ({ error: t("fileManager.toast.unknownReason") }));
        console.error(`Create file failed: ${err.error}`);
        showToast(t("fileManager.toast.createFailed", { path, reason: err.error }), "error");
      }
    },
    [refreshFileTree, handleFileSelect, refuseWhileAgentEdits, showToast],
  );

  const handleCreateFolder = useCallback(
    async (path: string) => {
      const pid = projectIdRef.current;
      if (!pid || refuseWhileAgentEdits()) return;
      const res = await fetch(
        `/api/projects/${encodeURIComponent(pid)}/files/${encodeURIComponent(path + "/.gitkeep")}`,
        {
          method: "POST",
          headers: { "Content-Type": "text/plain" },
          body: "",
        },
      );
      if (res.ok) {
        await refreshFileTree();
      } else {
        const err = await res.json().catch(() => ({ error: t("fileManager.toast.unknownReason") }));
        console.error(`Create folder failed: ${err.error}`);
        showToast(t("fileManager.toast.createFolderFailed", { path, reason: err.error }), "error");
      }
    },
    [refreshFileTree, refuseWhileAgentEdits, showToast],
  );

  const handleDeleteFile = useCallback(
    async (path: string) => {
      const pid = projectIdRef.current;
      if (!pid || refuseWhileAgentEdits()) return;
      const res = await fetch(
        `/api/projects/${encodeURIComponent(pid)}/files/${encodeURIComponent(path)}`,
        {
          method: "DELETE",
        },
      );
      if (res.ok) {
        if (editingPathRef.current === path) setEditingFile(null);
        await refreshFileTree();
      } else {
        const err = await res.json().catch(() => ({ error: t("fileManager.toast.unknownReason") }));
        console.error(`Delete failed: ${err.error}`);
        showToast(t("fileManager.toast.deleteFailed", { path, reason: err.error }), "error");
      }
    },
    [refreshFileTree, refuseWhileAgentEdits, showToast],
  );

  const handleRenameFile = useCallback(
    async (oldPath: string, newPath: string) => {
      const pid = projectIdRef.current;
      if (!pid || refuseWhileAgentEdits()) return;
      const res = await fetch(
        `/api/projects/${encodeURIComponent(pid)}/files/${encodeURIComponent(oldPath)}`,
        {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ newPath }),
        },
      );
      if (res.ok) {
        if (editingPathRef.current === oldPath) {
          handleFileSelect(newPath);
        }
        await refreshFileTree();
        setRefreshKey((k) => k + 1);
      } else {
        const err = await res.json().catch(() => ({ error: t("fileManager.toast.unknownReason") }));
        console.error(`Rename failed: ${err.error}`);
        showToast(
          t("fileManager.toast.renameFailed", { path: oldPath, reason: err.error }),
          "error",
        );
      }
    },
    [refreshFileTree, handleFileSelect, setRefreshKey, refuseWhileAgentEdits, showToast],
  );

  const handleDuplicateFile = useCallback(
    async (path: string) => {
      const pid = projectIdRef.current;
      if (!pid || refuseWhileAgentEdits()) return;
      const res = await fetch(`/api/projects/${encodeURIComponent(pid)}/duplicate-file`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path }),
      });
      if (res.ok) {
        const data = await res.json();
        await refreshFileTree();
        if (data.path) handleFileSelect(data.path);
      } else {
        const err = await res.json().catch(() => ({ error: t("fileManager.toast.unknownReason") }));
        console.error(`Duplicate failed: ${err.error}`);
        showToast(t("fileManager.toast.duplicateFailed", { path, reason: err.error }), "error");
      }
    },
    [refreshFileTree, handleFileSelect, refuseWhileAgentEdits, showToast],
  );

  const handleMoveFile = handleRenameFile;

  const handleImportFiles = useCallback(
    async (files: FileList | File[], dir?: string) => {
      return uploadProjectFiles(Array.from(files), dir);
    },
    [uploadProjectFiles],
  );

  const handleImportFonts = useCallback(
    async (files: FileList | File[]): Promise<ImportedFontAsset[]> => {
      const pid = projectIdRef.current;
      if (!pid) return [];
      const uploaded = await uploadProjectFiles(
        Array.from(files).filter((file) => FONT_EXT.test(file.name)),
        "assets/fonts",
      );
      const imported = uploaded
        .filter((asset) => FONT_EXT.test(asset))
        .map((asset) => ({
          family: fontFamilyFromAssetPath(asset),
          path: asset,
          url: `/api/projects/${encodeURIComponent(pid)}/preview/${asset}`,
        }));
      importedFontAssetsRef.current = [
        ...imported,
        ...importedFontAssetsRef.current.filter(
          (existing) =>
            !imported.some((font) => font.family.toLowerCase() === existing.family.toLowerCase()),
        ),
      ];
      return imported;
    },
    [uploadProjectFiles],
  );

  // ── Return ──

  return {
    // State
    editingFile,
    setEditingFile,
    projectDir,
    fileTree,
    fileTreeLoaded,

    // Refs
    editingPathRef,
    projectIdRef,
    saveRafRef,
    flushPendingSourceSave: editorSave.flushPendingSave,
    discardPendingSourceSave: editorSave.discardPendingSave,
    getPendingSourceCandidate: editorSave.getPendingCandidate,
    importedFontAssetsRef,

    // Core I/O
    readProjectFile,
    writeProjectFile,
    overwriteExternalConflict,
    readOptionalProjectFile,
    observeProjectFileVersion,
    updateEditingFileContent,

    // Click-to-source
    revealSourceOffset,
    openSourceForSelection,

    // Callbacks
    handleFileSelect,
    handleContentChange,
    refreshFileTree,
    uploadProjectFiles,
    handleCreateFile,
    handleCreateFolder,
    handleDeleteFile,
    handleRenameFile,
    handleDuplicateFile,
    handleMoveFile,
    handleImportFiles,
    handleImportFonts,

    // Derived
    compositions,
    assets,
    fontAssets,
  };
}
