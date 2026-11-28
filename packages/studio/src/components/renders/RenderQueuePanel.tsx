import { memo, useEffect, useState } from "react";
import { RenderQueue } from "./RenderQueue";
import type { RenderJob } from "./useRenderQueue";
import { useStudioPlaybackContext, useStudioShellContext } from "../../contexts/StudioContext";
import { usePreviewVariablesStore } from "../../hooks/previewVariablesStore";
import { buildProjectApiPath } from "../../utils/projectRouting";

interface NativeSceneStatus {
  available: boolean;
  engineAvailable: boolean;
  error?: string;
}

/**
 * The Renders tab, wired to the shell context.
 *
 * Split out of StudioRightPanels because every field it needs already lives in
 * that context, so routing them through the panel only made the panel longer
 * without giving anything a second reader.
 */
export const RenderQueuePanel = memo(function RenderQueuePanel() {
  const {
    projectId,
    activeCompPath,
    compositionDimensions,
    waitForPendingDomEditSaves,
    renderQueue,
  } = useStudioShellContext();
  const { refreshKey } = useStudioPlaybackContext();
  const [nativeScene, setNativeScene] = useState<NativeSceneStatus | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    let cancelled = false;
    void fetch(buildProjectApiPath(projectId, "/native/scene"), {
      signal: controller.signal,
    })
      .then(async (response) => (response.ok ? ((await response.json()) as unknown) : null))
      .then((body) => {
        if (cancelled) return;
        if (
          typeof body === "object" &&
          body !== null &&
          "available" in body &&
          typeof body.available === "boolean"
        ) {
          setNativeScene({
            available: body.available,
            engineAvailable: "engineAvailable" in body && body.engineAvailable === true,
            ...("error" in body && typeof body.error === "string" ? { error: body.error } : {}),
          });
        } else {
          setNativeScene(null);
        }
      })
      .catch(() => {
        if (!cancelled) setNativeScene(null);
      });
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [projectId, refreshKey]);

  return (
    <RenderQueue
      jobs={renderQueue.jobs as RenderJob[]}
      projectId={projectId}
      onDelete={renderQueue.deleteRender}
      onCancel={renderQueue.cancelRender}
      onOpen={renderQueue.openRender}
      loadError={renderQueue.loadError}
      onRetryLoad={renderQueue.reloadRenders}
      actionError={renderQueue.actionError}
      onDismissActionError={renderQueue.dismissActionError}
      onClearCompleted={renderQueue.clearCompleted}
      ffmpeg={renderQueue.ffmpeg}
      ffmpegChecking={renderQueue.ffmpegChecking}
      onRecheckFfmpeg={renderQueue.recheckFfmpeg}
      onStartRender={async (format, quality, resolution, fps) => {
        await waitForPendingDomEditSaves();
        // No `composition`: startRender targets the active one by default.
        await renderQueue.startRender({
          fps,
          quality,
          format,
          resolution,
          // Render what the user is previewing: active variable overrides
          // from the Variables panel ride along (undefined = defaults).
          variables: usePreviewVariablesStore.getState().values ?? undefined,
        });
      }}
      compositionDimensions={compositionDimensions}
      // No active path means the root composition, which the server renders by default.
      compositionLabel={(activeCompPath ?? "index.html")
        .replace(/^.*\//, "")
        .replace(/\.html$/, "")}
      composition={activeCompPath}
      refreshKey={refreshKey}
      nativeScene={nativeScene}
      onStartNativeRender={renderQueue.startNativeRender}
      isRendering={renderQueue.isRendering}
    />
  );
});
