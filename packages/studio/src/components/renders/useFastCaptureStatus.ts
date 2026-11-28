import { useCallback, useEffect, useState } from "react";
import type { FastCaptureStatus } from "@hyperframes/studio-server";
import { buildProjectApiPath } from "../../utils/projectRouting";

export interface FastCaptureCheck {
  /** `null` while checking, when the server cannot answer, or on a failed request. */
  status: FastCaptureStatus | null;
  checking: boolean;
  /** The check itself failed (a 501 for an older adapter is not an error). */
  error: boolean;
  /** False when the server has no fast-capture adapter (older server). */
  supported: boolean;
  recheck: () => void;
}

function isFastCaptureStatus(value: unknown): value is FastCaptureStatus {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<FastCaptureStatus>;
  return (
    typeof candidate.available === "boolean" &&
    typeof candidate.canFix === "boolean" &&
    typeof candidate.workerCount === "number" &&
    Array.isArray(candidate.reasons)
  );
}

/**
 * Asks the Studio server whether the active composition can take the fast
 * drawElement path. Re-runs after an edit (`refreshKey`), a composition switch
 * or a resolution change, and on demand from the Export panel.
 */
export function useFastCaptureStatus(
  projectId: string,
  /** `undefined` disables the check (no composition prop); `null` means index.html. */
  composition: string | null | undefined,
  resolution: string | undefined,
  refreshKey: number,
): FastCaptureCheck {
  const [status, setStatus] = useState<FastCaptureStatus | null>(null);
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState(false);
  const [supported, setSupported] = useState(true);
  const [nonce, setNonce] = useState(0);
  const recheck = useCallback(() => setNonce((value) => value + 1), []);

  useEffect(() => {
    if (composition === undefined) {
      setChecking(false);
      setStatus(null);
      setError(false);
      return;
    }
    const controller = new AbortController();
    setChecking(true);
    setError(false);
    const query = new URLSearchParams();
    if (composition) query.set("composition", composition);
    if (resolution && resolution !== "auto") query.set("resolution", resolution);
    const encoded = query.toString();
    const suffix = `/fast-capture${encoded ? `?${encoded}` : ""}`;
    void fetch(buildProjectApiPath(projectId, suffix), { signal: controller.signal })
      .then(async (response) => {
        if (response.status === 501) {
          if (!controller.signal.aborted) {
            setSupported(false);
            setStatus(null);
          }
          return;
        }
        if (!response.ok) throw new Error(`fast-capture check failed: ${response.status}`);
        const body: unknown = await response.json();
        if (!isFastCaptureStatus(body))
          throw new Error("fast-capture check returned an invalid body");
        if (!controller.signal.aborted) {
          setSupported(true);
          setStatus(body);
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setStatus(null);
          setError(true);
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setChecking(false);
      });
    return () => controller.abort();
  }, [projectId, composition, resolution, refreshKey, nonce]);

  return { status, checking, error, supported, recheck };
}
