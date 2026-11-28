import type { FastCaptureStatus } from "@hyperframes/studio-server";

function locationOf(reason: FastCaptureStatus["reasons"][number]): string {
  if (!reason.file) return "";
  return ` (${reason.file}${reason.line ? `:${reason.line}` : ""})`;
}

/** The prompt an Export-panel “Fix with AI” hands to the composition agent. */
export function fastCaptureFixPrompt(status: FastCaptureStatus): string {
  const blockers = status.reasons
    .filter((reason) => reason.fixable)
    .map(
      (reason) =>
        `- ${reason.message}${locationOf(reason)}\n  Fix: ${reason.fixHint}` +
        (reason.snippet ? `\n  Current: ${reason.snippet}` : ""),
    )
    .join("\n");
  return [
    "OpenVids is using the slow screenshot capture path for this composition, which makes long exports much slower. Please edit the composition source so the fast GPU capture path becomes available.",
    "",
    "Blockers found:",
    blockers,
    "",
    "Keep the intended look and timing except where a fix explicitly requires a visual change (for example replacing a CSS effect with a pre-composited image). Keep using the existing GSAP timelines and the project's conventions. Do not start a render when you are done.",
    "",
    "When the edits are complete, reply with a short summary of what changed and confirm that the fast-capture blockers are cleared.",
  ].join("\n");
}
