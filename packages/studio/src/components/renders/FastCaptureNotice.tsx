import {
  ArrowClockwise,
  CheckCircle,
  Lightning,
  Sparkle,
  WarningCircle,
} from "@phosphor-icons/react";
import type { FastCaptureStatus } from "@hyperframes/studio-server";
import { Button } from "../ui/Button";
import { cn } from "../ui/cn";
import { useTranslation } from "../../i18n";

export interface FastCaptureNoticeProps {
  status: FastCaptureStatus | null;
  checking: boolean;
  error: boolean;
  supported: boolean;
  onRecheck: () => void;
  onFixWithAi: () => void;
}

function reasonLocation(reason: FastCaptureStatus["reasons"][number]): string | null {
  if (!reason.file) return null;
  return `${reason.file}${reason.line ? `:${reason.line}` : ""}`;
}

/**
 * “Fast capture” in the Export panel: whether this composition can take the
 * verified drawElement path, the source blockers when it cannot, and a
 * one-click agent repair when at least one blocker is a source edit.
 */
export function FastCaptureNotice({
  status,
  checking,
  error,
  supported,
  onRecheck,
  onFixWithAi,
}: FastCaptureNoticeProps) {
  const { t } = useTranslation();
  if (!supported) return null;

  const available = status?.available === true;
  const reasons = status?.reasons ?? [];
  const shown = reasons.slice(0, 3);
  const hidden = reasons.length - shown.length;

  return (
    <section
      aria-label={t("renders.fastCapture.title")}
      className="mt-2.5 rounded-md border border-border-subtle bg-bg-1 px-2.5 py-2 text-xs"
    >
      <div className="flex items-start gap-2">
        <span className="mt-0.5 shrink-0">
          {checking ? (
            <Lightning size={14} className="animate-pulse text-fg-3" aria-hidden />
          ) : available ? (
            <CheckCircle size={14} className="text-success" aria-hidden />
          ) : (
            <WarningCircle size={14} className="text-warning" aria-hidden />
          )}
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5">
            <h3 className="m-0 text-xs font-semibold text-fg">{t("renders.fastCapture.title")}</h3>
            {!checking && status && (
              <span
                className={cn(
                  "rounded-full px-1.5 py-0.5 text-[10px] font-medium",
                  available ? "bg-success-soft text-success" : "bg-warning-soft text-warning",
                )}
              >
                {available ? t("renders.fastCapture.ready") : t("renders.fastCapture.slowPath")}
              </span>
            )}
          </div>

          {checking ? (
            <p className="m-0 mt-0.5 text-fg-3">{t("renders.fastCapture.checking")}</p>
          ) : error ? (
            <p className="m-0 mt-0.5 text-fg-2">{t("renders.fastCapture.checkFailed")}</p>
          ) : available && status ? (
            <p className="m-0 mt-0.5 text-fg-2">
              {t("renders.fastCapture.availableDetail", { workers: status.workerCount })}
            </p>
          ) : (
            <>
              <p className="m-0 mt-0.5 text-fg-2">{t("renders.fastCapture.unavailableDetail")}</p>
              {shown.length > 0 && (
                <ul className="m-0 mt-1 grid list-none gap-1 p-0 text-fg-2">
                  {shown.map((reason) => {
                    const location = reasonLocation(reason);
                    return (
                      <li
                        key={`${reason.code}:${reason.file ?? ""}:${reason.line ?? ""}`}
                        className="flex gap-1.5"
                      >
                        <span
                          className="mt-1.5 size-1 shrink-0 rounded-full bg-warning"
                          aria-hidden
                        />
                        <span className="min-w-0">
                          {reason.message}
                          {location && <span className="text-fg-3"> · {location}</span>}
                        </span>
                      </li>
                    );
                  })}
                  {hidden > 0 && (
                    <li className="text-fg-3">
                      {t("renders.fastCapture.more", { count: hidden })}
                    </li>
                  )}
                </ul>
              )}
            </>
          )}

          <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
            {!checking && status?.canFix && (
              <Button size="sm" variant="primary" onClick={onFixWithAi} className="gap-1">
                <Sparkle size={12} aria-hidden />
                {t("renders.fastCapture.fixWithAi")}
              </Button>
            )}
            {!checking && (
              <Button size="sm" variant="ghost" onClick={onRecheck} className="gap-1">
                <ArrowClockwise size={12} aria-hidden />
                {t("renders.fastCapture.recheck")}
              </Button>
            )}
          </div>
        </div>
      </div>
    </section>
  );
}
